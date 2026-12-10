const sessionLastKeyPrefix = 'ayakaleaf.workbench.lastSession.'
const sessionMutationQueues = new Map()
const deletedSessionKeys = new Set()
const sessionRevisions = new Map()
const sessionSaveConflicts = new Map()
const sessionLoadGenerations = new Map()

function sessionMutationKey(projectId, sessionId) {
  return `${projectId}:${sessionId}`
}

function enqueueSessionMutation(projectId, sessionId, mutation) {
  const key = sessionMutationKey(projectId, sessionId)
  const previous = sessionMutationQueues.get(key) || Promise.resolve()
  const current = previous.catch(() => {}).then(mutation)
  sessionMutationQueues.set(key, current)
  current.finally(() => {
    if (sessionMutationQueues.get(key) === current) sessionMutationQueues.delete(key)
  }).catch(() => {})
  return current
}

function getLastSessionId(projectId) {
  if (!projectId) return ''
  try { return localStorage.getItem(sessionLastKeyPrefix + projectId) || '' } catch { return '' }
}

function setLastSessionId(projectId, sessionId) {
  if (!projectId) return
  try {
    if (sessionId) localStorage.setItem(sessionLastKeyPrefix + projectId, sessionId)
    else localStorage.removeItem(sessionLastKeyPrefix + projectId)
  } catch {}
}

function sessionHeaders(withJson) {
  const headers = { 'X-Csrf-Token': (0, ut.A)('ol-csrfToken') }
  if (withJson) headers['Content-Type'] = 'application/json'
  return headers
}

async function fetchSessionMutation(url, options) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 30000)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timeout)
  }
}

function normalizeMessagesForSave(messages) {
  return messages.map(msg => ({
    ...msg,
    parts: Array.isArray(msg.parts)
      ? msg.parts.map(part => (part && part.state === 'streaming' ? { ...part, state: 'done' } : part))
      : [],
  }))
}

function sessionFingerprint(messages, summary) {
  if (!messages || messages.length === 0) return ''
  try { return JSON.stringify([normalizeMessagesForSave(messages), summary || null]) } catch { return '' }
}

function countUserMessages(messages) {
  let n = 0
  for (let i = 0; i < messages.length; i++) if (messages[i]?.role === 'user') n++
  return n
}

async function fetchSessionList(projectId, signal) {
  const response = await fetch(`/workbench/projects/${projectId}/sessions`, { signal, cache: 'no-store' })
  if (!response.ok) throw new Error('Failed to load sessions')
  const data = await response.json()
  return Array.isArray(data?.sessions) ? data.sessions : []
}

async function fetchSessionDetail(projectId, sessionId, signal, isCurrent = () => true) {
  await sessionMutationQueues.get(sessionMutationKey(projectId, sessionId))?.catch(() => {})
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  const response = await fetch(`/workbench/projects/${projectId}/sessions/${encodeURIComponent(sessionId)}`, {
    signal,
    cache: 'no-store',
  })
  if (response.status === 404) return null
  if (!response.ok) throw new Error('Failed to load session')
  const data = await response.json()
  if (data?.session && !signal?.aborted && isCurrent()) {
    const key = sessionMutationKey(projectId, sessionId)
    sessionRevisions.set(key, data.session.revision || 0)
    sessionSaveConflicts.delete(key)
    sessionLoadGenerations.set(key, (sessionLoadGenerations.get(key) || 0) + 1)
  }
  return data?.session || null
}

async function persistSessionRequest(projectId, sessionId, payload, { keepalive = false, onStatus = () => {}, generation } = {}) {
  const key = sessionMutationKey(projectId, sessionId)
  const expectedGeneration = generation ?? (sessionLoadGenerations.get(key) || 0)
  if (deletedSessionKeys.has(key)) return null
  return enqueueSessionMutation(projectId, sessionId, async () => {
    if ((sessionLoadGenerations.get(key) || 0) !== expectedGeneration) return null
    let retryDelay = 1000
    const mutationId = (0, Lt.A)()
    const revision = sessionRevisions.get(key) || 0
    const body = JSON.stringify({ ...payload, revision, mutationId })
    const useKeepalive = keepalive && new TextEncoder().encode(body).byteLength < 60000
    while (!deletedSessionKeys.has(key)) {
      if (sessionSaveConflicts.has(key)) throw sessionSaveConflicts.get(key)
      try {
        const response = await fetchSessionMutation(`/workbench/projects/${projectId}/sessions/${encodeURIComponent(sessionId)}`, {
          method: 'PUT',
          headers: sessionHeaders(true),
          body,
          keepalive: useKeepalive,
        })
        if (!response.ok) {
          const error = new Error('Failed to save session')
          error.status = response.status
          throw error
        }
        const data = await response.json()
        if (!data?.session) throw new Error('Invalid session response')
        sessionRevisions.set(key, data.session.revision || 0)
        if (deletedSessionKeys.has(key)) return null
        onStatus('')
        return data.session
      } catch (error) {
        if (deletedSessionKeys.has(key)) return null
        if (error.status && error.status < 500 && error.status !== 429) {
          if ([409, 410].includes(error.status)) sessionSaveConflicts.set(key, error)
          throw error
        }
        onStatus('History save failed. Retrying automatically. Keep this page open.')
        await new Promise(resolve => setTimeout(resolve, retryDelay))
        retryDelay = Math.min(retryDelay * 2, 30000)
      }
    }
    return null
  })
}

