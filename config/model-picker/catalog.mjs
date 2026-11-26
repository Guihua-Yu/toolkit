import Settings from '@overleaf/settings'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { getProvider, getGatewayFetch } from './WorkbenchAiClient.mjs'

let snapshot
let pending

function sources() {
  const gateway = Settings.workbenchAi
  return [
    { key: 'gateway', label: '已配置网关', url: gateway.baseURL, token: gateway.apiKey, provider: getProvider, request: getGatewayFetch() },
    { key: 'ollama', label: 'Ollama', url: 'http://host.docker.internal:11434/v1' },
    { key: 'lmstudio', label: 'LM Studio', url: 'http://host.docker.internal:1234/v1' },
  ].filter((source, index, entries) =>
    entries.findIndex(other => other.url.replace(/\/+$/, '') === source.url.replace(/\/+$/, '')) === index)
}

async function discover(source) {
  const baseURL = source.url.replace(/\/+$/, '')
  const response = await (source.request || fetch)(`${baseURL}/models`, {
    headers: source.token ? { Authorization: `Bearer ${source.token}` } : {},
    redirect: 'error',
    signal: AbortSignal.timeout(3500),
  })
  if (!response.ok) throw new Error('Model directory unavailable')
  const { data } = await response.json()
  const ids = [...new Set(data.map(entry => entry.id).filter(id => typeof id === 'string' && id.length))]
  const provider = source.provider?.() || createOpenAICompatible({ name: source.key, baseURL })
  return ids.map(id => ({ key: `${source.key}:${id}`, source: source.label, id, provider }))
}

export async function catalog() {
  if (snapshot && Date.now() < snapshot.expires) return snapshot.entries
  pending ??= Promise.allSettled(sources().map(discover)).then(results => {
    const entries = results.flatMap(result => result.status === 'fulfilled' ? result.value : [])
    snapshot = { entries, expires: Date.now() + (entries.length ? 30000 : 5000) }
    return entries
  }).finally(() => { pending = undefined })
  return pending
}

export async function listModels(req, res) {
  const entries = await catalog()
  res.set('Cache-Control', 'private, no-store').json({
    defaultModel: Settings.workbenchAi.model,
    models: entries.map(({ key, source, id }) => ({ key, source, id })),
  })
}
