import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { ClaudeStore, type RootAgentHint } from './claude.ts'
import { DshStore } from './dsh.ts'
import type {
  Edge,
  NodeDetail,
  NodeSummary,
  Provider,
  SessionChoice,
  Snapshot,
  SnapshotInput
} from './protocol.ts'
import { asNumber, clamp, oneLine } from './util.ts'
import {
  orcaWatchPaths,
  readVisibleSessions,
  type VisibleSessions
} from './visibility.ts'
import { WatchManager, type WatchBatch, type WatchTarget } from './watch.ts'

/**
 * The worker half of Subagent Canvas.
 *
 * It answers the panel's snapshot/detail requests, using Orca only to learn which workspace and
 * agent session the person has open. Everything on the canvas is read from the harnesses' own
 * local session logs, so the plugin never asks an agent for anything.
 */

const FOCUS_TTL_MS = 1000
const WORKSPACES_TTL_MS = 5000
const AGENTS_TTL_MS = 1000
const SETTINGS_TTL_MS = 5000
const RECENT_EVENT_MS = 10 * 60_000
const INVALIDATE_MS = 200
const MAX_SESSIONS = 24
/** Every on-screen chat gets a root; past this, the canvas stops adding trees. */
const MAX_ROOTS = 8
/**
 * Tab switches and transcript writes emit no plugin event. Both are local files, so watchers
 * (FSEvents/inotify) turn their changes into notifications; the layout cache can then be
 * generous instead of a 300 ms poll.
 */
const VISIBLE_TTL_MS = 1000
const LAYOUT_WATCH_DEBOUNCE_MS = 150
const LAYOUT_WATCH_GAP_MS = 250
const DATA_WATCH_DEBOUNCE_MS = 300
const DATA_WATCH_GAP_MS = 500

/** Orca keeps the pane layout here; its WAL file changes on every tab or split change. */
function isLayoutFile(name: string): boolean {
  return name.startsWith('profile-state.db')
}

/** Chat records map an Orca tab id to the harness transcript; the index names the profile. */
function isSessionStateFile(name: string): boolean {
  return (
    name.startsWith('agent-session-domain.db') ||
    name === 'orca-profile-index.json' ||
    name === 'profiles'
  )
}

/**
 * Orca reports a WSL workspace as a local one, but its files and harness stores live inside the
 * distro. Reading this machine's home would silently show nothing, so say why instead.
 */