async function renameSessionRequest(projectId, sessionId, title) {
  return enqueueSessionMutation(projectId, sessionId, async () => {
    const response = await fetchSessionMutation(`/workbench/projects/${projectId}/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PATCH',
      headers: sessionHeaders(true),
      body: JSON.stringify({ title, revision: sessionRevisions.get(sessionMutationKey(projectId, sessionId)) }),
    })
    if (!response.ok) throw new Error('Failed to rename session')
    const data = await response.json()
    if (data?.session) sessionRevisions.set(sessionMutationKey(projectId, sessionId), data.session.revision || 0)
    return data?.session || null
  })
}

async function deleteSessionRequest(projectId, sessionId) {
  const key = sessionMutationKey(projectId, sessionId)
  await enqueueSessionMutation(projectId, sessionId, async () => {
    const response = await fetchSessionMutation(`/workbench/projects/${projectId}/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
      headers: sessionHeaders(false),
    })
    if (!response.ok && response.status !== 404) throw new Error('Failed to delete session')
    deletedSessionKeys.add(key)
  })
}

function formatSessionTime(iso) {
  if (!iso) return ''
  const date = new Date(iso)
  const ms = Date.now() - date.getTime()
  if (Number.isNaN(ms)) return ''
  const sec = Math.max(0, Math.floor(ms / 1000))
  if (sec < 60) return 'Just now'
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m ago`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr}h ago`
  const day = Math.floor(hr / 24)
  if (day === 1) return 'Yesterday'
  if (day < 7) return `${day}d ago`
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

function useWorkbenchSessionSync({ chatId, messages, summary, status, toolsRunning, initialMessages, initialSummary, onSync, onSaveStatus, onRuntimeStatus, isVisible = true, modelRef }) {
  const { projectId } = (0, W.Om)()
  const generationRef = C.useRef(sessionLoadGenerations.get(sessionMutationKey(projectId, chatId)) || 0)
  const lastSavedFp = C.useRef(sessionFingerprint(initialMessages, initialSummary))
  const lastSavedUserCount = C.useRef(countUserMessages(initialMessages || []))
  const timerRef = C.useRef(null)
  const onSyncRef = C.useRef(onSync)
  const onSaveStatusRef = C.useRef(onSaveStatus)
  onSyncRef.current = onSync
  onSaveStatusRef.current = onSaveStatus
  const latestRef = C.useRef({ projectId, chatId, messages, summary, status, toolsRunning })
  latestRef.current = { projectId, chatId, messages, summary, status, toolsRunning }

  const flushSave = C.useCallback((keepalive = false) => {
    const { projectId: pid, chatId: sid, messages: msgs, summary: sum } = latestRef.current
    if (!pid || !sid || !msgs || msgs.length === 0) return
    if ((sessionLoadGenerations.get(sessionMutationKey(pid, sid)) || 0) !== generationRef.current) return
    const normalized = normalizeMessagesForSave(msgs)
    const fp = sessionFingerprint(normalized, sum)
    if (!fp || fp === lastSavedFp.current) return
    const prevFp = lastSavedFp.current
    const prevUsers = lastSavedUserCount.current
    lastSavedFp.current = fp
    lastSavedUserCount.current = countUserMessages(normalized)
    persistSessionRequest(
      pid,
      sid,
      { messages: normalized, summary: sum || null, modelSelection: modelRef?.current?.modelSelection || '' },
      { keepalive, generation: generationRef.current, onStatus: message => onSaveStatusRef.current?.(sid, message) }
    )
      .then(meta => {
        if (meta && onSyncRef.current) onSyncRef.current(meta)
      })
      .catch(error => {
        if (lastSavedFp.current === fp) {
          lastSavedFp.current = prevFp
          lastSavedUserCount.current = prevUsers
        }
        const message = error.status === 409
          ? 'This session changed in another tab. Copy your unsaved messages before reopening it.'
          : error.status === 410
            ? 'This session was deleted in another tab. Copy any messages you want to keep.'
            : error.status === 413
              ? 'This conversation exceeds the history size limit. Existing saved history was kept. Copy new messages before leaving.'
              : 'History could not be saved. Check your access and keep this page open.'
        onSaveStatusRef.current?.(sid, message)
      })
  }, [])

  const running = status === 'submitted' || status === 'streaming' || toolsRunning > 0
  const runtimeTitle = messages?.find(message => message.role === 'user')?.parts?.find(part => part.type === 'text')?.text?.slice(0, 120) || 'New conversation'
  C.useEffect(() => {
    onRuntimeStatus?.(chatId, { running, title: runtimeTitle, messageCount: messages?.length || 0 })
  }, [chatId, running, runtimeTitle, messages?.length, onRuntimeStatus])

  C.useEffect(() => {
    if (!projectId || !chatId || !messages || messages.length === 0) return
    if (isVisible && !deletedSessionKeys.has(sessionMutationKey(projectId, chatId))) setLastSessionId(projectId, chatId)
    const userCount = countUserMessages(messages)
    const settled = (status === 'ready' || status === 'error') && toolsRunning === 0
    const newUserTurn = status === 'submitted' && userCount > lastSavedUserCount.current
    if (timerRef.current && !settled && !newUserTurn) return
    clearTimeout(timerRef.current)
    const delay = settled ? 250 : 2000
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      flushSave(false)
    }, newUserTurn ? 50 : delay)
  }, [projectId, chatId, messages, summary, status, toolsRunning, flushSave, isVisible])

  C.useEffect(() => {
    const onUnload = () => {
      clearTimeout(timerRef.current)
      flushSave(true)
    }
    window.addEventListener('beforeunload', onUnload)
    return () => {
      window.removeEventListener('beforeunload', onUnload)
      clearTimeout(timerRef.current)
      flushSave(true)
    }
  }, [flushSave])
}

