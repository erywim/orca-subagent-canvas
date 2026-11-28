/**
 * The panel <-> worker contract, plus the shapes both sides share.
 *
 * The panel is a plain-JS HTML frame (no transpile step), so this file is the
 * single source of truth for what `canvas.snapshot` and `canvas.detail` return.
 */

export type Provider = 'dsh' | 'claude'

export type AgentState =
  | 'working'
  | 'blocked'
  | 'waiting'
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'inactive'

export type TokenUsage = {
  /** Prompt-side tokens, cache reads and writes included. */
  input: number
  /** Completion-side tokens. */
  output: number
  /** input + output, or the provider's own total when it reports one. */
  total: number
}

export type ActivityKind =
  | 'user'
  | 'assistant'
  | 'reasoning'
  | 'tool'
  | 'result'
  | 'error'
  | 'status'
  | 'approval'

export type ActivityItem = {
  at: number | null
  kind: ActivityKind
  title: string
  detail: string | null
  status?: 'running' | 'ok' | 'error'
}

export type NodeSummary = {
  id: string
  parentId: string | null
  depth: number
  kind: 'session' | 'subagent'
  label: string
  /** Role: Claude's agentType (`Explore`), or dsh's mode (`continuable`). */
  agentType: string | null
  provider: Provider
  /** The model provider, e.g. `magpie`, `deepseek-official`. */
  agentProvider: string | null
  model: string | null
  mode: string | null
  effort: string | null
  status: AgentState
  statusStartedAt: number | null
  createdAt: number | null
  updatedAt: number | null
  durationMs: number | null
  tokens: TokenUsage
  steps: number
  toolCalls: number
  currentTool: string | null
  lastMessage: string | null
  error: string | null
  sessionId: string
  childCount: number
  activityCount: number
  /** A Workflow member: the run card draws it when expanded and its sheet can navigate to it. */
  hidden?: boolean
  /** The Workflow phase the member ran in, when the run recorded one. */
  phase?: string | null
}

export type Edge = { from: string; to: string }

export type SessionChoice = {
  id: string
  provider: Provider
  title: string
  status: AgentState
  createdAt: number | null
  updatedAt: number | null
  subagents: number
  running: boolean
  /** True when this chat is the active tab of an on-screen pane in this workspace. */
  visible?: boolean
}

export type Snapshot = {
  version: 1
  at: number
  workspace: {
    id: string
    name: string
    path: string
    branch: string | null
    hostId: string | null
  } | null
  provider: Provider | null
  /** The highest-priority session root; kept for callers that want one. */
  rootId: string | null
  /** Every session root on the canvas, in priority order. */
  rootIds: string[]
  nodes: NodeSummary[]
  edges: Edge[]
  sessions: SessionChoice[]
  selection: {
    mode: 'auto' | 'pinned'
    sessionId: string | null
    reason: string
    /**
     * `visible` means roots follow the chat tabs on screen (the active tab of each pane).
     * `open` means Orca's pane layout could not be read, so every open session is shown.
     */
    scope?: 'visible' | 'open'
  }
  /** Working or blocked subagents (the root session excluded). */
  activeCount: number
  /** Every subagent in the tree, root excluded. */
  totalCount: number
  truncated: boolean
  notice: string | null
  error: string | null
}

export type NodeDetail = {
  node: NodeSummary
  path: { id: string; label: string }[]
  activity: ActivityItem[]
  startedAt: number | null
  endedAt: number | null
  turnCount: number
  transcriptPath: string | null
  error: string | null
}

export type SnapshotInput = {
  /** A pinned session from the panel's picker; absent or null follows the open session. */
  session?: { provider: Provider; id: string } | null
  force?: boolean
}

export const EMPTY_TOKENS: TokenUsage = { input: 0, output: 0, total: 0 }

declare module 'orca' {
  interface PluginRequests {
    /** The graph the canvas draws; safe to call on a short interval. */
    'canvas.snapshot': { input: SnapshotInput; output: Snapshot }
    /** The long-form detail behind one node; rootId comes from the snapshot it was clicked in. */
    'canvas.detail': {
      input: { provider: Provider; sessionId: string; rootId?: string | null }
      output: NodeDetail
    }
  }
  interface PluginPanelEvents {
    /** Something changed in Orca; fetch a snapshot now instead of waiting. */
    'canvas.invalidate': {
      at: number
      workspaceChanged?: boolean
      /** The set of chats visible in the panes changed (tab switch, split, close). */
      layoutChanged?: boolean
      /** A transcript the canvas draws gained new activity (a subagent started or wrote). */
      dataChanged?: boolean
    }
  }
}
