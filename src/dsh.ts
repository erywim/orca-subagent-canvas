import {
  closeSync,
  openSync,
  readSync,
  readdirSync,
  statSync,
  type Dirent
} from 'node:fs'
import { join, resolve, sep } from 'node:path'
import * as zlib from 'node:zlib'
import type {
  ActivityItem,
  AgentState,
  Edge,
  NodeDetail,
  NodeSummary,
  SessionChoice,
  TokenUsage
} from './protocol.ts'
import { EMPTY_TOKENS } from './protocol.ts'
import { decompress, Decompress } from './vendor/fzstd.mjs'
import {
  addTokens,
  argumentsPreview,
  asNumber,
  asString,
  contentText,
  oneLine,
  pushActivity,
  trimText
} from './util.ts'

/**
 * Reads DeepSeek Harness session logs (`$DSH_HOME/sessions/<project>/<id>/session.v4.jsonl.zstd`).
 *
 * Each session is an append-only stream of zstd frames holding JSONL events. A subagent is a
 * child session whose first events carry `origin: "subagent"` and a `subagent/descriptor`.
 * Reading is local and read-only; nothing here talks to the harness.
 */

const FRAME_READ_BYTES = 8192
const PREFIX_CHUNK_BYTES = 65536
const PREFIX_MAX_TEXT = 300_000
const MAX_NODES = 120
const MAX_DEPTH = 32
const ACTIVITY_LIMIT = 80
const MAX_TOOL_NAMES = 200

export type DshHeader = {
  id: string
  cwd: string | null
  createdAt: number | null
  parentSession: string | null
  origin: string | null
  delegationDepth: number | null
  agentPreset: string | null
}

type Descriptor = {
  mode: string | null
  provider: string | null
  label: string | null
  agentProvider: string | null
  agentModel: string | null
  effort: string | null
}

type ParsedDsh = {
  header: DshHeader | null
  descriptor: Descriptor | null
  title: string | null
  firstUserText: string | null
  lastMessage: string | null
  model: string | null
  modelProvider: string | null
  tokens: TokenUsage
  turns: number
  steps: number
  toolCalls: number
  pendingTools: Map<string, { name: string; at: number | null }>
  pendingApprovals: Map<string, { at: number | null; tool: string | null; reason: string | null }>
  openTurnStart: number | null
  lastTurnEnd: number | null
  lastTurnKind: string | null
  lastTurnError: string | null
  lastTurnDuration: number | null
  firstEventAt: number | null
  lastEventAt: number | null
  activity: ActivityItem[]
  activityCount: number
}

export type DshSessionInfo = {
  id: string
  file: string
  projectDir: string
  header: DshHeader
  size: number
  mtimeMs: number
}

export type RootAgentHint = {
  title?: string | null
  state?: string | null
  stateStartedAt?: number | null
}

export type DshGraph = {
  root: NodeSummary | null
  nodes: NodeSummary[]
  edges: Edge[]
  truncated: boolean
}

type NodeStatus = { status: AgentState; startedAt: number | null }