export function isWslWorkspacePath(workspacePath: string): boolean {
  const normalized = workspacePath
    .replace(/^\\\\\?\\UNC\\/i, '\\\\')
    .replace(/\//g, '\\')
    .toLowerCase()
  return normalized.startsWith('\\\\wsl.localhost\\') || normalized.startsWith('\\\\wsl$\\')
}

type FocusContext = {
  workspaceId?: string
  branch: string
  displayName: string
  terminals: { id: string; title?: string }[]
}

type WorkspaceRow = {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  project?: string | null
  projectId?: string | null
  path: string
  branch: string | null
  hostId: string | null
}

type AgentRow = {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done'
  stateStartedAt: number
  sessionId?: string | null
}

type Settings = {
  at: number
  dshHome: string
  claudeHome: string
  staleMs: number
}

type Chosen = { provider: Provider; id: string; reason: string }

function nowMs(): number {
  return Date.now()
}

function resolveHome(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const text = value.trim()
  if (!text) return fallback
  const expanded = text === '~'
    ? homedir()
    : text.startsWith('~/')
      ? join(homedir(), text.slice(2))
      : text
  return isAbsolute(expanded) ? resolve(expanded) : fallback
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

class Engine {
  private readonly orca: OrcaWorkerApi
  private settings: Settings | null = null
  private dsh: DshStore | null = null
  private claude: ClaudeStore | null = null
  private claudeHome = ''
  private focusCache: { at: number; value: FocusContext | null } | null = null
  private workspacesCache: { at: number; rows: WorkspaceRow[] } | null = null
  private agentsCache: { at: number; workspaceId: string | null; rows: AgentRow[] } | null = null
  /** Last status change per provider session, as freshness evidence for auto-selection. */
  private recentEvents = new Map<string, { at: number; workspaceId: string | null }>()
  private recentPrunedAt = 0
  private visibleCache: { at: number; key: string; value: VisibleSessions | null } | null = null
  /** The last readable layout per workspace, so one failed read does not flash every session. */
  private visibleLastGood = new Map<string, { at: number; value: VisibleSessions }>()
  private lastRoots = new Map<Provider, string>()
  /** Every node Orca's last snapshot showed -> the root of the tree it was drawn in. */
  private lastNodeRoot = new Map<string, string>()
  private chain: Promise<unknown> = Promise.resolve()
  private invalidateTimer: ReturnType<typeof setTimeout> | null = null
  private invalidateWorkspace = false
  private invalidateData = false
  /** Kernel file notifications for Orca's layout/record stores and the harness transcripts. */
  private layoutWatch: WatchManager | null = null
  private storeWatch: WatchManager | null = null
  private projectWatch: WatchManager | null = null
  private watchPlanKey: string | null = null
  private lastWorkspacePath: string | null = null
  private watchTargets: {
    layout: WatchTarget[]
    store: WatchTarget[]
    project: WatchTarget[]
  } | null = null
  /** The roots the canvas last drew; transcript writes in other chats are not worth a redraw. */
  private visibleIds = new Set<string>()
  private visibleIdsReady = false
  private layoutChecking = false
  private layoutCheckQueued = false
  private layoutSignature: string | null = null

  constructor(orca: OrcaWorkerApi) {
    this.orca = orca
  }

  async snapshot(input: SnapshotInput): Promise<Snapshot> {
    return this.serialize(() => this.buildSnapshot(input))
  }

  private ensureWatchers(): void {
    if (!this.layoutWatch) {
      this.layoutWatch = new WatchManager({
        debounceMs: LAYOUT_WATCH_DEBOUNCE_MS,
        minGapMs: LAYOUT_WATCH_GAP_MS,
        onBatch: () => this.onLayoutFilesChanged()
      })
    }
    if (!this.storeWatch) {
      this.storeWatch = new WatchManager({
        debounceMs: DATA_WATCH_DEBOUNCE_MS,
        minGapMs: DATA_WATCH_GAP_MS,
        onBatch: (batch) => this.onStoreFilesChanged(batch)
      })
    }
    if (!this.projectWatch) {
      this.projectWatch = new WatchManager({
        debounceMs: DATA_WATCH_DEBOUNCE_MS,
        minGapMs: DATA_WATCH_GAP_MS,
        onBatch: (batch) => this.onProjectFilesChanged(batch)
      })
    }
  }

  /**
   * Points the watchers at this workspace. Orca publishes no event for a tab switch or a
   * transcript write, so the layout database, the chat-record database and the workspace's
   * transcript folders are the notification sources. The plan only changes with the workspace
   * or the configured harness folders.
   */
  private refreshWatchPlan(workspacePath: string): void {
    const key = `${this.claudeHome}|${this.settings?.dshHome ?? ''}|${workspacePath}`
    this.lastWorkspacePath = workspacePath
    this.ensureWatchers()
    const changed = this.watchPlanKey !== key
    if (changed) {
      this.watchPlanKey = key
      this.watchTargets = this.buildWatchTargets(workspacePath)
    }
    // Re-applying an unchanged plan is cheap and retries any folder whose watcher failed
    // because it did not exist yet (a workspace's first session, a switched profile).
    if (this.watchTargets) {
      this.layoutWatch?.update(this.watchTargets.layout)
      this.storeWatch?.update(this.watchTargets.store)
      this.projectWatch?.update(this.watchTargets.project)
    }
  }

  private buildWatchTargets(workspacePath: string): {
    layout: WatchTarget[]
    store: WatchTarget[]
    project: WatchTarget[]
  } {
    const orca = orcaWatchPaths()
    const layout: WatchTarget[] = [
      // The profile index (active profile) and the chat-record database live here.
      { path: orca.userDataDir, accept: isSessionStateFile }
    ]
    // On macOS a directory watcher does not see writes through an already-open file
    // descriptor, and Orca keeps its databases open for the app's lifetime. Watch the files
    // (their WALs included) directly; the folder watcher above catches creation and renames.
    layout.push({ path: join(orca.userDataDir, 'orca-profile-index.json'), file: true })
    layout.push({ path: join(orca.userDataDir, 'agent-session-domain.db'), file: true })
    layout.push({ path: join(orca.userDataDir, 'agent-session-domain.db-wal'), file: true })
    if (orca.profileDir) {
      // `profile-state.db-wal` changes on every tab switch and split.
      layout.push({ path: orca.profileDir, accept: isLayoutFile })
      layout.push({ path: join(orca.profileDir, 'profile-state.db'), file: true })
      layout.push({ path: join(orca.profileDir, 'profile-state.db-wal'), file: true })
    }

    const store: WatchTarget[] = []
    const project: WatchTarget[] = []
    if (this.claude) {
      // The store root reports a project folder appearing for the first time.
      store.push({ path: this.claude.projectsDir })
      for (const dir of this.claude.watchDirs(workspacePath)) {
        project.push({ path: dir, recursive: true })
        // Without recursive support the root transcript files still notify; the slow poll
        // covers the nested subagent folders.
        project.push({ path: dir })
      }
    }
    if (this.dsh) {
      store.push({ path: this.dsh.sessionsDir })
      for (const dir of this.dsh.watchDirs(workspacePath)) {
        project.push({ path: dir, recursive: true })
        project.push({ path: dir })
      }
    }
    return { layout, store, project }
  }

  /** A layout or chat-record database file changed: re-read what is on screen. */
  private onLayoutFilesChanged(): void {
    this.visibleCache = null
    this.focusCache = null
    this.workspacesCache = null
    // The active profile, its WAL files and the workspace's project folders can appear or move;
    // rebuild the plan so the file watchers follow them without waiting for the slow poll.
    this.watchPlanKey = null
    if (this.lastWorkspacePath) this.refreshWatchPlan(this.lastWorkspacePath)
    void this.checkLayout()
  }

  /** A store root changed: a project folder or session folder appeared or went away. */
  private onStoreFilesChanged(batch: WatchBatch): void {
    if (batch.created) {
      try {
        this.claude?.refreshIndex(true)
      } catch {
        // A malformed store is reported by the snapshot instead.
      }
      try {
        this.dsh?.refreshIndex(true)
      } catch {
        // A malformed store is reported by the snapshot instead.
      }
      // A new project/session folder may need watching too.
      this.watchPlanKey = null
    }
    this.scheduleInvalidate(false, true)
  }

  /**
   * A workspace transcript folder changed. Only the roots on the canvas matter: another chat
   * in the same workspace writing does not change what the person is looking at, unless it is
   * a new root that just appeared (which can be about to become the visible tab).
   */
  private onProjectFilesChanged(batch: WatchBatch): void {
    if (!this.visibleIdsReady || batch.names.length === 0) {
      this.scheduleInvalidate(false, true)
      return
    }
    let relevant = false
    for (const name of batch.names) {
      const slash = Math.max(name.indexOf('/'), name.indexOf('\\'))
      const top = slash >= 0 ? name.slice(0, slash) : name
      if (top.endsWith('.jsonl')) {
        const rootId = top.slice(0, -'.jsonl'.length)
        if (this.visibleIds.has(rootId)) {
          relevant = true
          break
        }
        // A root transcript created just now can become the visible chat.
        if (batch.created && slash < 0) {
          relevant = true
          break
        }
        continue
      }
      // A directory change (subagents, workflows, a dsh session folder) names its root.
      if (this.visibleIds.has(top)) {
        relevant = true
        break
      }
    }
    if (relevant) this.scheduleInvalidate(false, true)
  }

  private rememberCanvasRoots(ids: Iterable<string>, ready: boolean): void {
    this.visibleIds = new Set(ids)
    this.visibleIdsReady = ready
  }

  /**
   * The tab layout changed. Only the visible set matters: a hidden tab's title changing is not
   * a reason to redraw the canvas.
   */
  private async checkLayout(): Promise<void> {
    if (this.layoutChecking) {
      this.layoutCheckQueued = true
      return
    }
    this.layoutChecking = true
    try {
      const focus = await this.readFocus()
      if (!focus?.workspaceId) {
        this.layoutSignature = null
        return
      }
      const workspaces = await this.readWorkspaces()
      const row = workspaces.find((candidate) => candidate.id === focus.workspaceId)
      const path = row?.path ? realpathOrSelf(row.path) : ''
      if (!path) return
      const visible = this.readVisible(path, focus.workspaceId, row?.kind ?? null)
      const signature = visible
        ? `${focus.workspaceId}|${visible.chatTabs}|${visible.pending}|${visible.sessionIds.join(',')}`
        : `${focus.workspaceId}|unknown`
      if (signature !== this.layoutSignature) {
        try {
          this.orca.panels.post('canvas.invalidate', { at: nowMs(), layoutChanged: true })
        } catch {
          // No panel open is normal.
        }
      }
      this.layoutSignature = signature
    } catch {
      // A host call failed; the next file notification or the slow poll tries again.
    } finally {
      this.layoutChecking = false
      if (this.layoutCheckQueued) {
        this.layoutCheckQueued = false
        void this.checkLayout()
      }
    }
  }

  async detail(input: {
    provider: Provider
    sessionId: string
    rootId?: string | null
  }): Promise<NodeDetail> {
    return this.serialize(async () => {
      await this.loadSettings()
      const rootId =
        input.rootId ??
        this.lastNodeRoot.get(input.sessionId) ??
        this.lastRoots.get(input.provider) ??
        null
      if (!rootId) {
        throw new Error('Open the session again so the canvas can locate it.')
      }
      const hint = await this.rootAgentHint(rootId)
      const detail =
        input.provider === 'dsh'
          ? this.dsh?.detail(rootId, input.sessionId, hint) ?? null
          : this.claude?.detail(rootId, input.sessionId, hint) ?? null
      if (!detail) {
        throw new Error('That subagent is no longer part of this session.')
      }
      return detail
    })
  }

  noteAgentStatus(payload: {
    workspaceId: string | null
    workspaceListId?: string
    sessionId?: string
    state: string
  }): void {
    if (payload.sessionId) {
      const now = nowMs()
      // `workspaceId` is Orca's raw worktree id; the focused workspace reports its list id
      // (`identity:…`), which arrives separately. Compare against the list id.
      this.recentEvents.set(payload.sessionId, {
        at: now,
        workspaceId: payload.workspaceListId ?? payload.workspaceId
      })
      // Bound the map: only events inside the freshness window can influence selection.
      if (this.recentEvents.size > 64 || now - this.recentPrunedAt > 60_000) {
        this.recentPrunedAt = now
        for (const [id, event] of this.recentEvents) {
          if (now - event.at > RECENT_EVENT_MS) this.recentEvents.delete(id)
        }
      }
    }
    this.agentsCache = null
    this.scheduleInvalidate()
  }

  noteWorkspaceChanged(): void {
    this.focusCache = null
    this.workspacesCache = null
    this.agentsCache = null
    this.visibleCache = null
    this.watchPlanKey = null
    this.scheduleInvalidate(true)
  }

  noteSettingsChanged(): void {
    this.settings = null
    this.watchPlanKey = null
    // The configured harness folders may have changed; a new plan opens new watchers.
    this.storeWatch?.close()
    this.storeWatch = null
    this.projectWatch?.close()
    this.projectWatch = null
    this.scheduleInvalidate()
  }

  shutdown(): void {
    if (this.invalidateTimer !== null) {
      clearTimeout(this.invalidateTimer)
      this.invalidateTimer = null
    }
    this.layoutWatch?.close()
    this.layoutWatch = null
    this.storeWatch?.close()
    this.storeWatch = null
    this.projectWatch?.close()
    this.projectWatch = null
  }

  private scheduleInvalidate(workspaceChanged = false, dataChanged = false): void {
    if (workspaceChanged) this.invalidateWorkspace = true
    if (dataChanged) this.invalidateData = true
    if (this.invalidateTimer !== null) return
    this.invalidateTimer = setTimeout(() => {
      this.invalidateTimer = null
      const changed = this.invalidateWorkspace
      const data = this.invalidateData
      this.invalidateWorkspace = false
      this.invalidateData = false
      try {
        this.orca.panels.post('canvas.invalidate', {
          at: nowMs(),
          workspaceChanged: changed,
          dataChanged: data
        })
      } catch {
        // No panel open is normal; the next request still gets a fresh snapshot.
      }
    }, INVALIDATE_MS)
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private async loadSettings(force = false): Promise<Settings> {
    if (!force && this.settings && nowMs() - this.settings.at < SETTINGS_TTL_MS) {
      return this.settings
    }
    let raw: Record<string, unknown> = {}
    try {
      raw = (await this.orca.settings.get()) as Record<string, unknown>
    } catch {
      raw = {}
    }
    const home = homedir()
    const dshHome = resolveHome(raw.dshHome, join(home, '.dsh'))
    const claudeHome = resolveHome(raw.claudeHome, join(home, '.claude'))
    const staleMs = clamp(asNumber(raw.staleAfterSeconds) ?? 180, 15, 3600) * 1000
    if (!this.dsh || this.dsh.home !== dshHome) {
      this.dsh = new DshStore({ home: dshHome, now: nowMs, staleMs })
    }
    if (!this.claude || this.claudeHome !== claudeHome) {
      this.claude = new ClaudeStore({ home: claudeHome, now: nowMs, staleMs })
      this.claudeHome = claudeHome
    }
    this.settings = { at: nowMs(), dshHome, claudeHome, staleMs }
    return this.settings
  }

  private async readFocus(force = false): Promise<FocusContext | null> {
    if (!force && this.focusCache && nowMs() - this.focusCache.at < FOCUS_TTL_MS) {
      return this.focusCache.value
    }
    let value: FocusContext | null = null
    try {
      value = (await this.orca.host.call('workspace.readContext')) as FocusContext | null
    } catch {
      value = null
    }
    this.focusCache = { at: nowMs(), value }
    return value
  }

  private async readWorkspaces(force = false): Promise<WorkspaceRow[]> {
    if (!force && this.workspacesCache && nowMs() - this.workspacesCache.at < WORKSPACES_TTL_MS) {
      return this.workspacesCache.rows
    }
    let rows: WorkspaceRow[] = []
    try {
      const answer = (await this.orca.host.call('workspace.list')) as { workspaces: WorkspaceRow[] }
      rows = Array.isArray(answer.workspaces) ? answer.workspaces : []
    } catch {
      rows = []
    }
    this.workspacesCache = { at: nowMs(), rows }
    return rows
  }

  private async readAgents(workspaceId: string | null, force = false): Promise<AgentRow[]> {
    if (
      !force &&
      this.agentsCache &&
      this.agentsCache.workspaceId === workspaceId &&
      nowMs() - this.agentsCache.at < AGENTS_TTL_MS
    ) {
      return this.agentsCache.rows
    }
    let rows: AgentRow[] = []
    try {
      // `workspaceId` needs host API 1.10; without it the focused workspace's agents are exactly
      // what we want anyway.
      const params =
        workspaceId && this.orca.api.minor >= 10 ? { workspaceId } : undefined
      const answer = (await this.orca.host.call('agents.list', params)) as { agents: AgentRow[] }
      rows = Array.isArray(answer.agents) ? answer.agents : []
    } catch {
      rows = []
    }
    this.agentsCache = { at: nowMs(), workspaceId, rows }
    return rows
  }

  /**
   * The chat tab visible in each pane of this workspace. Orca's plugin API reports every open
   * agent but not the pane layout, so this reads Orca's own tab state; null means the layout
   * could not be read and the caller should fall back to every open session.
   */
  private readVisible(
    workspacePath: string,
    workspaceId: string | null,
    workspaceKind: 'worktree' | 'folder' | null
  ): VisibleSessions | null {
    const at = nowMs()
    const cacheKey = `${workspaceId ?? ''}|${workspaceKind ?? ''}|${workspacePath}`
    if (
      this.visibleCache &&
      this.visibleCache.key === cacheKey &&
      at - this.visibleCache.at < VISIBLE_TTL_MS
    ) {
      return this.visibleCache.value
    }
    let value: VisibleSessions | null = null
    try {
      value = readVisibleSessions({
        workspacePath,
        workspaceId,
        workspaceKind
      })
    } catch {
      value = null
    }
    const now = nowMs()
    if (value) {
      this.visibleLastGood.set(cacheKey, { at: now, value })
      if (this.visibleLastGood.size > 32) {
        for (const [key, entry] of this.visibleLastGood) {
          if (now - entry.at > 60_000) this.visibleLastGood.delete(key)
        }
      }
    } else {
      // A transient lock or a chat whose record is a moment behind should not redraw the
      // canvas with every open session; keep the last readable layout briefly.
      const last = this.visibleLastGood.get(cacheKey)
      if (last && now - last.at < 5000) value = last.value
    }
    this.visibleCache = { at: now, key: cacheKey, value }
    return value
  }

  private async rootAgentHint(rootId: string): Promise<RootAgentHint | null> {
    const focus = await this.readFocus()
    const agents = await this.readAgents(focus?.workspaceId ?? null)
    const row = agents.find((agent) => agent.sessionId === rootId)
    if (!row) return null
    return {
      title: row.title,
      state: row.state,
      stateStartedAt: row.stateStartedAt
    }
  }

  private async buildSnapshot(input: SnapshotInput): Promise<Snapshot> {
    const started = nowMs()
    await this.loadSettings()
    const focus = await this.readFocus(input.force === true)
    const workspaces = await this.readWorkspaces(input.force === true)
    const workspaceId = focus?.workspaceId ?? null
    const row = workspaceId ? workspaces.find((candidate) => candidate.id === workspaceId) : null
    const workspace = focus
      ? {
          id: workspaceId ?? row?.id ?? '',
          name: row?.name ?? focus.displayName ?? 'Workspace',
          path: row?.path ? realpathOrSelf(row.path) : '',
          branch: row?.branch ?? focus.branch ?? null,
          hostId: row?.hostId ?? null
        }
      : null
    const base: Snapshot = {
      version: 1,
      at: started,
      workspace,
      provider: null,
      rootId: null,
      rootIds: [],
      nodes: [],
      edges: [],
      sessions: [],
      selection: { mode: 'auto', sessionId: null, reason: 'none' },
      activeCount: 0,
      totalCount: 0,
      truncated: false,
      notice: null,
      error: null
    }
    if (!workspace) {
      this.rememberCanvasRoots([], false)
      return { ...base, notice: 'Open a workspace to see its subagents.' }
    }
    if (workspace.hostId !== null && workspace.hostId !== 'local') {
      this.rememberCanvasRoots([], false)
      return {
        ...base,
        notice: `This workspace runs on ${workspace.hostId}. Subagent Canvas reads transcripts stored on this machine.`
      }
    }
    if (!workspace.path) {
      this.rememberCanvasRoots([], false)
      return {
        ...base,
        notice: 'Orca did not report a path for this workspace, so its sessions cannot be found.'
      }
    }
    if (isWslWorkspacePath(workspace.path)) {
      this.rememberCanvasRoots([], false)
      return {
        ...base,
        notice:
          'This workspace runs in WSL. Subagent Canvas reads the session stores of this machine, not the distro’s.'
      }
    }
    const agents = await this.readAgents(workspaceId, input.force === true)
    const visible = this.readVisible(workspace.path, workspace.id, row?.kind ?? null)
    // Until the roots are built, the visible chats are the best filter for transcript events.
    this.rememberCanvasRoots(visible?.sessionIds ?? [], visible !== null)
    // The tab's own name is what the person sees next to the pane; prefer it for that root.
    const visibleNames = new Map<string, string>()
    for (const chat of visible?.chats ?? []) {
      const name = oneLine(chat.name, 100)
      if (name) visibleNames.set(chat.sessionId, name)
    }
    const pinned = input.session ?? null
    const choices = this.sessionChoices(workspace.path)
    // Point the file watchers at this workspace, so tab switches and transcript writes arrive
    // as notifications instead of the panel polling for them.
    this.refreshWatchPlan(workspace.path)
    const picked = this.pickSessions({ pinned, workspaceId, choices, agents, visible })
    const scope = picked.scope
    if (picked.roots.length === 0) {
      const storeMissing = !(this.dsh?.available || this.claude?.available)
      const notice = storeMissing
        ? 'No ~/.dsh or ~/.claude session store was found on this machine.'
        : scope === 'visible'
          ? visible && visible.chatTabs > 0 && visible.chats.length === 0
            ? visible.pending > 0
              ? 'The chat on screen has no readable transcript yet. It may still be starting.'
              : 'The agent chat on screen is not a Claude Code or DeepSeek Harness session, so there is no subagent tree to draw.'
            : 'No agent chat is on screen in this workspace. Switch to a chat tab, or pick a session below.'
          : 'No DeepSeek Harness or Claude Code session found for this workspace yet.'
      return {
        ...base,
        sessions: this.withRoots(choices, [], visible),
        selection: {
          mode: 'auto',
          sessionId: null,
          reason: scope === 'visible' ? 'no chat on screen' : 'none',
          scope
        },
        notice
      }
    }
    const built: { pick: Chosen; graph: { root: NodeSummary | null; nodes: NodeSummary[]; edges: Edge[]; truncated: boolean } }[] = []
    for (const pick of picked.roots) {
      const graph =
        pick.provider === 'dsh'
          ? this.dsh?.graph(pick.id, this.hintFor(pick.id, agents)) ?? null
          : this.claude?.graph(pick.id, this.hintFor(pick.id, agents)) ?? null
      const tabName = visibleNames.get(pick.id)
      if (graph?.root && tabName) graph.root.label = tabName
      if (graph?.root) built.push({ pick, graph })
    }
    if (built.length === 0) {
      return {
        ...base,
        sessions: this.withRoots(choices, [], visible),
        selection: {
          mode: 'auto',
          sessionId: null,
          reason: scope === 'visible' ? 'no readable chat on screen' : 'none',
          scope
        },
        notice:
          scope === 'visible'
            ? 'The chat on screen has no readable transcript yet. Pick another session below.'
            : 'That session is no longer on disk. Pick another one below.'
      }
    }
    this.lastRoots.clear()
    this.lastNodeRoot.clear()
    for (const entry of built) {
      for (const node of entry.graph.nodes) {
        this.lastNodeRoot.set(node.id, entry.pick.id)
      }
      if (!this.lastRoots.has(entry.pick.provider)) {
        this.lastRoots.set(entry.pick.provider, entry.pick.id)
      }
    }
    // The canvas draws exactly these roots; only their transcripts are worth a redraw.
    this.rememberCanvasRoots(built.map((entry) => entry.pick.id), scope === 'visible')
    const primary = built[0]!
    const nodes = built.flatMap((entry) => entry.graph.nodes)
    const edges = built.flatMap((entry) => entry.graph.edges)
    const rootIds = built.map((entry) => entry.pick.id)
    const subagents = nodes.filter(
      (node) => node.kind === 'subagent' && node.hidden !== true
    )
    const active = subagents.filter(
      (node) => node.status === 'working' || node.status === 'blocked'
    )
    const sessions = this.withRoots(choices, built, visible)
    const dropped = picked.roots.length - built.length + picked.truncated
    const scopePlural = scope === 'visible' ? 'on-screen chats' : 'open sessions'
    const focusNotice =
      pinned !== null && !picked.pinned
        ? `That pinned session is not available; showing the ${scopePlural}.`
        : dropped > 0 && !picked.pinned
          ? `${built.length} of ${built.length + dropped} ${scopePlural} are on the canvas. Pin one to focus it.`
          : scope === 'open' && built.length > 1
            ? 'Orca’s visible chats could not be matched, so every open session is shown.'
            : null
    const pendingNotice =
      scope === 'visible' && visible && visible.pending > 0
        ? `${visible.pending} on-screen ${visible.pending === 1 ? 'chat has' : 'chats have'} no readable transcript yet.`
        : null
    const notice = [focusNotice, pendingNotice].filter(Boolean).join(' ') || null
    return {
      ...base,
      provider: primary.pick.provider,
      rootId: primary.pick.id,
      rootIds,
      nodes,
      edges,
      sessions,
      selection: {
        mode: picked.pinned ? 'pinned' : 'auto',
        sessionId: primary.pick.id,
        reason: picked.pinned
          ? 'pinned'
          : scope === 'visible'
            ? built.length > 1
              ? `${built.length} chats on screen`
              : 'the chat on screen'
            : built.length > 1
              ? `${built.length} open sessions`
              : primary.pick.reason,
        scope
      },
      activeCount: active.length,
      totalCount: subagents.length,
      truncated: built.some((entry) => entry.graph.truncated) || picked.truncated > 0,
      notice: notice ?? this.providerNotice(primary.pick.provider)
    }
  }

  private providerNotice(provider: Provider): string | null {
    if (provider === 'dsh' && this.dsh && !this.dsh.available) {
      return 'The DeepSeek Harness session store could not be read.'
    }
    if (provider === 'claude' && this.claude && !this.claude.available) {
      return 'The Claude Code session store could not be read.'
    }
    return null
  }

  /**
   * The sessions the canvas gives a root to. Normally that is the active chat tab of every pane
   * in the workspace — what the person actually sees — so a background tab never becomes a
   * root. Roots rank by what Orca reports (working or blocked first, then waiting, then done,
   * freshest state first). A pinned session narrows the canvas to one. When Orca's tab layout
   * cannot be read, the canvas falls back to every open agent the host reports.
   */
  private pickSessions(args: {
    pinned: { provider: Provider; id: string } | null
    workspaceId: string | null
    choices: SessionChoice[]
    agents: AgentRow[]
    visible: VisibleSessions | null
  }): {
    roots: Chosen[]
    truncated: number
    pinned: boolean
    scope: 'visible' | 'open'
  } {
    const { pinned, workspaceId, choices, agents, visible } = args
    const scope = visible ? 'visible' : 'open'
    if (pinned && this.canShow(pinned.provider, pinned.id)) {
      return {
        roots: [{ provider: pinned.provider, id: pinned.id, reason: 'pinned' }],
        truncated: 0,
        pinned: true,
        scope
      }
    }
    const visibleIds = visible ? new Set(visible.sessionIds) : null
    const choicesByKey = new Map(
      choices.map((choice) => [`${choice.provider}:${choice.id}`, choice])
    )
    const candidates: {
      choice: { provider: Provider; id: string }
      state: string
      tier: number
      fresh: number
    }[] = []
    const seen = new Set<string>()
    for (const agent of agents) {
      const id = agent.sessionId ?? null
      if (!id) continue
      if (visibleIds && !visibleIds.has(id)) continue
      const provider = this.providerForAgent(agent.agent, id)
      if (!provider) continue
      if (provider === 'claude' && this.claude?.isOneShot(id)) continue
      const key = `${provider}:${id}`
      if (seen.has(key)) continue
      seen.add(key)
      const choice = choicesByKey.get(key)
      candidates.push({
        choice: { provider, id },
        state: agent.state,
        tier: this.tierOf(agent.state),
        fresh: Math.max(
          agent.stateStartedAt,
          choice?.updatedAt ?? 0,
          this.eventAt(id, workspaceId)
        )
      })
    }
    // A chat tab can be on screen before Orca's agent list reports it, without a session id on
    // an older host, or past the recent-sessions cut. The tab layout still names it and its
    // transcript can be drawn directly, so add it even when there is no SessionChoice.
    if (visibleIds) {
      for (const id of visibleIds) {
        const provider = this.providerOf(id)
        if (!provider) continue
        if (provider === 'claude' && this.claude?.isOneShot(id)) continue
        const key = `${provider}:${id}`
        if (seen.has(key)) continue
        const choice = choicesByKey.get(key)
        const state = choice?.status ?? 'waiting'
        seen.add(key)
        candidates.push({
          choice: { provider, id },
          state,
          tier: this.tierOf(state),
          fresh: Math.max(choice?.updatedAt ?? 0, this.eventAt(id, workspaceId))
        })
      }
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => b.tier - a.tier || b.fresh - a.fresh)
      const roots = candidates
        .slice(0, MAX_ROOTS)
        .map((candidate) => ({
          provider: candidate.choice.provider,
          id: candidate.choice.id,
          reason: this.reasonFor(candidate.state)
        }))
      return {
        roots,
        truncated: Math.max(0, candidates.length - roots.length),
        pinned: false,
        scope
      }
    }
    // On-screen but none drawable: show an empty canvas rather than every other open tab.
    if (visibleIds) return { roots: [], truncated: 0, pinned: false, scope }
    // No agent rows (an older host or a terminal agent that has not reported yet): fall back to
    // one session ranked from the transcripts themselves.
    let best: { choice: SessionChoice; state: string; tier: number; fresh: number } | null = null
    for (const choice of choices) {
      const tier = this.tierOf(choice.status)
      const fresh = Math.max(choice.updatedAt ?? 0, this.eventAt(choice.id, workspaceId))
      if (!best || tier > best.tier || (tier === best.tier && fresh > best.fresh)) {
        best = { choice, state: choice.status, tier, fresh }
      }
    }
    if (!best) return { roots: [], truncated: 0, pinned: false, scope }
    return {
      roots: [
        {
          provider: best.choice.provider,
          id: best.choice.id,
          reason: this.reasonFor(best.state)
        }
      ],
      truncated: 0,
      pinned: false,
      scope
    }
  }

  /** A session we can draw, and never one of Orca's internal naming/dictation helper runs. */
  private canShow(provider: Provider, id: string): boolean {
    if (!this.hasSession(provider, id)) return false
    return !(provider === 'claude' && this.claude?.isOneShot(id) === true)
  }

  private tierOf(state: string): number {
    return state === 'blocked'
      ? 4
      : state === 'working'
        ? 3
        : state === 'waiting'
          ? 2
          : state === 'done'
            ? 1
            : 0
  }

  private eventAt(id: string, workspaceId: string | null): number {
    const event = this.recentEvents.get(id)
    return event &&
      nowMs() - event.at <= RECENT_EVENT_MS &&
      (event.workspaceId === null || event.workspaceId === workspaceId)
      ? event.at
      : 0
  }

  private reasonFor(state: string): string {
    return state === 'blocked'
      ? 'the agent needs you'
      : state === 'working'
        ? 'the agent is working'
        : 'the most recently active session'
  }

  private hasSession(provider: Provider, id: string): boolean {
    return provider === 'dsh' ? this.dsh?.has(id) === true : this.claude?.has(id) === true
  }

  private providerOf(id: string): Provider | null {
    if (this.dsh?.has(id)) return 'dsh'
    if (this.claude?.has(id)) return 'claude'
    return null
  }

  private providerForAgent(agent: string | null, id: string): Provider | null {
    if (agent === 'dsh' && this.dsh?.has(id)) return 'dsh'
    if (agent === 'claude' && this.claude?.has(id)) return 'claude'
    if (agent === 'dsh' || agent === 'claude') return null
    return this.providerOf(id)
  }

  private hintFor(id: string, agents: AgentRow[]): RootAgentHint | null {
    const row = agents.find((agent) => agent.sessionId === id)
    if (!row) return null
    return { title: row.title, state: row.state, stateStartedAt: row.stateStartedAt }
  }

  private sessionChoices(workspacePath: string): SessionChoice[] {
    const choices: SessionChoice[] = [
      ...(this.dsh?.choices(workspacePath, MAX_SESSIONS) ?? []),
      ...(this.claude?.choices(workspacePath, MAX_SESSIONS) ?? [])
    ]
    choices.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    const seen = new Set<string>()
    const deduped: SessionChoice[] = []
    for (const choice of choices) {
      const key = `${choice.provider}:${choice.id}`
      if (seen.has(key)) continue
      seen.add(key)
      deduped.push(choice)
      if (deduped.length >= MAX_SESSIONS) break
    }
    return deduped
  }

  private withRoots(
    choices: SessionChoice[],
    built: { pick: Chosen; graph: { root: NodeSummary | null } }[],
    visible: VisibleSessions | null
  ): SessionChoice[] {
    const roots = new Map<string, NodeSummary>()
    for (const entry of built) {
      if (entry.graph.root) {
        roots.set(`${entry.pick.provider}:${entry.pick.id}`, entry.graph.root)
      }
    }
    const visibleIds = visible ? new Set(visible.sessionIds) : null
    const flag = (choice: SessionChoice): SessionChoice =>
      visibleIds ? { ...choice, visible: visibleIds.has(choice.id) } : choice
    const next = choices.map((base) => {
      const choice = flag(base)
      const root = roots.get(`${choice.provider}:${choice.id}`)
      return root
        ? {
            ...choice,
            title: root.label,
            status: root.status,
            createdAt: root.createdAt,
            updatedAt: root.updatedAt,
            subagents: root.childCount,
            running: root.status === 'working' || root.status === 'blocked'
          }
        : choice
    })
    for (const [key, root] of roots) {
      if (next.some((choice) => `${choice.provider}:${choice.id}` === key)) continue
      next.unshift(flag({
        id: root.id,
        provider: root.provider,
        title: root.label,
        status: root.status,
        createdAt: root.createdAt,
        updatedAt: root.updatedAt,
        subagents: root.childCount,
        running: root.status === 'working' || root.status === 'blocked'
      }))
    }
    return next
  }
}

let activeEngine: Engine | null = null

export default function activate(orca: OrcaWorkerApi): void {
  const engine = new Engine(orca)
  activeEngine = engine
  orca.panels.handle('canvas.snapshot', (input) => engine.snapshot(input ?? {}))
  orca.panels.handle('canvas.detail', (input) => engine.detail(input))
  orca.events.on('agent.status.changed', (payload) => engine.noteAgentStatus(payload))
  orca.events.on('workspace.changed', () => engine.noteWorkspaceChanged())
  orca.settings.onDidChange(() => engine.noteSettingsChanged())
  orca.log('Subagent Canvas ready')
}

export function deactivate(): void {
  activeEngine?.shutdown()
  activeEngine = null
}
