import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync, type Dirent } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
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
import {
  addTokens,
  argumentsPreview,
  asNumber,
  asString,
  contentText,
  oneLine,
  parseIsoTime,
  parseJson,
  pushActivity,
  trimText
} from './util.ts'

/**
 * Reads Claude Code's local transcripts (`~/.claude/projects/<encoded-cwd>/`).
 *
 * A session is `<session-id>.jsonl`; each subagent is
 * `<session-id>/subagents/agent-<agent-id>.jsonl` with a `.meta.json` beside it.
 * Status comes from the transcript's last message plus its freshness, because
 * Claude keeps no explicit end marker in the file.
 */

const MAX_NODES = 120
const ACTIVITY_LIMIT = 80
const PREFIX_BYTES = 65536
const MAX_TOOL_NAMES = 200

/**
 * Orca's one-shot text tasks (chat naming, dictation cleanup) run as `sdk-cli` sessions in the
 * same project folder as the conversation they serve. Orca hides them from Session History, and
 * the canvas must too: they are not conversations the person has open.
 */
const ONE_SHOT_PROMPT_OPENINGS = [
  "Name this chat from the user's first request.",
  'Clean up text someone dictated by voice.'
]
const ONE_SHOT_MAX_MESSAGES = 6
/** One-shot runs are small; a file past this bound is left visible rather than misjudged. */
const ONE_SHOT_SCAN_BYTES = 1024 * 1024

type ParsedClaude = {
  firstUserText: string | null
  lastMessage: string | null
  title: string | null
  model: string | null
  effort: string | null
  tokens: TokenUsage
  assistantMessages: number
  userMessages: number
  toolCalls: number
  pendingTools: Map<string, { name: string; at: number | null }>
  firstAt: number | null
  lastAt: number | null
  lastUserAt: number | null
  lastAssistantAt: number | null
  lastRole: 'user' | 'assistant' | 'system' | null
  lastStopReason: string | null
  error: string | null
  activity: ActivityItem[]
  activityCount: number
}

function emptyParsed(): ParsedClaude {
  return {
    firstUserText: null,
    lastMessage: null,
    title: null,
    model: null,
    effort: null,
    tokens: { ...EMPTY_TOKENS },
    assistantMessages: 0,
    userMessages: 0,
    toolCalls: 0,
    pendingTools: new Map(),
    firstAt: null,
    lastAt: null,
    lastUserAt: null,
    lastAssistantAt: null,
    lastRole: null,
    lastStopReason: null,
    error: null,
    activity: [],
    activityCount: 0
  }
}

type ClaudeMeta = {
  agentType: string | null
  description: string | null
  toolUseId: string | null
  parentAgentId: string | null
  spawnDepth: number | null
  requestShape: string | null
  agentId: string | null
  workflowPhase: string | null
}

/** One agent entry in a Workflow run's persisted progress list. */
type RawWorkflowMember = {
  type?: unknown
  label?: unknown
  phaseTitle?: unknown
  agentId?: unknown
  state?: unknown
  model?: unknown
  tokens?: unknown
  durationMs?: unknown
  startedAt?: unknown
  resultPreview?: unknown
}

/** `<session-dir>/workflows/<run>.json`, the run's own persisted summary. */
type RawWorkflowRun = {
  runId?: unknown
  workflowName?: unknown
  summary?: unknown
  status?: unknown
  agentCount?: unknown
  totalTokens?: unknown
  totalToolCalls?: unknown
  durationMs?: unknown
  startTime?: unknown
  timestamp?: unknown
  defaultModel?: unknown
  workflowProgress?: unknown
}

