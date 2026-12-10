import logger from '@overleaf/logger'
import mongoose from '../../../../app/src/infrastructure/Mongoose.mjs'
import SessionManager from '../../../../app/src/Features/Authentication/SessionManager.mjs'
import AuthorizationManager from '../../../../app/src/Features/Authorization/AuthorizationManager.mjs'

const { Schema } = mongoose
const { ObjectId } = Schema

const OBJECT_ID_RE = /^[0-9a-f]{24}$/i
const SESSION_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/
const CONTEXT_OPEN = '<editor-context>'
const MAX_MESSAGES = 500
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024

const WorkbenchAiSessionSchema = new Schema(
  {
    sessionId: { type: String, required: true },
    userId: { type: ObjectId, ref: 'User', required: true },
    projectId: { type: ObjectId, ref: 'Project', required: true },
    title: { type: String, default: 'New chat' },
    titleManual: { type: Boolean, default: false },
    messages: { type: [Schema.Types.Mixed], default: [] },
    summary: { type: Schema.Types.Mixed, default: null },
    modelSelection: { type: String, default: '' },
    messageCount: { type: Number, default: 0 },
    preview: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
  },
  { collection: 'workbenchAiSessions', minimize: false }
)

WorkbenchAiSessionSchema.index({ userId: 1, projectId: 1, sessionId: 1 }, { unique: true })
WorkbenchAiSessionSchema.index({ userId: 1, projectId: 1, updatedAt: -1 })

const WorkbenchAiSession =
  mongoose.models.WorkbenchAiSession ||
  mongoose.model('WorkbenchAiSession', WorkbenchAiSessionSchema)

function stripEditorContext(text) {
  if (typeof text !== 'string') return ''
  return text.split(CONTEXT_OPEN)[0].replace(/\s+/g, ' ').trim()
}

function truncate(text, maxLen) {
  if (text.length <= maxLen) return text
  return text.slice(0, maxLen - 1).trimEnd() + '…'
}

function deriveTitle(messages) {
  for (const message of messages) {
    if (message?.role !== 'user' || !Array.isArray(message.parts)) continue
    for (const part of message.parts) {
      if (part?.type === 'text') {
        const firstLine = (part.text || '').split(CONTEXT_OPEN)[0]
          .split(/\r?\n/)
          .map(line => line.trim())
          .find(Boolean)
        if (firstLine) return truncate(firstLine.replace(/\s+/g, ' '), 60)
      }
    }
    for (const part of message.parts) {
      if (part?.type === 'file') {
        const name = typeof part.filename === 'string' && part.filename.trim() ? part.filename.trim() : 'Attached file'
        return truncate(name, 60)
      }
    }
  }
  return 'New chat'
}

function derivePreview(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!Array.isArray(message?.parts)) continue
    for (let j = message.parts.length - 1; j >= 0; j--) {
      const part = message.parts[j]
      if (part?.type === 'text') {
        const text = message.role === 'user' ? stripEditorContext(part.text) : String(part.text || '').replace(/\s+/g, ' ').trim()
        if (text) return truncate(text, 100)
      }
    }
    for (let j = message.parts.length - 1; j >= 0; j--) {
      const part = message.parts[j]
      if (part?.type === 'file') {
        return truncate(part.filename || (part.mediaType === 'application/pdf' ? 'Attached PDF' : 'Attached image'), 100)
      }
    }
  }
  return ''
}

function normalizeMessages(rawMessages) {
  const normalized = rawMessages.slice(-MAX_MESSAGES).map(message => {
    if (!message || typeof message !== 'object') return null
    const parts = Array.isArray(message.parts)
      ? message.parts.map(part => {
          if (!part || typeof part !== 'object') return part
          if (part.state === 'streaming') return { ...part, state: 'done' }
          return part
        })
      : []
    return {
      ...message,
      id: typeof message.id === 'string' ? message.id : String(message.id || ''),
      role: typeof message.role === 'string' ? message.role : 'assistant',
      parts,
    }
  }).filter(Boolean)

  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') <= MAX_PAYLOAD_BYTES) {
    return normalized
  }

  // Fallback for very large inline binary attachments: replace oversized data URLs from oldest first
  for (let i = 0; i < normalized.length; i++) {
    let stripped = false
    normalized[i] = {
      ...normalized[i],
      parts: normalized[i].parts.map(part => {
        if (part?.type === 'file' && typeof part.url === 'string' && part.url.length > 65536) {
          stripped = true
          return {
            type: 'text',
            text: `[Attachment omitted from saved history: ${part.filename || part.mediaType || 'file'}]`,
          }
        }
        return part
      }),
    }
    if (stripped && Buffer.byteLength(JSON.stringify(normalized), 'utf8') <= MAX_PAYLOAD_BYTES) {
      break
    }
  }
  return normalized
}

function normalizeSummary(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (typeof raw.summary !== 'string' || typeof raw.upToMessageId !== 'string') return null
  return { summary: raw.summary, upToMessageId: raw.upToMessageId }
}

function toMeta(doc) {
  return {
    sessionId: doc.sessionId,
    title: doc.title || 'New chat',
    titleManual: Boolean(doc.titleManual),
    messageCount: doc.messageCount || 0,
    preview: doc.preview || '',
    modelSelection: doc.modelSelection || '',
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  }
}