function emptyParsed(): ParsedDsh {
  return {
    header: null,
    descriptor: null,
    title: null,
    firstUserText: null,
    lastMessage: null,
    model: null,
    modelProvider: null,
    tokens: { ...EMPTY_TOKENS },
    turns: 0,
    steps: 0,
    toolCalls: 0,
    pendingTools: new Map(),
    pendingApprovals: new Map(),
    openTurnStart: null,
    lastTurnEnd: null,
    lastTurnKind: null,
    lastTurnError: null,
    lastTurnDuration: null,
    firstEventAt: null,
    lastEventAt: null,
    activity: [],
    activityCount: 0
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readRange(file: string, start: number, end: number): Uint8Array {
  const length = Math.max(0, end - start)
  const buffer = new Uint8Array(length)
  if (length === 0) return buffer
  const fd = openSync(file, 'r')
  try {
    let read = 0
    while (read < length) {
      const n = readSync(fd, buffer, read, length - read, start + read)
      if (n <= 0) break
      read += n
    }
    return read === length ? buffer : buffer.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

function nodeZstd(bytes: Uint8Array): Uint8Array | null {
  const fn = zlib.zstdDecompressSync
  if (typeof fn !== 'function') return null
  try {
    return fn(bytes)
  } catch {
    return null
  }
}

function statOrNull(file: string): { size: number; mtimeMs: number } | null {
  try {
    const stat = statSync(file)
    return stat.isFile() ? { size: stat.size, mtimeMs: stat.mtimeMs } : null
  } catch {
    return null
  }
}

/** Reads the first zstd frame (the session header) without decompressing the whole log. */
export function readDshHeader(file: string): DshHeader | null {
  let text: string | null = null
  for (const bytes of [FRAME_READ_BYTES, 65536]) {
    const stamp = statOrNull(file)
    if (!stamp) return null
    const slice = readRange(file, 0, Math.min(stamp.size, bytes))
    const out = nodeZstd(slice)
    if (out) {
      text = new TextDecoder().decode(out)
      break
    }
  }
  if (text === null) {
    try {
      text = new TextDecoder().decode(decompress(readRange(file, 0, statOrNull(file)?.size ?? 0)))
    } catch {
      return null
    }
  }
  const firstLine = text.split('\n', 1)[0]
  if (!firstLine.includes('"type":"session"')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(firstLine)
  } catch {
    return null
  }
  const event = record(parsed)
  if (!event || event.type !== 'session') return null
  const id = asString(event.id)
  if (!id) return null
  return {
    id,
    cwd: asString(event.cwd),
    createdAt: asNumber(event.createdAt),
    parentSession: asString(event.parentSession),
    origin: asString(event.origin),
    delegationDepth: asNumber(event.delegationDepth),
    agentPreset: asString(event.agentPreset)
  }
}

/** A prefix of the decompressed log, enough for a title or a first prompt. */
function readTextPrefix(file: string, maxText = PREFIX_MAX_TEXT): string {
  const stamp = statOrNull(file)
  if (!stamp) return ''
  const fd = openSync(file, 'r')
  let out = ''
  try {
    const decoder = new TextDecoder()
    const stream = new Decompress((chunk) => {
      out += decoder.decode(chunk, { stream: true })
    })
    const buffer = new Uint8Array(PREFIX_CHUNK_BYTES)
    let position = 0
    while (position < stamp.size && out.length < maxText) {
      const n = readSync(fd, buffer, 0, buffer.length, position)
      if (n <= 0) break
      position += n
      try {
        stream.push(buffer.subarray(0, n), false)
      } catch {
        break
      }
      if (out.includes('"type":"session/title"')) break
    }
    try {
      stream.push(new Uint8Array(0), true)
    } catch {
      // A frame can be cut short at EOF; the decoded prefix is still useful.
    }
    return out
  } finally {
    closeSync(fd)
  }
}

function descriptorOf(data: Record<string, unknown> | null): Descriptor | null {
  if (!data) return null
  return {
    mode: asString(data.mode),
    provider: asString(data.provider),
    label: asString(data.label),
    agentProvider: asString(data.agentProvider),
    agentModel: asString(data.agentModel),
    effort: asString(data.agentReasoningEffort)
  }
}

class DshTranscript {
  readonly file: string
  parsed: ParsedDsh = emptyParsed()
  activity: ActivityItem[] = []
  error: string | null = null
  lastUsed = Date.now()
  private offset = 0
  private size = 0
  private mtimeMs = 0
  private pending = ''
  private decoder = new TextDecoder()
  private failures = 0

  constructor(file: string) {
    this.file = file
  }

  reset(): void {
    this.offset = 0
    this.size = 0
    this.mtimeMs = 0
    this.pending = ''
    this.decoder = new TextDecoder()
    this.parsed = emptyParsed()
    this.activity = []
    this.error = null
    this.failures = 0
  }

  refresh(): boolean {
    this.lastUsed = Date.now()
    const stamp = statOrNull(this.file)
    if (!stamp) {
      this.error = 'The session log is no longer on disk.'
      return false
    }
    if (stamp.size === this.size && Math.trunc(stamp.mtimeMs) === Math.trunc(this.mtimeMs)) {
      return false
    }
    if (stamp.size < this.offset) this.reset()
    let changed = false
    try {
      if (this.offset === 0) {
        const bytes = readRange(this.file, 0, stamp.size)
        changed = this.consume(bytes)
        this.offset = stamp.size
      } else {
        const bytes = readRange(this.file, this.offset, stamp.size)
        if (bytes.length > 0) {
          changed = this.consume(bytes)
          this.offset = stamp.size
        }
      }
      this.failures = 0
      this.error = null
    } catch {
      // The harness appends frame by frame. A read can catch a frame half-written;
      // leave the offset put and try again on the next poll. Repeated failures mean
      // the log is not the format we think it is, so re-read it from zero once.
      this.failures += 1
      if (this.failures >= 4) {
        this.reset()
        this.error = 'The session log could not be read.'
      }
      return false
    }
    this.size = stamp.size
    this.mtimeMs = stamp.mtimeMs
    return changed
  }

  private consume(bytes: Uint8Array): boolean {
    let text: string
    try {
      text = this.decoder.decode(decompress(bytes), { stream: true })
    } catch {
      throw new Error('not a zstd frame stream')
    }
    if (!text) return false
    const combined = this.pending + text
    const lines = combined.split('\n')
    this.pending = lines.pop() ?? ''
    let changed = false
    for (const line of lines) {
      if (!line.trim()) continue
      let event: Record<string, unknown>
      try {
        const parsed = JSON.parse(line) as unknown
        const rec = record(parsed)
        if (!rec) continue
        event = rec
      } catch {
        continue
      }
      this.apply(event)
      changed = true
    }
    return changed
  }

  private apply(event: Record<string, unknown>): void {
    const type = asString(event.type)
    if (!type) return
    const time = asNumber(event.time)
    if (time !== null) {
      if (this.parsed.firstEventAt === null) this.parsed.firstEventAt = time
      this.parsed.lastEventAt = this.parsed.lastEventAt === null
        ? time
        : Math.max(this.parsed.lastEventAt, time)
    }
    const data = record(event.data)

    if (type === 'session') {
      const id = asString(event.id)
      if (id) {
        this.parsed.header = {
          id,
          cwd: asString(event.cwd),
          createdAt: asNumber(event.createdAt),
          parentSession: asString(event.parentSession),
          origin: asString(event.origin),
          delegationDepth: asNumber(event.delegationDepth),
          agentPreset: asString(event.agentPreset)
        }
      }
      return
    }

    switch (type) {
      case 'subagent/descriptor':
        this.parsed.descriptor = descriptorOf(data)
        return
      case 'session/title': {
        const title = asString(data?.title)
        if (title) this.parsed.title = title
        return
      }
      case 'user/message': {
        const message = record(data?.message)
        const text = contentText(message?.content, 2000)
        if (text) {
          if (this.parsed.firstUserText === null) this.parsed.firstUserText = text
          this.addActivity({ at: time, kind: 'user', title: 'Prompt', detail: trimText(text, 1200) })
        }
        return
      }
      case 'assistant/message':
        this.applyAssistant(data, time)
        return
      case 'tool/call': {
        const callId = asString(data?.callId) ?? asString(data?.id)
        const name = asString(data?.name) ?? 'tool'
        if (callId) {
          this.parsed.pendingTools.set(callId, { name, at: time })
          if (this.parsed.pendingTools.size > MAX_TOOL_NAMES) {
            const oldest = this.parsed.pendingTools.keys().next().value
            if (oldest !== undefined) this.parsed.pendingTools.delete(oldest)
          }
        }
        this.parsed.toolCalls += 1
        this.addActivity({
          at: time,
          kind: 'tool',
          title: name,
          detail: argumentsPreview(data?.arguments),
          status: 'running'
        })
        return
      }
      case 'tool/result': {
        const callId = asString(data?.toolCallId) ?? asString(data?.callId)
        const pending = callId ? this.parsed.pendingTools.get(callId) : undefined
        if (callId) this.parsed.pendingTools.delete(callId)
        const message = record(data?.message)
        const text = contentText(message?.content, 4000)
        const failed = data?.isError === true || message?.isError === true
        this.addActivity({
          at: time,
          kind: 'result',
          title: `${pending?.name ?? 'Tool'} result`,
          detail: trimText(text, 900),
          status: failed ? 'error' : 'ok'
        })
        return
      }
      case 'step/start':
        this.parsed.steps += 1
        return
      case 'turn/start': {
        this.parsed.turns += 1
        this.parsed.openTurnStart = time
        this.parsed.lastTurnKind = null
        this.parsed.lastTurnError = null
        return
      }
      case 'turn/end': {
        const reason = record(data?.reason)
        const kind = asString(reason?.kind) ?? 'completed'
        const error = record(reason?.error)
        this.parsed.lastTurnKind = kind
        this.parsed.lastTurnEnd = time
        if (this.parsed.openTurnStart !== null && time !== null) {
          this.parsed.lastTurnDuration = Math.max(0, time - this.parsed.openTurnStart)
        }
        this.parsed.openTurnStart = null
        if (kind === 'error') {
          this.parsed.lastTurnError =
            asString(error?.message) ?? asString(reason?.message) ?? 'The turn failed.'
          this.addActivity({
            at: time,
            kind: 'error',
            title: 'Turn failed',
            detail: trimText(this.parsed.lastTurnError, 900)
          })
        }
        return
      }
      case 'approval/asked': {
        const id = asString(data?.id) ?? `approval-${this.activity.length}`
        const tool = asString(data?.toolName)
        const reason = asString(data?.reason)
        this.parsed.pendingApprovals.set(id, { at: time, tool, reason })
        this.addActivity({
          at: time,
          kind: 'approval',
          title: 'Approval requested',
          detail: trimText(reason ?? (tool ? `The agent wants to run ${tool}.` : null), 600)
        })
        return
      }
      case 'approval/decided': {
        const id = asString(data?.id)
        if (id) this.parsed.pendingApprovals.delete(id)
        return
      }
      default:
        return
    }
  }

  private applyAssistant(data: Record<string, unknown> | null, time: number | null): void {
    const message = record(data?.message)
    const source = record(message?.source)
    const model = asString(source?.model)
    if (model) this.parsed.model = model
    const provider = asString(source?.provider)
    if (provider) this.parsed.modelProvider = provider
    const usage = record(data?.usage)
    if (usage) {
      addTokens(
        this.parsed.tokens,
        asNumber(usage.inputTokens) ?? 0,
        asNumber(usage.outputTokens) ?? 0,
        asNumber(usage.totalTokens) ?? undefined
      )
    }
    const content = message?.content
    if (!Array.isArray(content)) return
    const textParts: string[] = []
    for (const block of content) {
      const rec = record(block)
      if (!rec) continue
      if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
        textParts.push(rec.text)
      } else if (rec.type === 'reasoning' && typeof rec.text === 'string' && rec.text.trim()) {
        this.addActivity({
          at: time,
          kind: 'reasoning',
          title: 'Reasoning',
          detail: trimText(rec.text, 700)
        })
      }
    }
    if (textParts.length > 0) {
      const text = textParts.join('\n\n')
      this.parsed.lastMessage = trimText(text, 2000)
      this.addActivity({
        at: time,
        kind: 'assistant',
        title: 'Assistant',
        detail: trimText(text, 1200)
      })
    }
  }

  private addActivity(item: ActivityItem): void {
    pushActivity(this.activity, item, ACTIVITY_LIMIT)
    this.parsed.activityCount += 1
  }
}

export type DshStoreOptions = {
  /** `$DSH_HOME`; defaults to `~/.dsh`. */
  home: string
  now: () => number
  /** How long an open turn may go quiet before it is shown as inactive. */
  staleMs: number
}

export class DshStore {
  readonly home: string
  readonly sessionsDir: string
  available = false
  private readonly now: () => number
  private readonly staleMs: number
  private sessions = new Map<string, DshSessionInfo>()
  private headerCache = new Map<string, DshHeader>()
  private transcripts = new Map<string, DshTranscript>()
  private titleCache = new Map<string, { stamp: string; title: string | null }>()
  private indexedAt = -Infinity
  /**
   * New sessions are discovered by the file watcher (which forces a rescan), so the periodic
   * rescan only needs to cover a missed notification and can be slow.
   */
  private readonly indexTtlMs = 5000

  constructor(options: DshStoreOptions) {
    this.home = options.home
    this.sessionsDir = join(options.home, 'sessions')
    this.now = options.now
    this.staleMs = options.staleMs
  }

  refreshIndex(force = false): void {
    const now = this.now()
    if (!force && now - this.indexedAt < this.indexTtlMs) return
    this.indexedAt = now
    const next = new Map<string, DshSessionInfo>()
    let available = false
    try {
      const projects = readdirSync(this.sessionsDir, { withFileTypes: true })
      available = true
      for (const project of projects) {
        if (!project.isDirectory()) continue
        const projectDir = join(this.sessionsDir, project.name)
        let sessions: Dirent[] = []
        try {
          sessions = readdirSync(projectDir, { withFileTypes: true })
        } catch {
          continue
        }
        for (const session of sessions) {
          if (!session.isDirectory()) continue
          const file = join(projectDir, session.name, 'session.v4.jsonl.zstd')
          const stamp = statOrNull(file)
          if (!stamp) continue
          let header = this.headerCache.get(file)
          if (!header) {
            header = readDshHeader(file) ?? undefined
            if (!header) continue
            this.headerCache.set(file, header)
          }
          next.set(header.id, {
            id: header.id,
            file,
            projectDir,
            header,
            size: stamp.size,
            mtimeMs: stamp.mtimeMs
          })
        }
      }
    } catch {
      available = false
    }
    this.available = available
    this.sessions = next
    // Sessions that vanished take their parsed state with them.
    for (const [file] of this.transcripts) {
      if (![...next.values()].some((info) => info.file === file)) this.transcripts.delete(file)
    }
  }

  has(id: string): boolean {
    this.refreshIndex()
    return this.sessions.has(id)
  }

  get(id: string): DshSessionInfo | null {
    this.refreshIndex()
    return this.sessions.get(id) ?? null
  }

  /** Root sessions whose working directory is the workspace, exact matches first. */
  rootsForCwd(cwd: string): DshSessionInfo[] {
    this.refreshIndex()
    const target = resolve(cwd)
    const exact: DshSessionInfo[] = []
    const nested: DshSessionInfo[] = []
    for (const info of this.sessions.values()) {
      if (!isRootHeader(info.header)) continue
      const sessionCwd = info.header.cwd ? resolve(info.header.cwd) : null
      if (!sessionCwd) continue
      if (sessionCwd === target) exact.push(info)
      else if (sessionCwd.startsWith(target + sep) || target.startsWith(sessionCwd + sep)) {
        nested.push(info)
      }
    }
    const byNewest = (a: DshSessionInfo, b: DshSessionInfo): number => b.mtimeMs - a.mtimeMs
    return [...exact.sort(byNewest), ...nested.sort(byNewest)]
  }

  /** The project folders that hold this workspace's sessions, for change watching. */
  watchDirs(cwd: string): string[] {
    const dirs = new Set<string>()
    for (const info of this.rootsForCwd(cwd)) dirs.add(info.projectDir)
    return [...dirs]
  }

  /** Root session choices for the picker, newest first. */
  choices(cwd: string | null, limit = 20): SessionChoice[] {
    const roots = cwd ? this.rootsForCwd(cwd) : []
    return roots.slice(0, limit).map((info) => {
      const transcript = this.transcripts.get(info.file)
      const parsed = transcript?.parsed
      const status = parsed ? this.statusOf(parsed, false, null) : null
      const title =
        parsed?.title ??
        this.peekTitle(info.file) ??
        oneLine(parsed?.firstUserText, 80) ??
        `Session ${info.id.slice(-8)}`
      return {
        id: info.id,
        provider: 'dsh' as const,
        title,
        status: status?.status ?? (this.now() - info.mtimeMs < 15_000 ? 'working' : 'waiting'),
        createdAt: info.header.createdAt,
        updatedAt: info.mtimeMs,
        subagents: this.descendantCount(info.id),
        running:
          status?.status === 'working' ||
          status?.status === 'blocked' ||
          this.now() - info.mtimeMs < 15_000
      }
    })
  }

  graph(rootId: string, rootAgent: RootAgentHint | null = null): DshGraph | null {
    this.refreshIndex()
    const rootInfo = this.sessions.get(rootId)
    if (!rootInfo) return null
    const nodes: NodeSummary[] = []
    const edges: Edge[] = []
    const seen = new Set<string>()
    let truncated = false
    const queue: { info: DshSessionInfo; parentId: string | null; depth: number }[] = [
      { info: rootInfo, parentId: null, depth: 0 }
    ]
    while (queue.length > 0) {
      const { info, parentId, depth } = queue.shift()!
      if (seen.has(info.id)) continue
      seen.add(info.id)
      if (nodes.length >= MAX_NODES) {
        truncated = true
        break
      }
      const transcript = this.transcriptFor(info)
      const parsed = transcript.parsed
      const isRoot = info.id === rootId
      if (!isRoot && !isSpawnSubagent(parsed)) continue
      const node = this.nodeFor(info, parsed, parentId, depth, isRoot, rootAgent)
      nodes.push(node)
      if (parentId) edges.push({ from: parentId, to: node.id })
      if (depth >= MAX_DEPTH) {
        truncated = true
        continue
      }
      for (const child of this.childrenOf(info.id)) {
        if (!seen.has(child.id)) queue.push({ info: child, parentId: node.id, depth: depth + 1 })
      }
    }
    const childCounts = new Map<string, number>()
    for (const edge of edges) childCounts.set(edge.from, (childCounts.get(edge.from) ?? 0) + 1)
    for (const node of nodes) node.childCount = childCounts.get(node.id) ?? 0
    return {
      root: nodes.find((node) => node.id === rootId) ?? null,
      nodes,
      edges,
      truncated
    }
  }

  detail(rootId: string, sessionId: string, rootAgent: RootAgentHint | null = null): NodeDetail | null {
    const graph = this.graph(rootId, rootAgent)
    const node = graph?.nodes.find((candidate) => candidate.id === sessionId)
    if (!node) return null
    const info = this.sessions.get(sessionId)
    if (!info) return null
    const transcript = this.transcriptFor(info)
    const parsed = transcript.parsed
    const path: { id: string; label: string }[] = []
    let cursor: NodeSummary | undefined = node
    const guard = new Set<string>()
    while (cursor && !guard.has(cursor.id)) {
      guard.add(cursor.id)
      path.unshift({ id: cursor.id, label: cursor.label })
      const parentId: string | null = cursor.parentId
      cursor = parentId ? graph?.nodes.find((candidate) => candidate.id === parentId) : undefined
    }
    return {
      node,
      path,
      activity: [...transcript.activity],
      startedAt: parsed.firstEventAt ?? info.header.createdAt,
      endedAt: parsed.openTurnStart === null ? parsed.lastTurnEnd : null,
      turnCount: parsed.turns,
      transcriptPath: info.file,
      error: parsed.lastTurnError
    }
  }

  private transcriptFor(info: DshSessionInfo): DshTranscript {
    let transcript = this.transcripts.get(info.file)
    if (!transcript) {
      transcript = new DshTranscript(info.file)
      this.transcripts.set(info.file, transcript)
    }
    transcript.refresh()
    if (this.transcripts.size > 200) {
      const oldest = [...this.transcripts.entries()]
        .filter(([file]) => file !== info.file)
        .sort((a, b) => a[1].lastUsed - b[1].lastUsed)
        .slice(0, this.transcripts.size - 200)
      for (const [file] of oldest) this.transcripts.delete(file)
    }
    return transcript
  }

  private childrenOf(id: string): DshSessionInfo[] {
    const children: DshSessionInfo[] = []
    for (const info of this.sessions.values()) {
      if (info.header.parentSession === id) children.push(info)
    }
    return children.sort((a, b) => (a.header.createdAt ?? a.mtimeMs) - (b.header.createdAt ?? b.mtimeMs))
  }

  private descendantCount(rootId: string): number {
    const seen = new Set<string>([rootId])
    let count = 0
    const queue = [rootId]
    while (queue.length > 0) {
      const id = queue.shift()!
      for (const info of this.sessions.values()) {
        if (info.header.parentSession !== id || seen.has(info.id)) continue
        if (info.header.origin !== 'subagent') continue
        seen.add(info.id)
        count += 1
        queue.push(info.id)
      }
    }
    return count
  }

  private nodeFor(
    info: DshSessionInfo,
    parsed: ParsedDsh,
    parentId: string | null,
    depth: number,
    isRoot: boolean,
    rootAgent: RootAgentHint | null
  ): NodeSummary {
    const base = this.statusOf(parsed, isRoot, rootAgent)
    const descriptor = parsed.descriptor
    const label = isRoot
      ? parsed.title ??
        oneLine(rootAgent?.title, 100) ??
        oneLine(parsed.firstUserText, 100) ??
        'Session'
      : descriptor?.label ??
        parsed.title ??
        oneLine(parsed.firstUserText, 100) ??
        'Subagent'
    const now = this.now()
    const durationMs =
      parsed.openTurnStart !== null
        ? Math.max(0, now - parsed.openTurnStart)
        : parsed.lastTurnDuration
    return {
      id: info.id,
      parentId,
      depth,
      kind: isRoot ? 'session' : 'subagent',
      label,
      agentType: isRoot ? 'dsh' : descriptor?.mode ?? 'subagent',
      provider: 'dsh',
      agentProvider: descriptor?.agentProvider ?? parsed.modelProvider,
      model: descriptor?.agentModel ?? parsed.model,
      mode: descriptor?.mode ?? null,
      effort: descriptor?.effort ?? info.header.agentPreset,
      status: base.status,
      statusStartedAt: base.startedAt,
      createdAt: parsed.header?.createdAt ?? info.header.createdAt,
      updatedAt: parsed.lastEventAt ?? info.mtimeMs,
      durationMs,
      tokens: { ...parsed.tokens },
      steps: parsed.steps,
      toolCalls: parsed.toolCalls,
      currentTool: this.currentTool(parsed),
      lastMessage: oneLine(parsed.lastMessage, 220),
      error: oneLine(parsed.lastTurnError, 300),
      sessionId: info.id,
      childCount: 0,
      activityCount: parsed.activityCount
    }
  }

  private currentTool(parsed: ParsedDsh): string | null {
    if (parsed.openTurnStart === null) return null
    let latest: { name: string; at: number | null } | null = null
    for (const pending of parsed.pendingTools.values()) {
      if (!latest || (pending.at ?? 0) > (latest.at ?? 0)) latest = pending
    }
    return latest?.name ?? null
  }

  private statusOf(
    parsed: ParsedDsh,
    isRoot: boolean,
    rootAgent: RootAgentHint | null
  ): NodeStatus {
    const now = this.now()
    let status: AgentState
    let startedAt: number | null
    if (parsed.pendingApprovals.size > 0) {
      const stamps = [...parsed.pendingApprovals.values()].map((item) => item.at ?? now)
      status = 'blocked'
      startedAt = Math.min(...stamps)
    } else {
      const question = [...parsed.pendingTools.values()].find(
        (tool) => tool.name === 'ask_user_question'
      )
      if (question) {
        status = 'blocked'
        startedAt = question.at
      } else if (parsed.openTurnStart !== null) {
        const last = parsed.lastEventAt ?? parsed.openTurnStart
        if (now - last <= this.staleMs) {
          status = 'working'
          startedAt = parsed.openTurnStart
        } else {
          status = 'inactive'
          startedAt = last
        }
      } else if (parsed.lastTurnKind === 'completed') {
        status = 'done'
        startedAt = parsed.lastTurnEnd
      } else if (parsed.lastTurnKind === 'error') {
        status = 'failed'
        startedAt = parsed.lastTurnEnd
      } else if (
        parsed.lastTurnKind === 'interrupted' ||
        parsed.lastTurnKind === 'aborted' ||
        parsed.lastTurnKind === 'cancelled'
      ) {
        status = 'cancelled'
        startedAt = parsed.lastTurnEnd
      } else if (parsed.turns === 0) {
        status = 'waiting'
        startedAt = parsed.header?.createdAt ?? parsed.firstEventAt
      } else {
        status = 'inactive'
        startedAt = parsed.lastEventAt
      }
    }
    if (!isRoot) return { status, startedAt }
    return this.mergeRootAgent({ status, startedAt }, rootAgent)
  }

  /** Orca knows the pane's live state even when the last log frame is old. */
  private mergeRootAgent(base: NodeStatus, rootAgent: RootAgentHint | null): NodeStatus {
    if (!rootAgent?.state) return base
    if (base.status === 'failed' || base.status === 'cancelled' || base.status === 'blocked') {
      return base
    }
    const state = rootAgent.state
    if (state === 'working') {
      return { status: 'working', startedAt: rootAgent.stateStartedAt ?? base.startedAt }
    }
    if (state === 'blocked') {
      return { status: 'blocked', startedAt: rootAgent.stateStartedAt ?? base.startedAt }
    }
    if (state === 'waiting' && base.status !== 'working') {
      return { status: 'waiting', startedAt: rootAgent.stateStartedAt ?? base.startedAt }
    }
    if (state === 'done' && base.status === 'done') {
      return { status: 'waiting', startedAt: base.startedAt }
    }
    return base
  }

  private peekTitle(file: string): string | null {
    const stamp = statOrNull(file)
    if (!stamp) return null
    const key = `${Math.trunc(stamp.mtimeMs)}:${stamp.size}`
    const cached = this.titleCache.get(file)
    if (cached && cached.stamp === key) return cached.title
    let title: string | null = null
    const text = readTextPrefix(file)
    for (const line of text.split('\n')) {
      if (!line.includes('"type":"session/title"') && !line.includes('"type":"user/message"')) {
        continue
      }
      try {
        const event = record(JSON.parse(line) as unknown)
        if (!event) continue
        if (event.type === 'session/title') {
          const data = record(event.data)
          const value = asString(data?.title)
          if (value) {
            title = value
            break
          }
        }
        if (event.type === 'user/message' && title === null) {
          const data = record(event.data)
          const message = record(data?.message)
          title = contentText(message?.content, 100)
        }
      } catch {
        // A prefix can end mid-line; skip it.
      }
    }
    this.titleCache.set(file, { stamp: key, title })
    return title
  }
}

export function isRootHeader(header: DshHeader): boolean {
  return header.origin !== 'subagent' && !header.parentSession
}

function isSpawnSubagent(parsed: ParsedDsh): boolean {
  const descriptor = parsed.descriptor
  return parsed.header?.origin === 'subagent' && descriptor?.provider === 'spawn'
}