type ClaudeRootInfo = {
  id: string
  projectDir: string
  transcriptPath: string | null
  subagentsDir: string | null
  mtimeMs: number
  size: number
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function statOrNull(path: string): { size: number; mtimeMs: number } | null {
  try {
    const stat = statSync(path)
    return stat.isFile() ? { size: stat.size, mtimeMs: stat.mtimeMs } : null
  } catch {
    return null
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function directoryMtime(path: string): number {
  try {
    const stat = statSync(path)
    return stat.isDirectory() ? stat.mtimeMs : 0
  } catch {
    return 0
  }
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

function readTextPrefix(file: string, maxBytes = PREFIX_BYTES): string {
  const stamp = statOrNull(file)
  if (!stamp) return ''
  return new TextDecoder().decode(readRange(file, 0, Math.min(stamp.size, maxBytes)))
}

function readTextTail(file: string, maxBytes = PREFIX_BYTES): string {
  const stamp = statOrNull(file)
  if (!stamp) return ''
  return new TextDecoder().decode(
    readRange(file, Math.max(0, stamp.size - maxBytes), stamp.size)
  )
}

const CLAUDE_PROJECT_DIR_MAX = 200

/** Claude's 31x hash of the original path, used only when the encoded name is too long. */
function claudeProjectDirHash(cwd: string): number {
  let hash = 0
  for (let index = 0; index < cwd.length; index += 1) {
    hash = ((hash << 5) - hash + cwd.charCodeAt(index)) | 0
  }
  return hash
}

/**
 * Claude truncates a project folder name longer than 200 characters and appends a base-36 hash
 * of the original path, so a long workspace path would otherwise point at a folder that does not
 * exist. Keep this in sync with Claude's own project-dir resolver.
 */
export function claudeProjectDirName(cwd: string): string {
  const encoded = cwd.replace(/[^A-Za-z0-9]/g, '-')
  if (encoded.length <= CLAUDE_PROJECT_DIR_MAX) return encoded
  const hash = Math.abs(claudeProjectDirHash(cwd)).toString(36)
  return `${encoded.slice(0, CLAUDE_PROJECT_DIR_MAX)}-${hash}`
}

/**
 * A Workflow label such as `subagent-3:清晨(再输出)` names one logical subagent that a later
 * Workflow run may launch again under a fresh agent id. The numbered `subagent-N` token is the
 * identity; the text after it describes that run. Labels with a role but no number (for example
 * `verify:panel`) return null and stay separate, because they name a kind of task, not one
 * persistent agent.
 */
export function workflowSubagentKey(label: string | null | undefined): string | null {
  if (!label) return null
  // The number must end the token (`subagent-3`, `subagent-3:…`), not continue into `3x`/`3.5`.
  const match = /^subagent[-_\s#]+(\d+)(?=\s|[:：(（,，]|$)/i.exec(label.trim())
  if (!match) return null
  const number = Number(match[1])
  return Number.isFinite(number) ? `subagent-${number}` : null
}

/** The Workflow run a transcript belongs to, from `subagents/workflows/<run>/`. */
export function workflowRunIdOf(file: string): string | null {
  const match = /[\\/]subagents[\\/]workflows[\\/]([^\\/]+)[\\/]/.exec(file)
  return match?.[1] ?? null
}

class ClaudeTranscript {
  readonly file: string
  parsed: ParsedClaude = emptyParsed()
  activity: ActivityItem[] = []
  error: string | null = null
  lastUsed = Date.now()
  private offset = 0
  private size = 0
  private mtimeMs = 0
  private pending = ''
  private decoder = new TextDecoder()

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
  }

  refresh(): boolean {
    this.lastUsed = Date.now()
    const stamp = statOrNull(this.file)
    if (!stamp) {
      this.error = 'The transcript is no longer on disk.'
      return false
    }
    if (stamp.size === this.size && Math.trunc(stamp.mtimeMs) === Math.trunc(this.mtimeMs)) {
      return false
    }
    if (stamp.size < this.offset) this.reset()
    let changed = false
    try {
      const bytes = readRange(this.file, this.offset, stamp.size)
      if (bytes.length > 0) {
        changed = this.consume(bytes)
        this.offset = stamp.size
      }
      this.error = null
    } catch {
      this.reset()
      return false
    }
    this.size = stamp.size
    this.mtimeMs = stamp.mtimeMs
    return changed
  }

  private consume(bytes: Uint8Array): boolean {
    const text = this.decoder.decode(bytes, { stream: true })
    const combined = this.pending + text
    const lines = combined.split('\n')
    this.pending = lines.pop() ?? ''
    let changed = false
    for (const line of lines) {
      if (!line.trim()) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      const event = record(parsed)
      if (!event) continue
      this.apply(event)
      changed = true
    }
    return changed
  }

  private apply(event: Record<string, unknown>): void {
    const type = asString(event.type)
    const at = parseIsoTime(event.timestamp)
    if (at !== null) {
      if (this.parsed.firstAt === null) this.parsed.firstAt = at
      this.parsed.lastAt = this.parsed.lastAt === null ? at : Math.max(this.parsed.lastAt, at)
    }
    if (type === 'custom-title') {
      const title = asString(event.customTitle)
      if (title) this.parsed.title = title
      return
    }
    if (type === 'last-prompt') {
      const prompt = asString(event.lastPrompt) ?? asString(event.prompt)
      if (prompt && this.parsed.firstUserText === null) {
        this.parsed.firstUserText = trimText(prompt, 200)
      }
      return
    }
    if (type === 'system') {
      const message = record(event.message)
      const text = contentText(message?.content, 800)
      const isError = event.isApiErrorMessage === true || event.level === 'error'
      if (isError && text) {
        this.parsed.error = text
        this.addActivity({ at, kind: 'error', title: 'Error', detail: trimText(text, 700) })
      }
      return
    }
    if (type === 'user') {
      this.applyUser(event, at)
      return
    }
    if (type === 'assistant') {
      this.applyAssistant(event, at)
    }
  }

  private applyUser(event: Record<string, unknown>, at: number | null): void {
    const message = record(event.message)
    if (!message) return
    const content = message.content
    const blocks = Array.isArray(content) ? content : []
    let text = typeof content === 'string' ? content : null
    const results: { name: string; detail: string | null; error: boolean }[] = []
    for (const block of blocks) {
      const rec = record(block)
      if (!rec) continue
      if (rec.type === 'tool_result') {
        const toolUseId = asString(rec.tool_use_id)
        const pending = toolUseId ? this.parsed.pendingTools.get(toolUseId) : undefined
        if (toolUseId) this.parsed.pendingTools.delete(toolUseId)
        results.push({
          name: pending?.name ?? 'Tool',
          detail: contentText(rec.content, 900),
          error: rec.is_error === true
        })
      } else if (rec.type === 'text' && typeof rec.text === 'string') {
        text = text ? `${text}\n\n${rec.text}` : rec.text
      }
    }
    if (text && text.trim() && !event.isMeta) {
      this.parsed.userMessages += 1
      this.parsed.lastUserAt = at
      if (this.parsed.firstUserText === null) this.parsed.firstUserText = trimText(text, 200)
      this.addActivity({
        at,
        kind: 'user',
        title: 'Prompt',
        detail: trimText(text, 1000)
      })
    }
    for (const result of results) {
      this.addActivity({
        at,
        kind: 'result',
        title: `${result.name} result`,
        detail: trimText(result.detail, 900),
        status: result.error ? 'error' : 'ok'
      })
    }
    this.parsed.lastRole = 'user'
  }

  private applyAssistant(event: Record<string, unknown>, at: number | null): void {
    const message = record(event.message)
    if (!message) return
    this.parsed.assistantMessages += 1
    this.parsed.lastAssistantAt = at
    this.parsed.lastRole = 'assistant'
    const model = asString(message.model)
    if (model) this.parsed.model = model
    const effort = asString(event.effort)
    if (effort) this.parsed.effort = effort
    const stop = asString(message.stop_reason)
    if (stop) this.parsed.lastStopReason = stop
    const usage = record(message.usage)
    if (usage) {
      const input =
        (asNumber(usage.input_tokens) ?? 0) +
        (asNumber(usage.cache_creation_input_tokens) ?? 0) +
        (asNumber(usage.cache_read_input_tokens) ?? 0)
      const output = asNumber(usage.output_tokens) ?? 0
      addTokens(this.parsed.tokens, input, output)
    }
    const content = message.content
    if (!Array.isArray(content)) return
    const textParts: string[] = []
    for (const block of content) {
      const rec = record(block)
      if (!rec) continue
      if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
        textParts.push(rec.text)
      } else if (rec.type === 'thinking' && typeof rec.thinking === 'string' && rec.thinking.trim()) {
        this.addActivity({
          at,
          kind: 'reasoning',
          title: 'Thinking',
          detail: trimText(rec.thinking, 700)
        })
      } else if (rec.type === 'tool_use') {
        const id = asString(rec.id)
        const name = asString(rec.name) ?? 'tool'
        if (id) {
          this.parsed.pendingTools.set(id, { name, at })
          if (this.parsed.pendingTools.size > MAX_TOOL_NAMES) {
            const oldest = this.parsed.pendingTools.keys().next().value
            if (oldest !== undefined) this.parsed.pendingTools.delete(oldest)
          }
        }
        this.parsed.toolCalls += 1
        this.addActivity({
          at,
          kind: 'tool',
          title: name,
          detail: argumentsPreview(rec.input),
          status: 'running'
        })
      }
    }
    if (textParts.length > 0) {
      const text = textParts.join('\n\n')
      this.parsed.lastMessage = trimText(text, 2000)
      this.addActivity({
        at,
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

export type ClaudeStoreOptions = {
  /** `~/.claude` (or the folder that holds `projects/`). */
  home: string
  now: () => number
  staleMs: number
}

export class ClaudeStore {
  readonly projectsDir: string
  available = false
  private readonly now: () => number
  private readonly staleMs: number
  private roots = new Map<string, ClaudeRootInfo>()
  private transcripts = new Map<string, ClaudeTranscript>()
  private metaCache = new Map<string, { stamp: string; meta: ClaudeMeta | null }>()
  private runCache = new Map<string, { stamp: string; run: RawWorkflowRun | null }>()
  private peekCache = new Map<string, { stamp: string; title: string | null; oneShot: boolean }>()
  private indexedAt = -Infinity
  /**
   * New root transcripts are discovered by the file watcher (which forces a rescan), so the
   * periodic rescan only needs to cover a missed notification and can be slow.
   */
  private readonly indexTtlMs = 5000

  constructor(options: ClaudeStoreOptions) {
    this.projectsDir = join(options.home, 'projects')
    this.now = options.now
    this.staleMs = options.staleMs
  }

  refreshIndex(force = false): void {
    const now = this.now()
    if (!force && now - this.indexedAt < this.indexTtlMs) return
    this.indexedAt = now
    const next = new Map<string, ClaudeRootInfo>()
    let available = false
    try {
      const projects = readdirSync(this.projectsDir, { withFileTypes: true })
      available = true
      for (const project of projects) {
        if (!project.isDirectory()) continue
        const projectDir = join(this.projectsDir, project.name)
        let entries: Dirent[] = []
        try {
          entries = readdirSync(projectDir, { withFileTypes: true })
        } catch {
          continue
        }
        for (const entry of entries) {
          if (entry.isFile() && entry.name.endsWith('.jsonl')) {
            const id = entry.name.slice(0, -'.jsonl'.length)
            if (id.startsWith('agent-')) continue
            const file = join(projectDir, entry.name)
            const stamp = statOrNull(file)
            if (!stamp) continue
            const existing = next.get(id)
            next.set(id, {
              id,
              projectDir,
              transcriptPath: file,
              subagentsDir: existing?.subagentsDir ?? null,
              mtimeMs: Math.max(existing?.mtimeMs ?? 0, stamp.mtimeMs),
              size: stamp.size
            })
            continue
          }
          if (!entry.isDirectory()) continue
          const subagentsDir = join(projectDir, entry.name, 'subagents')
          if (!isDirectory(subagentsDir)) continue
          const transcriptPath = join(projectDir, `${entry.name}.jsonl`)
          const stamp = statOrNull(transcriptPath)
          const existing = next.get(entry.name)
          next.set(entry.name, {
            id: entry.name,
            projectDir,
            transcriptPath: existing?.transcriptPath ?? (stamp ? transcriptPath : null),
            subagentsDir,
            mtimeMs: Math.max(existing?.mtimeMs ?? 0, stamp?.mtimeMs ?? 0, directoryMtime(subagentsDir)),
            size: Math.max(existing?.size ?? 0, stamp?.size ?? 0)
          })
        }
      }
    } catch {
      available = false
    }
    this.available = available
    this.roots = next
  }

  has(id: string): boolean {
    this.refreshIndex()
    return this.roots.has(id)
  }

  /** Orca's one-shot text tasks are not conversations and never get a canvas root. */
  isOneShot(id: string): boolean {
    this.refreshIndex()
    const root = this.roots.get(id)
    return root ? this.peekRoot(root).oneShot : false
  }

  rootsForCwd(cwd: string): ClaudeRootInfo[] {
    this.refreshIndex()
    const name = claudeProjectDirName(resolve(cwd))
    const matches: ClaudeRootInfo[] = []
    for (const root of this.roots.values()) {
      if (basename(root.projectDir) === name) matches.push(root)
    }
    return matches.sort((a, b) => b.mtimeMs - a.mtimeMs)
  }

  /**
   * The project folder that holds this workspace's transcripts: every root session there, plus
   * each root's plain and Workflow subagents underneath it. Watching it recursively is enough
   * to hear every change the canvas draws. The folder may not exist yet; watchers skip it until
   * it does.
   */
  watchDirs(cwd: string): string[] {
    return [join(this.projectsDir, claudeProjectDirName(resolve(cwd)))]
  }

  choices(cwd: string | null, limit = 20): SessionChoice[] {
    const roots = cwd ? this.rootsForCwd(cwd) : []
    const choices: SessionChoice[] = []
    for (const root of roots) {
      const parsed = this.transcripts.get(root.transcriptPath ?? '')?.parsed
      const peeked = this.peekRoot(root)
      if (peeked.oneShot) continue
      const recent = this.now() - root.mtimeMs < 15_000
      choices.push({
        id: root.id,
        provider: 'claude' as const,
        title:
          parsed?.title ??
          peeked.title ??
          oneLine(parsed?.firstUserText, 80) ??
          `Claude ${root.id.slice(0, 8)}`,
        status: recent ? 'working' : 'waiting',
        createdAt: parsed?.firstAt ?? null,
        updatedAt: root.mtimeMs,
        subagents: this.subagentCount(root),
        running: recent
      })
      if (choices.length >= limit) break
    }
    return choices
  }

  graph(rootId: string, rootAgent: RootAgentHint | null = null): ClaudeGraph | null {
    this.refreshIndex()
    const root = this.roots.get(rootId)
    if (!root) return null
    const nodes: NodeSummary[] = []
    const edges: Edge[] = []
    const parsedRoot = root.transcriptPath ? this.transcriptFor(root.transcriptPath).parsed : null
    // Orca's pane title is what the person sees on the conversation; prefer it to a raw first prompt.
    const rootLabel =
      parsedRoot?.title ??
      oneLine(rootAgent?.title, 100) ??
      oneLine(parsedRoot?.firstUserText, 100) ??
      'Claude session'
    const rootStatus = this.statusOf(parsedRoot, true, rootAgent?.state ?? null)
    const rootNode: NodeSummary = {
      id: root.id,
      parentId: null,
      depth: 0,
      kind: 'session',
      label: rootLabel,
      agentType: 'claude',
      provider: 'claude',
      agentProvider: null,
      model: parsedRoot?.model ?? null,
      mode: null,
      effort: parsedRoot?.effort ?? null,
      status: rootStatus.status,
      statusStartedAt: rootStatus.startedAt,
      createdAt: parsedRoot?.firstAt ?? null,
      updatedAt: parsedRoot?.lastAt ?? root.mtimeMs,
      durationMs: this.durationOf(parsedRoot),
      tokens: { ...(parsedRoot?.tokens ?? EMPTY_TOKENS) },
      steps: parsedRoot?.assistantMessages ?? 0,
      toolCalls: parsedRoot?.toolCalls ?? 0,
      currentTool: this.currentTool(parsedRoot),
      lastMessage: oneLine(parsedRoot?.lastMessage, 220),
      error: oneLine(parsedRoot?.error, 300),
      sessionId: root.id,
      childCount: 0,
      activityCount: parsedRoot?.activityCount ?? 0
    }
    nodes.push(rootNode)
    let truncated = false

    const subs = this.subagentsOf(root)
    const ids = new Set(subs.map((sub) => sub.id))
    // Workflow agents live under `subagents/workflows/<run>/`. Drawing every member would turn
    // a run with dozens of agents into a huge chain, so a run is one card; its members stay as
    // hidden nodes behind the run's sheet, exactly as DeepSeek Harness collapses a run.
    const runOf = new Map<string, string>()
    const plain: SubagentInfo[] = []
    const byRun = new Map<string, SubagentInfo[]>()
    for (const sub of subs) {
      const runId = workflowRunIdOf(sub.file)
      if (!runId) {
        plain.push(sub)
        continue
      }
      runOf.set(sub.id, runId)
      let members = byRun.get(runId)
      if (!members) {
        members = []
        byRun.set(runId, members)
      }
      members.push(sub)
    }
    const keyOf = (sub: SubagentInfo): string | null =>
      sub.meta?.agentType === 'workflow-subagent'
        ? workflowSubagentKey(sub.meta.description ?? sub.parsed?.title)
        : null
    const recency = (sub: SubagentInfo): number =>
      sub.parsed?.lastAt ?? sub.parsed?.firstAt ?? sub.mtimeMs
    /** Within one run, a retry of `subagent-3` replaces the previous invocation's card. */
    const logicalMembers = (members: SubagentInfo[]): SubagentInfo[] => {
      const latest = new Map<string, SubagentInfo>()
      for (const sub of members) {
        const key = keyOf(sub)
        if (!key) continue
        const previous = latest.get(key)
        if (!previous || recency(sub) > recency(previous)) latest.set(key, sub)
      }
      return members.filter((sub) => {
        const key = keyOf(sub)
        return !key || latest.get(key)?.id === sub.id
      })
    }
    const depthCache = new Map<string, number>()
    const depthOf = (id: string, guard = 0): number => {
      if (depthCache.has(id)) return depthCache.get(id)!
      const sub = subs.find((candidate) => candidate.id === id)
      if (!sub || guard > 32) return 1
      const parent = sub.meta?.parentAgentId
      const depth = parent && ids.has(parent) ? depthOf(parent, guard + 1) + 1 : 1
      depthCache.set(id, depth)
      return depth
    }
    const subNode = (
      sub: SubagentInfo,
      parentId: string,
      depth: number,
      hidden: boolean
    ): NodeSummary => {
      const parsed = sub.parsed
      const meta = sub.meta
      const status = this.statusOf(parsed, false, null)
      return {
        id: sub.id,
        parentId,
        depth,
        kind: 'subagent',
        label:
          meta?.description ??
          parsed?.title ??
          oneLine(parsed?.firstUserText, 100) ??
          'Subagent',
        agentType: meta?.agentType ?? 'subagent',
        provider: 'claude',
        agentProvider: null,
        model: parsed?.model ?? null,
        mode: meta?.requestShape ?? null,
        effort: parsed?.effort ?? null,
        status: status.status,
        statusStartedAt: status.startedAt,
        createdAt: parsed?.firstAt ?? null,
        updatedAt: parsed?.lastAt ?? sub.mtimeMs,
        durationMs: this.durationOf(parsed),
        tokens: { ...(parsed?.tokens ?? EMPTY_TOKENS) },
        steps: parsed?.assistantMessages ?? 0,
        toolCalls: parsed?.toolCalls ?? 0,
        currentTool: this.currentTool(parsed),
        lastMessage: oneLine(parsed?.lastMessage, 220),
        error: oneLine(parsed?.error, 300),
        sessionId: sub.id,
        childCount: 0,
        activityCount: parsed?.activityCount ?? 0,
        hidden,
        phase: meta?.workflowPhase ?? null
      }
    }

    const sortedPlain = [...plain].sort(
      (a, b) =>
        (a.meta?.spawnDepth ?? 1) - (b.meta?.spawnDepth ?? 1) ||
        (a.parsed?.firstAt ?? a.mtimeMs) - (b.parsed?.firstAt ?? b.mtimeMs)
    )
    for (const sub of sortedPlain) {
      if (nodes.length >= MAX_NODES) {
        truncated = true
        break
      }
      const rawParent =
        sub.meta?.parentAgentId && ids.has(sub.meta.parentAgentId)
          ? sub.meta.parentAgentId
          : root.id
      // A Task subagent delegated by a Workflow member belongs to that member's run card.
      const parentId = runOf.get(rawParent) ?? rawParent
      const depth = parentId === rawParent ? depthOf(sub.id) : 2
      const node = subNode(sub, parentId, depth, false)
      nodes.push(node)
      edges.push({ from: parentId, to: node.id })
    }

    for (const [runId, members] of byRun) {
      if (nodes.length >= MAX_NODES) {
        truncated = true
        break
      }
      const kept = logicalMembers(members)
      const raw = this.workflowRunFor(root, runId)
      const progress = Array.isArray(raw?.workflowProgress)
        ? (raw.workflowProgress.filter(
            (entry): entry is RawWorkflowMember =>
              Boolean(entry) && typeof entry === 'object' &&
              (entry as { type?: unknown }).type === 'workflow_agent'
          ))
        : []
      const statuses = kept.map((sub) => this.statusOf(sub.parsed, false, null))
      const progressStates = progress
        .map((entry) => asString(entry.state))
        .filter((state): state is string => state !== null)
      const runStatus = asString(raw?.status)
      let status: AgentState
      if (
        runStatus === 'killed' ||
        runStatus === 'interrupted' ||
        runStatus === 'cancelled' ||
        runStatus === 'canceled'
      ) {
        status = 'cancelled'
      } else if (
        runStatus === 'failed' ||
        statuses.some((entry) => entry.status === 'failed') ||
        progressStates.includes('failed')
      ) {
        status = 'failed'
      } else if (
        statuses.some((entry) => entry.status === 'blocked') ||
        progressStates.includes('blocked')
      ) {
        status = 'blocked'
      } else if (
        runStatus === 'running' ||
        runStatus === 'progress' ||
        statuses.some((entry) => entry.status === 'working') ||
        progressStates.some((state) => state === 'progress' || state === 'running' || state === 'working')
      ) {
        status = 'working'
      } else if (
        runStatus === 'completed' ||
        (statuses.length > 0 && statuses.every((entry) => entry.status === 'done' || entry.status === 'inactive'))
      ) {
        status = 'done'
      } else {
        status = statuses[0]?.status ?? 'waiting'
      }
      const tokens = { ...EMPTY_TOKENS }
      let steps = 0
      let toolCalls = 0
      let activityCount = 0
      let firstAt: number | null = null
      let lastAt: number | null = null
      let workingSince: number | null = null
      for (const sub of kept) {
        const parsed = sub.parsed
        if (parsed?.tokens) addTokens(tokens, parsed.tokens.input, parsed.tokens.output, parsed.tokens.total)
        steps += parsed?.assistantMessages ?? 0
        toolCalls += parsed?.toolCalls ?? 0
        activityCount += parsed?.activityCount ?? 0
        if (parsed?.firstAt !== null && parsed?.firstAt !== undefined) {
          firstAt = firstAt === null ? parsed.firstAt : Math.min(firstAt, parsed.firstAt)
        }
        const end = parsed?.lastAt ?? sub.mtimeMs
        lastAt = lastAt === null ? end : Math.max(lastAt, end)
      }
      const rawTotal = asNumber(raw?.totalTokens) ?? 0
      if (rawTotal > tokens.total) tokens.total = rawTotal
      const rawToolCalls = asNumber(raw?.totalToolCalls)
      if (rawToolCalls !== null) toolCalls = rawToolCalls
      const rawDuration = asNumber(raw?.durationMs)
      const rawStart = asNumber(raw?.startTime) ?? parseIsoTime(asString(raw?.timestamp))
      const createdAt = rawStart ?? firstAt
      const span = firstAt !== null && lastAt !== null ? Math.max(0, lastAt - firstAt) : null
      const durationMs = rawDuration ?? span
      const updatedAt =
        createdAt !== null && durationMs !== null ? createdAt + durationMs : lastAt
      if (status === 'working') {
        for (const entry of statuses) {
          if (entry.status === 'working' && entry.startedAt !== null) {
            workingSince = workingSince === null ? entry.startedAt : Math.min(workingSince, entry.startedAt)
          }
        }
      }
      const firstMemberLabel = kept[0]?.meta?.description ?? kept[0]?.parsed?.title ?? null
      const label =
        oneLine(asString(raw?.summary), 100) ??
        oneLine(asString(raw?.workflowName), 100) ??
        oneLine(firstMemberLabel, 100) ??
        `Workflow ${runId}`
      const summary = oneLine(asString(raw?.summary), 220) ?? oneLine(asString(raw?.workflowName), 220)
      const runNode: NodeSummary = {
        id: runId,
        parentId: root.id,
        depth: 1,
        kind: 'subagent',
        label,
        agentType: 'workflow',
        provider: 'claude',
        agentProvider: null,
        model: asString(raw?.defaultModel) ?? kept[0]?.parsed?.model ?? null,
        mode: null,
        effort: null,
        status,
        statusStartedAt: workingSince,
        createdAt,
        updatedAt,
        durationMs,
        tokens,
        steps,
        toolCalls,
        currentTool: null,
        lastMessage: summary,
        error: null,
        sessionId: runId,
        childCount: 0,
        activityCount
      }
      nodes.push(runNode)
      edges.push({ from: root.id, to: runId })
      for (const sub of kept) {
        if (nodes.length >= MAX_NODES) {
          truncated = true
          break
        }
        const memberNode = subNode(sub, runId, 2, true)
        nodes.push(memberNode)
        edges.push({ from: runId, to: memberNode.id })
      }
    }
    const childCounts = new Map<string, number>()
    for (const edge of edges) childCounts.set(edge.from, (childCounts.get(edge.from) ?? 0) + 1)
    for (const node of nodes) node.childCount = childCounts.get(node.id) ?? 0
    return { root: rootNode, nodes, edges, truncated }
  }

  detail(rootId: string, sessionId: string, rootAgent: RootAgentHint | null = null): NodeDetail | null {
    const graph = this.graph(rootId, rootAgent)
    const node = graph?.nodes.find((candidate) => candidate.id === sessionId)
    if (!node) return null
    let transcriptPath: string | null = null
    let transcript: ClaudeTranscript | null = null
    if (node.kind === 'session') {
      const root = this.roots.get(rootId)
      transcriptPath = root?.transcriptPath ?? null
      if (transcriptPath) transcript = this.transcriptFor(transcriptPath)
    } else {
      const root = this.roots.get(rootId)
      const sub = root ? this.subagentsOf(root).find((candidate) => candidate.id === sessionId) : null
      transcriptPath = sub?.file ?? null
      if (transcriptPath) transcript = this.transcriptFor(transcriptPath)
    }
    const path: { id: string; label: string }[] = []
    let cursor: NodeSummary | undefined = node
    const guard = new Set<string>()
    while (cursor && !guard.has(cursor.id)) {
      guard.add(cursor.id)
      path.unshift({ id: cursor.id, label: cursor.label })
      const parentId: string | null = cursor.parentId
      cursor = parentId ? graph?.nodes.find((candidate) => candidate.id === parentId) : undefined
    }
    const parsed = transcript?.parsed ?? null
    return {
      node,
      path,
      activity: transcript ? [...transcript.activity] : [],
      startedAt: parsed?.firstAt ?? null,
      endedAt: parsed && this.currentTool(parsed) === null ? parsed.lastAt : null,
      turnCount: parsed?.userMessages ?? 0,
      transcriptPath,
      error: parsed?.error ?? null
    }
  }

  /**
   * Agent transcripts live flat under `subagents/`, and Workflow agents under
   * `subagents/workflows/<run>/`, so walk the tree for `agent-*.jsonl` and skip the journal.
   */
  private subagentFiles(dir: string, depth = 0): string[] {
    if (depth > 3) return []
    let entries: Dirent[] = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return []
    }
    const files: string[] = []
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isFile()) {
        if (entry.name.startsWith('agent-') && entry.name.endsWith('.jsonl')) {
          files.push(path)
        }
      } else if (entry.isDirectory()) {
        files.push(...this.subagentFiles(path, depth + 1))
      }
    }
    return files
  }

  private subagentsOf(root: ClaudeRootInfo): SubagentInfo[] {
    if (!root.subagentsDir) return []
    const subs: SubagentInfo[] = []
    for (const file of this.subagentFiles(root.subagentsDir)) {
      const stamp = statOrNull(file)
      if (!stamp) continue
      const metaPath = file.replace(/\.jsonl$/, '.meta.json')
      const meta = this.metaFor(metaPath)
      const id =
        meta?.agentId ??
        basename(file).replace(/^agent-/, '').replace(/\.jsonl$/, '')
      const transcript = this.transcriptFor(file)
      subs.push({ id, file, meta, parsed: transcript.parsed, mtimeMs: stamp.mtimeMs })
    }
    return subs
  }

  private metaFor(path: string): ClaudeMeta | null {
    const stamp = statOrNull(path)
    if (!stamp) return null
    const key = `${Math.trunc(stamp.mtimeMs)}:${stamp.size}`
    const cached = this.metaCache.get(path)
    if (cached && cached.stamp === key) return cached.meta
    let meta: ClaudeMeta | null = null
    try {
      const raw = new TextDecoder().decode(readRange(path, 0, stamp.size))
      const parsed = parseJson<Record<string, unknown>>(raw)
      if (parsed) {
        meta = {
          agentType: asString(parsed.agentType),
          description: asString(parsed.description),
          toolUseId: asString(parsed.toolUseId),
          parentAgentId: asString(parsed.parentAgentId),
          spawnDepth: asNumber(parsed.spawnDepth),
          requestShape: asString(parsed.requestShape),
          agentId: asString(parsed.agentId),
          workflowPhase: asString(parsed.workflowPhase)
        }
      }
    } catch {
      meta = null
    }
    this.metaCache.set(path, { stamp: key, meta })
    return meta
  }

  /** The run summary Claude persists beside its transcripts, or null when it is gone. */
  private workflowRunFor(root: ClaudeRootInfo, runId: string): RawWorkflowRun | null {
    if (!root.subagentsDir) return null
    const file = join(dirname(root.subagentsDir), 'workflows', `${runId}.json`)
    const stamp = statOrNull(file)
    if (!stamp) return null
    const key = `${Math.trunc(stamp.mtimeMs)}:${stamp.size}`
    const cached = this.runCache.get(file)
    if (cached && cached.stamp === key) return cached.run
    let run: RawWorkflowRun | null = null
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        run = parsed as RawWorkflowRun
      }
    } catch {
      run = null
    }
    this.runCache.set(file, { stamp: key, run })
    return run
  }

  private transcriptFor(file: string): ClaudeTranscript {
    let transcript = this.transcripts.get(file)
    if (!transcript) {
      transcript = new ClaudeTranscript(file)
      this.transcripts.set(file, transcript)
    }
    transcript.refresh()
    if (this.transcripts.size > 200) {
      const stale = [...this.transcripts.entries()]
        .filter(([path]) => path !== file)
        .sort((a, b) => a[1].lastUsed - b[1].lastUsed)
        .slice(0, this.transcripts.size - 200)
      for (const [path] of stale) this.transcripts.delete(path)
    }
    return transcript
  }

  private subagentCount(root: ClaudeRootInfo): number {
    if (!root.subagentsDir) return 0
    // The canvas draws one card per Workflow run, so the picker counts runs plus Task
    // subagents rather than every member inside a run.
    const runs = new Set<string>()
    let plain = 0
    for (const file of this.subagentFiles(root.subagentsDir)) {
      const runId = workflowRunIdOf(file)
      if (runId) runs.add(runId)
      else plain += 1
    }
    return plain + runs.size
  }

  private durationOf(parsed: ParsedClaude | null): number | null {
    if (!parsed) return null
    if (this.currentTool(parsed) !== null || parsed.lastRole === 'user') {
      const from = parsed.lastUserAt ?? parsed.firstAt
      if (from !== null) return Math.max(0, this.now() - from)
    }
    if (parsed.lastAssistantAt !== null && parsed.lastUserAt !== null) {
      return Math.max(0, parsed.lastAssistantAt - parsed.lastUserAt)
    }
    if (parsed.firstAt !== null && parsed.lastAt !== null) {
      return Math.max(0, parsed.lastAt - parsed.firstAt)
    }
    return null
  }

  private currentTool(parsed: ParsedClaude | null): string | null {
    if (!parsed) return null
    let latest: { name: string; at: number | null } | null = null
    for (const pending of parsed.pendingTools.values()) {
      if (!latest || (pending.at ?? 0) > (latest.at ?? 0)) latest = pending
    }
    return latest?.name ?? null
  }

  private statusOf(
    parsed: ParsedClaude | null,
    isRoot: boolean,
    defaultRootState: string | null
  ): { status: AgentState; startedAt: number | null } {
    const now = this.now()
    let status: AgentState = 'waiting'
    let startedAt: number | null = parsed?.firstAt ?? null
    if (parsed) {
      const lastAt = parsed.lastAt
      const fresh = lastAt !== null && now - lastAt <= this.staleMs
      if (parsed.error !== null) {
        status = 'failed'
        startedAt = lastAt
      } else if (parsed.lastStopReason === 'end_turn' && parsed.pendingTools.size === 0) {
        status = 'done'
        startedAt = lastAt
      } else if (parsed.pendingTools.size > 0) {
        status = fresh ? 'working' : 'inactive'
        startedAt = parsed.lastUserAt ?? parsed.firstAt
      } else if (parsed.lastRole === 'user' || parsed.lastRole === 'assistant') {
        status = fresh ? 'working' : 'inactive'
        startedAt = parsed.lastUserAt ?? parsed.firstAt
      }
    }
    if (!isRoot) return { status, startedAt }
    return mergeRoot({ status, startedAt }, defaultRootState)
  }

  /** Whether a run whose first prompt is a one-shot task got a later prompt from the person. */
  private hasFollowUpUserPrompt(root: ClaudeRootInfo): boolean {
    if (!root.transcriptPath) return false
    const text = readTextPrefix(root.transcriptPath, root.size)
    for (const line of text.split('\n')) {
      if (!line.includes('"type":"user"')) continue
      const event = parseJson<Record<string, unknown>>(line)
      if (asString(event?.type) !== 'user' || event?.isMeta === true) continue
      const message = record(event?.message)
      const prompt = contentText(message?.content, 200)
      if (!prompt?.trim()) continue
      const opening = prompt.trimStart()
      if (!ONE_SHOT_PROMPT_OPENINGS.some((prefix) => opening.startsWith(prefix))) {
        return true
      }
    }
    return false
  }

  /** The cheap facts a picker needs: a display title and whether this run is one-shot. */
  private peekRoot(root: ClaudeRootInfo): { title: string | null; oneShot: boolean } {
    const key = `${Math.trunc(root.mtimeMs)}:${root.size}`
    const cached = this.peekCache.get(root.id)
    if (cached && cached.stamp === key) return cached
    let title: string | null = null
    let oneShot = false
    if (root.transcriptPath) {
      const tail = readTextTail(root.transcriptPath)
      for (const line of tail.split('\n').reverse()) {
        if (!line.includes('"custom-title"')) continue
        const event = parseJson<Record<string, unknown>>(line)
        const value = asString(event?.customTitle)
        if (value) {
          title = value
          break
        }
      }
      if (!title) {
        const head = readTextPrefix(root.transcriptPath)
        let firstUserText: string | null = null
        let userMessages = 0
        let messages = 0
        for (const line of head.split('\n')) {
          if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue
          const event = parseJson<Record<string, unknown>>(line)
          const type = asString(event?.type)
          if (type !== 'user' && type !== 'assistant') continue
          messages += 1
          if (type !== 'user' || event?.isMeta === true) continue
          const message = record(event?.message)
          const text = contentText(message?.content, 200)
          if (!text?.trim()) continue
          userMessages += 1
          if (!firstUserText) firstUserText = text
          if (!title) title = trimText(text, 100)
        }
        // A follow-up prompt means the person kept talking in that session, so it is not a
        // one-shot helper run. Read the whole file before judging: a truncated prefix could
        // hide that follow-up.
        if (firstUserText && userMessages === 1 && messages <= ONE_SHOT_MAX_MESSAGES) {
          const opening = firstUserText.trimStart()
          if (
            root.size <= ONE_SHOT_SCAN_BYTES &&
            ONE_SHOT_PROMPT_OPENINGS.some((prefix) => opening.startsWith(prefix))
          ) {
            // Why: a follow-up prompt means the person kept talking, which makes it a session
            // they may want back; Orca's Session History uses the same rule.
            oneShot = !this.hasFollowUpUserPrompt(root)
          }
        }
      }
    }
    if (!title && root.projectDir) {
      const custom = join(root.projectDir, root.id, 'custom-title.json')
      try {
        const raw = new TextDecoder().decode(readRange(custom, 0, statOrNull(custom)?.size ?? 0))
        title = asString(parseJson<Record<string, unknown>>(raw)?.customTitle) ?? null
      } catch {
        title = null
      }
    }
    const value = { title, oneShot }
    this.peekCache.set(root.id, { stamp: key, ...value })
    return value
  }
}

export type ClaudeGraph = {
  root: NodeSummary | null
  nodes: NodeSummary[]
  edges: Edge[]
  truncated: boolean
}

type SubagentInfo = {
  id: string
  file: string
  meta: ClaudeMeta | null
  parsed: ParsedClaude
  mtimeMs: number
}

export type RootAgentHint = {
  title?: string | null
  state?: string | null
  stateStartedAt?: number | null
}

function mergeRoot(
  base: { status: AgentState; startedAt: number | null },
  state: string | null | undefined
): { status: AgentState; startedAt: number | null } {
  if (!state) return base
  if (base.status === 'failed' || base.status === 'blocked') return base
  if (state === 'working') return { status: 'working', startedAt: base.startedAt }
  if (state === 'blocked') return { status: 'blocked', startedAt: base.startedAt }
  if (state === 'waiting' && base.status !== 'working') {
    return { status: 'waiting', startedAt: base.startedAt }
  }
  if (state === 'done' && base.status === 'done') {
    return { status: 'waiting', startedAt: base.startedAt }
  }
  return base
}