async function authorizeProject(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  const projectId = req.params.project_id
  if (!userId || !OBJECT_ID_RE.test(projectId || '')) {
    res.status(400).json({ error: 'invalid_project_id' })
    return null
  }
  const allowed = await AuthorizationManager.promises.canUserReadProject(userId, projectId)
  if (!allowed) {
    res.status(403).json({ error: 'forbidden' })
    return null
  }
  return { userId, projectId }
}

function validateSessionId(req, res) {
  const sessionId = req.params.session_id
  if (!SESSION_ID_RE.test(sessionId || '')) {
    res.status(400).json({ error: 'invalid_session_id' })
    return null
  }
  return sessionId
}

export async function listSessions(req, res) {
  const auth = await authorizeProject(req, res)
  if (!auth) return
  try {
    const docs = await WorkbenchAiSession.find(
      { userId: auth.userId, projectId: auth.projectId },
      { messages: 0, summary: 0 }
    )
      .sort({ updatedAt: -1 })
      .limit(200)
      .lean()
      .exec()
    res.set('Cache-Control', 'private, no-store').json({ sessions: docs.map(toMeta) })
  } catch (err) {
    logger.error({ err, ...auth }, 'Failed to list workbench AI sessions')
    res.status(500).json({ error: 'sessions_list_failed' })
  }
}

export async function getSession(req, res) {
  const auth = await authorizeProject(req, res)
  if (!auth) return
  const sessionId = validateSessionId(req, res)
  if (!sessionId) return
  try {
    const doc = await WorkbenchAiSession.findOne({
      userId: auth.userId,
      projectId: auth.projectId,
      sessionId,
    })
      .lean()
      .exec()
    if (!doc) return res.status(404).json({ error: 'session_not_found' })
    res.set('Cache-Control', 'private, no-store').json({
      session: {
        ...toMeta(doc),
        messages: Array.isArray(doc.messages) ? doc.messages : [],
        summary: doc.summary || null,
      },
    })
  } catch (err) {
    logger.error({ err, ...auth, sessionId }, 'Failed to load workbench AI session')
    res.status(500).json({ error: 'session_load_failed' })
  }
}

export async function saveSession(req, res) {
  const auth = await authorizeProject(req, res)
  if (!auth) return
  const sessionId = validateSessionId(req, res)
  if (!sessionId) return

  const rawMessages = req.body?.messages
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    return res.status(400).json({ error: 'messages_required' })
  }

  try {
    const messages = normalizeMessages(rawMessages)
    if (messages.length === 0) {
      return res.status(400).json({ error: 'messages_required' })
    }
    const summary = normalizeSummary(req.body?.summary)
    const modelSelection =
      typeof req.body?.modelSelection === 'string' ? req.body.modelSelection.slice(0, 256) : ''

    const existing = await WorkbenchAiSession.findOne(
      { userId: auth.userId, projectId: auth.projectId, sessionId },
      { title: 1, titleManual: 1 }
    )
      .lean()
      .exec()

    let title
    let titleManual
    if (typeof req.body?.title === 'string' && req.body.title.trim() && req.body?.titleManual === true) {
      title = truncate(req.body.title.trim(), 120)
      titleManual = true
    } else if (existing?.titleManual) {
      title = existing.title
      titleManual = true
    } else {
      title = deriveTitle(messages)
      titleManual = false
    }

    const now = new Date()
    const saved = await WorkbenchAiSession.findOneAndUpdate(
      { userId: auth.userId, projectId: auth.projectId, sessionId },
      {
        $set: {
          title,
          titleManual,
          messages,
          summary,
          modelSelection,
          messageCount: messages.length,
          preview: derivePreview(messages),
          updatedAt: now,
        },
        $setOnInsert: {
          createdAt: now,
        },
      },
      { upsert: true, new: true, lean: true }
    ).exec()

    res.set('Cache-Control', 'private, no-store').json({ session: toMeta(saved) })
  } catch (err) {
    logger.error({ err, ...auth, sessionId }, 'Failed to save workbench AI session')
    res.status(500).json({ error: 'session_save_failed' })
  }
}

export async function renameSession(req, res) {
  const auth = await authorizeProject(req, res)
  if (!auth) return
  const sessionId = validateSessionId(req, res)
  if (!sessionId) return

  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : ''
  if (!title) {
    return res.status(400).json({ error: 'title_required' })
  }

  try {
    const updated = await WorkbenchAiSession.findOneAndUpdate(
      { userId: auth.userId, projectId: auth.projectId, sessionId },
      { $set: { title: truncate(title, 120), titleManual: true } },
      { new: true, lean: true }
    ).exec()
    if (!updated) return res.status(404).json({ error: 'session_not_found' })
    res.set('Cache-Control', 'private, no-store').json({ session: toMeta(updated) })
  } catch (err) {
    logger.error({ err, ...auth, sessionId }, 'Failed to rename workbench AI session')
    res.status(500).json({ error: 'session_rename_failed' })
  }
}

export async function deleteSession(req, res) {
  const auth = await authorizeProject(req, res)
  if (!auth) return
  const sessionId = validateSessionId(req, res)
  if (!sessionId) return

  try {
    await WorkbenchAiSession.deleteOne({
      userId: auth.userId,
      projectId: auth.projectId,
      sessionId,
    }).exec()
    res.sendStatus(204)
  } catch (err) {
    logger.error({ err, ...auth, sessionId }, 'Failed to delete workbench AI session')
    res.status(500).json({ error: 'session_delete_failed' })
  }
}
