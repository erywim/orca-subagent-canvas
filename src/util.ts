import type { ActivityItem, TokenUsage } from './protocol.ts'

export function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value))
}

export function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

/** Collapses runs of whitespace and trims, for card-sized labels. */
export function oneLine(value: string | null | undefined, max: number): string | null {
  if (!value) return null
  const text = value.replace(/\s+/g, ' ').trim()
  if (!text) return null
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text
}

/** Keeps newlines but caps the text; for detail panes and activity rows. */
export function trimText(value: string | null | undefined, max: number): string | null {
  if (!value) return null
  const text = value.trim()
  if (!text) return null
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text
}

export function addTokens(target: TokenUsage, input: number, output: number, total?: number): void {
  target.input += Math.max(0, input)
  target.output += Math.max(0, output)
  target.total += Math.max(0, total ?? input + output)
}

/** A tool call's arguments as a short human hint, not raw JSON. */
export function argumentsPreview(raw: unknown): string | null {
  let text: string | null = null
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown
      text = argumentsPreview(parsed)
      return text
    } catch {
      return oneLine(raw, 220)
    }
  }
  if (raw && typeof raw === 'object') {
    const record = raw as Record<string, unknown>
    for (const key of [
      'command',
      'description',
      'file_path',
      'path',
      'pattern',
      'query',
      'url',
      'prompt',
      'task',
      'label',
      'title'
    ]) {
      const value = record[key]
      if (typeof value === 'string' && value.trim()) {
        return oneLine(value, 220)
      }
    }
    try {
      return oneLine(JSON.stringify(raw), 220)
    } catch {
      return null
    }
  }
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw)
  return null
}

/** Pulls readable text out of assorted provider content shapes. */
export function contentText(content: unknown, max = 4000): string | null {
  if (typeof content === 'string') return trimText(content, max)
  if (!Array.isArray(content)) return null
  const parts: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const record = block as Record<string, unknown>
    if (record.type === 'text' && typeof record.text === 'string') {
      parts.push(record.text)
    } else if (record.type === 'tool_result') {
      const nested = contentText(record.content, max)
      if (nested) parts.push(nested)
    }
  }
  return parts.length > 0 ? trimText(parts.join('\n\n'), max) : null
}

export function pushActivity(
  activity: ActivityItem[],
  item: ActivityItem,
  max = 80
): ActivityItem[] {
  activity.push(item)
  if (activity.length > max) activity.splice(0, activity.length - max)
  return activity
}

export function parseIsoTime(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/** Safe JSON parse that returns null instead of throwing. */
export function parseJson<T = unknown>(text: string): T | null {
  try {
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

/** Cache-key helper for "file changed" checks. */
export function fileStamp(mtimeMs: number, size: number): string {
  return `${Math.trunc(mtimeMs)}:${size}`
}