function WorkbenchSessionsDrawer({
  sessions,
  loading,
  loadingSessionId,
  error,
  activeSessionId,
  runtimeStates = {},
  onSelect,
  onNewChat,
  onRename,
  onDelete,
  onRetry,
  onClose,
}) {
  const [query, setQuery] = C.useState('')
  const [editingId, setEditingId] = C.useState(null)
  const [draftTitle, setDraftTitle] = C.useState('')
  const cancelRenameRef = C.useRef(false)
  const [confirmDeleteId, setConfirmDeleteId] = C.useState(null)
  const [busyId, setBusyId] = C.useState(null)
  const [actionError, setActionError] = C.useState('')

  const filtered = C.useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return sessions
    return sessions.filter(
      s => (s.title || '').toLowerCase().includes(q) || (s.preview || '').toLowerCase().includes(q)
    )
  }, [sessions, query])

  async function commitRename(sessionId) {
    if (cancelRenameRef.current) {
      cancelRenameRef.current = false
      setEditingId(null)
      return
    }
    const trimmed = draftTitle.trim()
    setEditingId(null)
    if (!trimmed) return
    const current = sessions.find(s => s.sessionId === sessionId)
    if (current && current.title === trimmed) return
    setBusyId(sessionId)
    setActionError('')
    try {
      await onRename(sessionId, trimmed)
    } catch {
      setActionError('Could not rename session.')
    } finally {
      setBusyId(null)
    }
  }

  async function commitDelete(sessionId) {
    setBusyId(sessionId)
    setActionError('')
    try {
      await onDelete(sessionId)
      setConfirmDeleteId(null)
    } catch {
      setActionError('Could not delete session.')
    } finally {
      setBusyId(null)
    }
  }

  const mutedStyle = { color: 'var(--content-secondary-themed, GrayText)' }
  const faintStyle = { color: 'var(--content-placeholder-themed, GrayText)' }
  const dividerColor = 'var(--border-divider-themed, rgba(128,128,128,0.25))'
  const iconBtnStyle = {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 24,
    height: 24,
    padding: 0,
    border: 0,
    borderRadius: 4,
    background: 'transparent',
    color: 'var(--content-secondary-themed, inherit)',
    cursor: 'pointer',
    flexShrink: 0,
  }

  return I.jsxs('div', {
    role: 'region',
    'aria-label': 'AI sessions',
    onKeyDown: event => {
      if (event.key === 'Escape' && !editingId) {
        event.stopPropagation()
        onClose()
      }
    },
    className: 'd-flex flex-column h-100',
    style: {
      position: 'absolute',
      inset: 0,
      zIndex: 10,
      backgroundColor: 'var(--bg-primary-themed, Canvas)',
      color: 'var(--content-primary-themed, inherit)',
      fontSize: 'var(--font-size-02)',
    },
    children: [
      I.jsxs('div', {
        className: 'd-flex align-items-center gap-2 p-2',
        style: { borderBottom: `1px solid ${dividerColor}`, flexShrink: 0 },
        children: [
          I.jsxs('div', {
            className: 'd-flex align-items-center flex-grow-1 px-2',
            style: {
              minWidth: 0,
              height: 30,
              borderRadius: 6,
              border: `1px solid var(--border-primary-themed, ${dividerColor})`,
              backgroundColor: 'var(--bg-secondary-themed, transparent)',
            },
            children: [
              I.jsx(Pe.A, { type: 'search', style: { fontSize: 16, marginInlineEnd: 6, ...mutedStyle } }),
              I.jsx('input', {
                type: 'text',
                value: query,
                onChange: event => setQuery(event.target.value),
                placeholder: 'Search sessions…',
                'aria-label': 'Search AI sessions',
                style: {
                  width: '100%',
                  minWidth: 0,
                  border: 0,
                  outline: 'none',
                  background: 'transparent',
                  color: 'inherit',
                  fontSize: 'var(--font-size-01)',
                },
              }),
              query &&
                I.jsx('button', {
                  type: 'button',
                  'aria-label': 'Clear search',
                  onClick: () => setQuery(''),
                  style: { ...iconBtnStyle, width: 18, height: 18 },
                  children: I.jsx(Pe.A, { type: 'close', style: { fontSize: 14 } }),
                }),
            ],
          }),
          I.jsxs('button', {
            type: 'button',
            onClick: onNewChat,
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              height: 30,
              padding: '0 8px',
              borderRadius: 6,
              border: `1px solid var(--border-primary-themed, ${dividerColor})`,
              backgroundColor: 'var(--bg-secondary-themed, transparent)',
              color: 'inherit',
              fontSize: 'var(--font-size-01)',
              whiteSpace: 'nowrap',
              cursor: 'pointer',
              flexShrink: 0,
            },
            children: [
              I.jsx(Pe.A, { type: 'edit_square', unfilled: true, style: { fontSize: 15 } }),
              'New',
            ],
          }),
        ],
      }),
      I.jsxs('div', {
        className: 'd-flex align-items-center justify-content-between px-2 py-1',
        style: { borderBottom: `1px solid ${dividerColor}`, fontSize: 'var(--font-size-01)', ...mutedStyle, flexShrink: 0 },
        children: [
          I.jsx('span', {
            children: loading
              ? 'Loading sessions…'
              : `${filtered.length} ${filtered.length === 1 ? 'session' : 'sessions'}`,
          }),
          I.jsx('button', {
            type: 'button',
            onClick: onClose,
            style: {
              border: 0,
              background: 'transparent',
              color: 'var(--link-ui-themed, inherit)',
              padding: '0 2px',
              fontSize: 'inherit',
              cursor: 'pointer',
            },
            children: 'Back to chat',
          }),
        ],
      }),
      (error || actionError) &&
        I.jsxs('div', {
          role: 'alert',
          className: 'd-flex align-items-center justify-content-between gap-2 px-2 py-2',
          style: {
            borderBottom: `1px solid ${dividerColor}`,
            fontSize: 'var(--font-size-01)',
            color: 'var(--red-50, #c62828)',
          },
          children: [
            I.jsx('span', { children: actionError || error }),
            error &&
              I.jsx('button', {
                type: 'button',
                onClick: onRetry,
                style: {
                  border: `1px solid ${dividerColor}`,
                  borderRadius: 4,
                  background: 'transparent',
                  color: 'inherit',
                  padding: '2px 8px',
                  fontSize: 'inherit',
                  cursor: 'pointer',
                },
                children: 'Retry',
              }),
          ],
        }),
      I.jsx('div', {
        className: 'flex-grow-1 overflow-auto p-2 d-flex flex-column gap-1',
        style: { minHeight: 0 },
        children:
          !loading && filtered.length === 0
            ? I.jsxs('div', {
                className: 'text-center px-3 py-4 d-flex flex-column align-items-center gap-2',
                style: mutedStyle,
                children: [
                  I.jsx(Pe.A, { type: 'history', style: { fontSize: 28, opacity: 0.6 } }),
                  I.jsx('div', {
                    style: { fontWeight: 500, color: 'var(--content-primary-themed, inherit)' },
                    children: query.trim() ? 'No matching sessions' : 'No saved sessions yet',
                  }),
                  I.jsx('div', {
                    style: { fontSize: 'var(--font-size-01)', ...faintStyle },
                    children: query.trim()
                      ? 'Try a different search term.'
                      : 'Conversations in this project are saved automatically.',
                  }),
                ],
              })
            : filtered.map(session => {
                const isActive = session.sessionId === activeSessionId
                const isRunning = Boolean(runtimeStates[session.sessionId]?.running)
                const isEditing = editingId === session.sessionId
                const isConfirming = confirmDeleteId === session.sessionId
                const isLoadingThis = loadingSessionId === session.sessionId
                const isBusy = busyId === session.sessionId

                return I.jsxs(
                  'div',
                  {
                    style: {
                      borderRadius: 6,
                      padding: '8px 10px',
                      border: `1px solid ${isActive ? 'var(--link-ui-themed, #138a07)' : dividerColor}`,
                      borderLeftWidth: isActive ? 3 : 1,
                      backgroundColor: isActive ? 'var(--bg-secondary-themed, rgba(128,128,128,0.12))' : 'transparent',
                      opacity: isBusy ? 0.6 : 1,
                    },
                    children: [
                      isEditing
                        ? I.jsxs('div', {
                            className: 'd-flex align-items-center gap-1',
                            children: [
                              I.jsx('input', {
                                type: 'text',
                                autoFocus: true,
                                maxLength: 120,
                                value: draftTitle,
                                onChange: event => setDraftTitle(event.target.value),
                                onKeyDown: event => {
                                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                                    event.preventDefault()
                                    commitRename(session.sessionId)
                                  } else if (event.key === 'Escape') {
                                    event.stopPropagation()
                                    cancelRenameRef.current = true
                                    setEditingId(null)
                                  }
                                },
                                onBlur: () => commitRename(session.sessionId),
                                style: {
                                  flex: 1,
                                  minWidth: 0,
                                  height: 26,
                                  padding: '2px 6px',
                                  borderRadius: 4,
                                  border: '1px solid var(--link-ui-themed, #138a07)',
                                  backgroundColor: 'var(--bg-primary-themed, Canvas)',
                                  color: 'inherit',
                                  fontSize: 'var(--font-size-01)',
                                },
                              }),
                              I.jsx('button', {
                                type: 'button',
                                'aria-label': 'Save title',
                                onMouseDown: event => event.preventDefault(),
                                onClick: () => commitRename(session.sessionId),
                                style: iconBtnStyle,
                                children: I.jsx(Pe.A, { type: 'check', style: { fontSize: 16 } }),
                              }),
                              I.jsx('button', {
                                type: 'button',
                                'aria-label': 'Cancel rename',
                                onMouseDown: event => event.preventDefault(),
                                onClick: () => {
                                  cancelRenameRef.current = true
                                  setEditingId(null)
                                },
                                style: iconBtnStyle,
                                children: I.jsx(Pe.A, { type: 'close', style: { fontSize: 16 } }),
                              }),
                            ],
                          })
                        : I.jsxs('div', {
                            className: 'd-flex align-items-start gap-1',
                            children: [
                              I.jsxs('button', {
                                type: 'button',
                                disabled: isLoadingThis || isBusy,
                                onClick: () => onSelect(session.sessionId),
                                title: session.title,
                                style: {
                                  flex: 1,
                                  minWidth: 0,
                                  textAlign: 'start',
                                  border: 0,
                                  padding: 0,
                                  background: 'transparent',
                                  color: 'inherit',
                                  cursor: 'pointer',
                                },
                                children: [
                                  I.jsxs('div', {
                                    className: 'd-flex align-items-center gap-1',
                                    style: { minWidth: 0 },
                                    children: [
                                      I.jsx('span', {
                                        style: {
                                          fontWeight: isActive ? 600 : 500,
                                          overflow: 'hidden',
                                          textOverflow: 'ellipsis',
                                          whiteSpace: 'nowrap',
                                          minWidth: 0,
                                        },
                                        children: isLoadingThis ? 'Opening…' : session.title,
                                      }),
                                      isActive &&
                                        I.jsx('span', {
                                          style: {
                                            flexShrink: 0,
                                            fontSize: 10,
                                            padding: '1px 5px',
                                            borderRadius: 99,
                                            border: `1px solid var(--link-ui-themed, #138a07)`,
                                            color: 'var(--link-ui-themed, #138a07)',
                                          },
                                          children: 'Viewing',
                                        }),
                                      isRunning &&
                                        I.jsx('span', {
                                          role: 'status',
                                          style: {
                                            flexShrink: 0,
                                            fontSize: 10,
                                            padding: '1px 5px',
                                            borderRadius: 99,
                                            color: 'var(--content-info, #2463a6)',
                                            border: '1px solid currentColor',
                                          },
                                          children: 'Running',
                                        }),
                                    ],
                                  }),
                                  session.preview &&
                                    I.jsx('div', {
                                      style: {
                                        marginTop: 2,
                                        fontSize: 'var(--font-size-01)',
                                        overflow: 'hidden',
                                        textOverflow: 'ellipsis',
                                        whiteSpace: 'nowrap',
                                        ...faintStyle,
                                      },
                                      children: session.preview,
                                    }),
                                  I.jsx('div', {
                                    style: {
                                      marginTop: 3,
                                      fontSize: 'var(--font-size-01)',
                                      ...mutedStyle,
                                    },
                                    children: `${formatSessionTime(session.updatedAt)} · ${session.messageCount || 0} ${(session.messageCount || 0) === 1 ? 'msg' : 'msgs'}`,
                                  }),
                                ],
                              }),
                              I.jsxs('div', {
                                className: 'd-flex align-items-center',
                                style: { flexShrink: 0 },
                                children: [
                                  I.jsx('button', {
                                    type: 'button',
                                    title: 'Rename session',
                                    'aria-label': `Rename ${session.title}`,
                                    disabled: isBusy,
                                    onClick: event => {
                                      event.stopPropagation()
                                      setConfirmDeleteId(null)
                                      cancelRenameRef.current = false
                                      setDraftTitle(session.title || '')
                                      setEditingId(session.sessionId)
                                    },
                                    style: iconBtnStyle,
                                    children: I.jsx(Pe.A, { type: 'edit', style: { fontSize: 15 } }),
                                  }),
                                  I.jsx('button', {
                                    type: 'button',
                                    title: isRunning ? 'Stop this session before deleting it' : 'Delete session',
                                    'aria-label': `Delete ${session.title}`,
                                    disabled: isBusy || isRunning,
                                    onClick: event => {
                                      event.stopPropagation()
                                      setEditingId(null)
                                      setConfirmDeleteId(isConfirming ? null : session.sessionId)
                                    },
                                    style: iconBtnStyle,
                                    children: I.jsx(Pe.A, { type: 'delete', style: { fontSize: 15 } }),
                                  }),
                                ],
                              }),
                            ],
                          }),
                      isConfirming &&
                        I.jsxs('div', {
                          className: 'd-flex align-items-center justify-content-between gap-2 mt-2 pt-2',
                          style: { borderTop: `1px solid ${dividerColor}`, fontSize: 'var(--font-size-01)' },
                          children: [
                            I.jsx('span', { style: mutedStyle, children: 'Delete this session?' }),
                            I.jsxs('div', {
                              className: 'd-flex align-items-center gap-1',
                              children: [
                                I.jsx('button', {
                                  type: 'button',
                                  disabled: isBusy,
                                  onClick: () => setConfirmDeleteId(null),
                                  style: {
                                    border: `1px solid ${dividerColor}`,
                                    borderRadius: 4,
                                    padding: '2px 8px',
                                    background: 'transparent',
                                    color: 'inherit',
                                    fontSize: 'inherit',
                                    cursor: 'pointer',
                                  },
                                  children: 'Cancel',
                                }),
                                I.jsx('button', {
                                  type: 'button',
                                  disabled: isBusy,
                                  onClick: () => commitDelete(session.sessionId),
                                  style: {
                                    border: 0,
                                    borderRadius: 4,
                                    padding: '2px 8px',
                                    backgroundColor: 'var(--red-50, #c62828)',
                                    color: '#fff',
                                    fontSize: 'inherit',
                                    cursor: 'pointer',
                                  },
                                  children: isBusy ? 'Deleting…' : 'Delete',
                                }),
                              ],
                            }),
                          ],
                        }),
                    ],
                  },
                  session.sessionId
                )
              }),
      }),
    ],
  })
}

