/** Small formatting helpers shared by the canvas, the header and the detail sheet. */

export function relTime(at, now = Date.now()) {
  if (typeof at !== 'number' || !Number.isFinite(at)) return '—'
  const delta = Math.max(0, now - at)
  const seconds = Math.round(delta / 1000)
  if (seconds < 5) return 'just now'
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

export function duration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`
}

export function tokens(value) {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0
  if (n < 1000) return String(n)
  if (n < 1_000_000) {
    const k = n / 1000
    return `${k < 10 ? k.toFixed(1) : Math.round(k)}k`
  }
  return `${(n / 1_000_000).toFixed(1)}M`
}

export function clock(at) {
  if (typeof at !== 'number' || !Number.isFinite(at)) return '—'
  const date = new Date(at)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

export function modelShort(model) {
  if (!model) return ''
  let text = String(model)
  const slash = text.lastIndexOf('/')
  if (slash >= 0) text = text.slice(slash + 1)
  text = text.replace(/-\d{6}$/, '')
  return text.length > 26 ? `${text.slice(0, 25)}…` : text
}

export function providerLabel(provider) {
  if (provider === 'dsh') return 'DeepSeek Harness'
  if (provider === 'claude') return 'Claude Code'
  return 'Agent'
}

export function statusLabel(status, kind) {
  if (kind === 'session') {
    if (status === 'done') return 'Idle'
    if (status === 'working') return 'Working'
    if (status === 'blocked') return 'Needs you'
    if (status === 'waiting') return 'Idle'
    if (status === 'failed') return 'Failed'
    if (status === 'cancelled') return 'Stopped'
    return 'Inactive'
  }
  if (status === 'working') return 'Working'
  if (status === 'blocked') return 'Needs you'
  if (status === 'waiting') return 'Waiting'
  if (status === 'done') return 'Done'
  if (status === 'failed') return 'Failed'
  if (status === 'cancelled') return 'Stopped'
  return 'Inactive'
}

export function roleOf(node) {
  if (node.kind === 'session') return providerLabel(node.provider)
  const type = node.agentType
  if (!type || type === 'subagent' || type === 'dsh' || type === 'claude') return 'Subagent'
  if (type === 'workflow') return 'Workflow'
  if (type === 'workflow-subagent') return 'Agent'
  if (type === 'continuable' || type === 'one-shot') return 'Subagent'
  return type
}

export function metaLine(node) {
  const parts = [roleOf(node)]
  const model = modelShort(node.model)
  if (model) parts.push(model)
  return parts.join(' · ')
}

export function plural(n, one, many) {
  return n === 1 ? one : many
}

export function escapeText(value) {
  return value == null ? '' : String(value)
}