function WorkbenchAssistantPanel() {
  const { t } = (0, N.Bd)()
  const { view } = (0, kt.xl)()
  const { projectId } = (0, W.Om)()
  const { side, moveTo, setOpen } = (0, Et.useAssistantDock)()
  const { isOpen, setIsOpen } = (0, re.hL)()

  const [activeSession, setActiveSession] = C.useState(() => ({
    projectId,
    id: (0, Lt.A)(),
    mountKey: (0, Lt.A)(),
    messages: [],
    summary: null,
  }))
  const [restoring, setRestoring] = C.useState(() => Boolean(getLastSessionId(projectId)))
  const [mountedSessions, setMountedSessions] = C.useState(() => [activeSession])
  const [runtimeStates, setRuntimeStates] = C.useState({})
  const [sessionsOpen, setSessionsOpen] = C.useState(false)
  const [sessions, setSessions] = C.useState([])
  const [listLoading, setListLoading] = C.useState(false)
  const [listError, setListError] = C.useState('')
  const [loadingSessionId, setLoadingSessionId] = C.useState(null)
  const [saveErrors, setSaveErrors] = C.useState({})
  const userSwitchedRef = C.useRef(false)
  const openRequestRef = C.useRef(0)
  const projectIdRef = C.useRef(projectId)
  projectIdRef.current = projectId

  const activateSession = C.useCallback(session => {
    setMountedSessions(previous => {
      if (previous.some(item => item.mountKey === session.mountKey && item.projectId === session.projectId)) return previous
      return [...previous.filter(item => item.projectId === session.projectId && item.id !== session.id), session]
    })
    setActiveSession(session)
  }, [])

  const handleRuntimeStatus = C.useCallback((sessionId, state) => {
    if (projectIdRef.current !== projectId) return
    setRuntimeStates(previous => ({ ...previous, [sessionId]: state }))
  }, [projectId])

  const handleSaveStatus = C.useCallback((sessionId, message) => {
    if (projectIdRef.current !== projectId) return
    setSaveErrors(previous => {
      const next = { ...previous }
      if (message) next[sessionId] = message
      else delete next[sessionId]
      return next
    })
  }, [projectId])

  const refreshSessions = C.useCallback(
    async signal => {
      if (!projectId) return []
      setListLoading(true)
      setListError('')
      try {
        const list = await fetchSessionList(projectId, signal)
        if (!signal?.aborted && projectIdRef.current === projectId) setSessions(list)
        return list
      } catch {
        if (!signal?.aborted && projectIdRef.current === projectId) setListError('Could not load saved sessions.')
        return []
      } finally {
        if (!signal?.aborted && projectIdRef.current === projectId) setListLoading(false)
      }
    },
    [projectId]
  )

  C.useEffect(() => {
    openRequestRef.current++
    setLoadingSessionId(null)
    setSessions([])
    setSaveErrors({})
    setRuntimeStates({})
    const nextId = (0, Lt.A)()
    const emptySession = { projectId, id: nextId, mountKey: nextId, messages: [], summary: null }
    setActiveSession(previous => {
      if (previous.projectId === projectId) return previous
      return emptySession
    })
    setMountedSessions(previous => previous.some(item => item.projectId === projectId)
      ? previous.filter(item => item.projectId === projectId)
      : [emptySession])
    if (!projectId) {
      setRestoring(false)
      return
    }
    const controller = new AbortController()
    const savedId = getLastSessionId(projectId)
    userSwitchedRef.current = false
    setRestoring(Boolean(savedId))

    ;(async () => {
      await refreshSessions(controller.signal)
      if (controller.signal.aborted || userSwitchedRef.current) return
      if (savedId) {
        try {
          const detail = await fetchSessionDetail(projectId, savedId, controller.signal, () => !userSwitchedRef.current)
          if (!controller.signal.aborted && !userSwitchedRef.current && detail) {
            activateSession({
              projectId,
              id: detail.sessionId,
              mountKey: `${detail.sessionId}-${Date.now()}`,
              messages: detail.messages || [],
              summary: detail.summary || null,
              modelSelection: detail.modelSelection,
            })
          } else if (!controller.signal.aborted && !userSwitchedRef.current && !detail) {
            setLastSessionId(projectId, '')
          }
        } catch {
          if (!controller.signal.aborted) setListError('Could not restore the last session. Open AI sessions to retry.')
        }
      }
      if (!controller.signal.aborted) setRestoring(false)
    })()

    return () => controller.abort()
  }, [projectId, refreshSessions, activateSession])

  const handleSessionSync = C.useCallback(meta => {
    if (!meta?.sessionId) return
    if (projectIdRef.current !== projectId) return
    if (deletedSessionKeys.has(sessionMutationKey(projectId, meta.sessionId))) return
    setSessions(prev => {
      const next = prev.filter(item => item.sessionId !== meta.sessionId)
      return [meta, ...next]
    })
  }, [projectId])

  const startNewChat = C.useCallback(() => {
    userSwitchedRef.current = true
    openRequestRef.current++
    setLoadingSessionId(null)
    setLastSessionId(projectId, '')
    setSessionsOpen(false)
    setRestoring(false)
    const nextId = (0, Lt.A)()
    activateSession({ projectId, id: nextId, mountKey: nextId, messages: [], summary: null })
  }, [projectId, activateSession])

  const openSession = C.useCallback(
    async sessionId => {
      if (!projectId) return
      userSwitchedRef.current = true
      const requestId = ++openRequestRef.current
      const mounted = mountedSessions.find(session => session.projectId === projectId && session.id === sessionId)
      if (mounted && !restoring && (!saveErrors[sessionId] || runtimeStates[sessionId]?.running)) {
        activateSession(mounted)
        setLastSessionId(projectId, sessionId)
        setLoadingSessionId(null)
        setSessionsOpen(false)
        return
      }
      setLoadingSessionId(sessionId)
      setListError('')
      try {
        const detail = await fetchSessionDetail(projectId, sessionId, undefined, () => requestId === openRequestRef.current)
        if (requestId !== openRequestRef.current) return
        if (!detail) {
          setSessions(prev => prev.filter(item => item.sessionId !== sessionId))
          setListError('Session no longer exists.')
          return
        }
        setLastSessionId(projectId, detail.sessionId)
        handleSaveStatus(sessionId, '')
        setRestoring(false)
        activateSession({
          projectId,
          id: detail.sessionId,
          mountKey: `${detail.sessionId}-${Date.now()}`,
          messages: detail.messages || [],
          summary: detail.summary || null,
          modelSelection: detail.modelSelection,
        })
        setSessionsOpen(false)
      } catch {
        if (requestId === openRequestRef.current) setListError('Could not open session. Please try again.')
      } finally {
        if (requestId === openRequestRef.current) setLoadingSessionId(null)
      }
    },
    [projectId, mountedSessions, restoring, saveErrors, runtimeStates, handleSaveStatus, activateSession]
  )

  const handleRename = C.useCallback(
    async (sessionId, title) => {
      if (!projectId) return
      const updated = await renameSessionRequest(projectId, sessionId, title)
      if (updated) {
        setSessions(prev => prev.map(item => (item.sessionId === sessionId ? updated : item)))
      }
    },
    [projectId]
  )

  const handleDelete = C.useCallback(
    async sessionId => {
      if (!projectId) return
      if (runtimeStates[sessionId]?.running) throw new Error('Stop this session before deleting it.')
      await deleteSessionRequest(projectId, sessionId)
      openRequestRef.current++
      setLoadingSessionId(null)
      handleSaveStatus(sessionId, '')
      setSessions(prev => prev.filter(item => item.sessionId !== sessionId))
      setMountedSessions(previous => previous.filter(item => item.id !== sessionId))
      setRuntimeStates(previous => {
        const next = { ...previous }
        delete next[sessionId]
        return next
      })
      if (sessionId === activeSession.id) {
        setLastSessionId(projectId, '')
        const nextId = (0, Lt.A)()
        activateSession({ projectId, id: nextId, mountKey: nextId, messages: [], summary: null })
      }
    },
    [projectId, activeSession.id, runtimeStates, handleSaveStatus, activateSession]
  )

  const toggleSessions = C.useCallback(() => {
    setSessionsOpen(open => {
      const next = !open
      if (next) refreshSessions()
      return next
    })
  }, [refreshSessions])

  if (!view) return null

  const close = () => {
    setOpen(false)
    setIsOpen(side !== 'left' && isOpen)
  }

  return I.jsxs('div', {
    className: 'd-flex flex-column h-100',
    'data-assistant-panel': '',
    children: [
      I.jsx(Ft.A, {
        title: sessionsOpen ? 'AI sessions' : 'AI assistant',
        actions: I.jsxs(I.Fragment, {
          children: [
            I.jsx($n, {
              id: 'assistant-sessions',
              label: sessionsOpen ? 'Back to chat' : 'AI sessions',
              icon: 'history',
              onClick: toggleSessions,
            }),
            I.jsx($n, {
              id: 'assistant-new-chat',
              label: t('start_new_chat'),
              icon: 'edit_square',
              unfilled: true,
              onClick: startNewChat,
            }),
            I.jsx($n, {
              id: 'assistant-dock-side',
              label: t(side === 'left' ? 'move_to_the_right' : 'move_to_the_left'),
              icon: side === 'left' ? 'dock_to_left' : 'dock_to_right',
              onClick: () => moveTo(side === 'left' ? 'right' : 'left'),
            }),
          ],
        }),
        onClose: close,
      }),
      Object.entries(saveErrors).map(([sessionId, message]) => I.jsx('div', {
        role: 'alert',
        className: 'px-3 py-2',
        style: { color: 'var(--content-danger, #b42318)', fontSize: 'var(--font-size-01)' },
        children: message,
      }, sessionId)),
      I.jsxs('div', {
        className: 'flex-grow-1 overflow-hidden position-relative',
        style: { minHeight: 0 },
        children: [
          restoring || activeSession.projectId !== projectId
            ? I.jsx('div', {
                className: 'd-flex align-items-center justify-content-center h-100',
                style: { color: 'var(--content-secondary-themed, GrayText)', fontSize: 'var(--font-size-02)' },
                children: 'Restoring session…',
              })
            : null,
          mountedSessions.filter(session => session.projectId === projectId).map(session => I.jsx('div', {
            'data-session-id': session.id,
            hidden: restoring || session.id !== activeSession.id,
            inert: restoring || session.id !== activeSession.id || sessionsOpen ? '' : undefined,
            style: { display: restoring || session.id !== activeSession.id ? 'none' : 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
            children: I.jsx(On, {
              chatId: session.id,
              view,
              initialMessages: session.messages,
              initialSummary: session.summary,
              initialModelSelection: session.modelSelection,
              onSessionSync: handleSessionSync,
              onSessionSaveStatus: handleSaveStatus,
              onSessionRuntimeStatus: handleRuntimeStatus,
              sessionVisible: !restoring && session.id === activeSession.id,
            }),
          }, session.mountKey)),
          sessionsOpen &&
            I.jsx(WorkbenchSessionsDrawer, {
              sessions: [...sessions, ...Object.entries(runtimeStates)
                .filter(([sessionId, state]) => state.messageCount > 0 && !sessions.some(session => session.sessionId === sessionId))
                .map(([sessionId, state]) => ({ sessionId, title: state.title, messageCount: state.messageCount }))],
              loading: listLoading,
              loadingSessionId,
              error: listError,
              activeSessionId: activeSession.id,
              runtimeStates,
              onSelect: openSession,
              onNewChat: startNewChat,
              onRename: handleRename,
              onDelete: handleDelete,
              onRetry: () => refreshSessions(),
              onClose: () => setSessionsOpen(false),
            }),
        ],
      }),
    ],
  })
}
