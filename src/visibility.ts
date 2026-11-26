import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname, resolve } from 'node:path'

/**
 * Which chats are on screen.
 *
 * Orca keeps each window's tab layout in the active profile's `profile-state.db`
 * (`workspaceSession` domain): one entry per tab group, and each group names its active tab.
 * A workspace split into panes therefore has one active chat tab per pane, which is exactly
 * what the person sees. Orca's chat ids are not the harness ids, so each visible tab is then
 * resolved through Orca's `agent-session-domain.db` records to the transcript the canvas can
 * draw. The plugin host API does not expose any of this, so we read the same local files Orca
 * writes. Everything here is read-only and fails soft: a missing store or an unreadable
 * schema means "unknown", never an error in the canvas.
 */

export type PlatformName =
  | 'aix'
  | 'android'
  | 'darwin'
  | 'freebsd'
  | 'haiku'
  | 'linux'
  | 'openbsd'
  | 'sunos'
  | 'win32'
  | 'cygwin'
  | 'netbsd'

export type Env = Record<string, string | undefined>

export type TabGroup = {
  activeTabId?: string | null
}

export type VisibleChat = {
  /** Orca's own chat id, as the tab state names it. */
  orcaSessionId: string
  /** The harness behind the chat, e.g. `claude` or `dsh`. */
  provider: string
  /** The harness's transcript/session id, which is what the canvas draws. */
  sessionId: string
  /** Orca's name for the chat, which matches the tab the person sees. */
  name: string | null
}

export type VisibleSessions = {
  /** One entry per visible pane whose active tab maps to a drawable harness session. */
  chats: VisibleChat[]
  /** The harness session ids, ready for the session stores. */
  sessionIds: string[]
  /** How many agent chat tabs are on screen, drawable or not. */
  chatTabs: number
  /** On-screen chats whose record has no transcript id yet (missing or still starting). */
  pending: number
  /** How many tab groups (split panes) the worktree has. */
  groups: number
  /** Orca's key for the worktree, e.g. `<repoId>::<path>` or `folder:<id>`. */
  worktreeKey: string
}

type SqliteStatement = {
  all(...params: unknown[]): unknown[]
  get(...params: unknown[]): unknown
}

type SqliteDatabase = {
  prepare(sql: string): SqliteStatement
  close(): void
}

type SqliteModule = {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabase
}

const SESSION_TAB_PREFIX = 'structured-agent-session-'

/** `structured-agent-session-<id>` is how Orca names a chat tab; other tabs are not sessions. */
export function sessionIdFromTabId(tabId: string | null | undefined): string | null {
  if (typeof tabId !== 'string' || !tabId.startsWith(SESSION_TAB_PREFIX)) return null
  const id = tabId.slice(SESSION_TAB_PREFIX.length)
  return id.length > 0 ? id : null
}

/** The chat tab each visible tab group shows, in layout order, without duplicates. */
export function visibleSessionIdsFromGroups(groups: TabGroup[]): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const group of groups) {
    const id = sessionIdFromTabId(group?.activeTabId ?? null)
    if (!id || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

export function parseTabGroups(payload: string | null): TabGroup[] | null {
  if (!payload) return null
  let value: unknown
  try {
    value = JSON.parse(payload)
  } catch {
    return null
  }
  if (!Array.isArray(value)) return null
  const groups: TabGroup[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue
    const activeTabId = (entry as { activeTabId?: unknown }).activeTabId
    groups.push({ activeTabId: typeof activeTabId === 'string' ? activeTabId : null })
  }
  return groups
}

function normalizePath(path: string): string {
  let resolved = resolve(path)
  // Orca stores the worktree path as opened; the workspace list may hand us a symlink target
  // (macOS /tmp -> /private/tmp). Canonicalize both sides before comparing.
  try {
    resolved = realpathSync(resolved)
  } catch {
    // The path may be gone; compare what we have.
  }
  const trimmed = resolved.length > 1 ? resolved.replace(/[\\/]+$/, '') : resolved
  // The default macOS and Windows filesystems compare paths case-insensitively.
  return process.platform === 'linux' ? trimmed : trimmed.toLowerCase()
}

/**
 * Finds the tab-layout entry that belongs to a workspace. Worktree keys carry the worktree's
 * absolute path after `::`; folder workspaces use `folder:<id>` and are resolved through
 * `folderPathById`.
 */
export function matchWorktreeKey(args: {
  keys: string[]
  workspacePath: string
  workspaceId?: string | null
  workspaceKind?: 'worktree' | 'folder' | null
  folderPathById?: Map<string, string>
}): string | null {
  const wanted = normalizePath(args.workspacePath)
  // The host's workspace id is often exactly the layout key (worktree keys included), which is
  // stronger evidence than a path another workspace could share.
  if (args.workspaceId && args.keys.includes(args.workspaceId)) return args.workspaceId
  const folderKey = (): string | null => {
    for (const key of args.keys) {
      if (!key.startsWith('folder:')) continue
      const folderPath = args.folderPathById?.get(key.slice('folder:'.length))
      if (folderPath && normalizePath(folderPath) === wanted) return key
    }
    return null
  }
  const worktreeKey = (): string | null => {
    for (const key of args.keys) {
      const separator = key.indexOf('::')
      if (separator <= 0) continue
      if (normalizePath(key.slice(separator + 2)) === wanted) return key
    }
    return null
  }
  const worktree = worktreeKey()
  const folder = folderKey()
  if (worktree && folder) {
    // Both layouts point at this path: the focused workspace's id shape (or, failing that,
    // its kind) says which one it is.
    if (args.workspaceId?.startsWith('folder:')) return folder
    if (args.workspaceId?.includes('::')) return worktree
    return args.workspaceKind === 'folder' ? folder : worktree
  }
  return worktree ?? folder
}

/** Orca's user-data folder, honoring the same override Orca itself uses. */
export function orcaUserDataDir(args: {
  home?: string
  platform?: PlatformName | string
  env?: Env
} = {}): string {
  const home = args.home ?? homedir()
  const platform = args.platform ?? process.platform
  const env = args.env ?? process.env
  if (env.ORCA_USER_DATA_PATH) return env.ORCA_USER_DATA_PATH
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'orca')
  }
  if (platform === 'win32') {
    return join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'orca')
  }
  return join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'orca')
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** The profile-state database Orca is writing, or null when this machine has none. */
export function findProfileStateDb(args: {
  home?: string
  platform?: PlatformName | string
  env?: Env
} = {}): string | null {
  const root = orcaUserDataDir(args)
  const index = readJson(join(root, 'orca-profile-index.json')) as
    | { activeProfileId?: unknown }
    | null
  const active =
    index && typeof index.activeProfileId === 'string' ? index.activeProfileId : null
  if (active) {
    // The active profile's own state, or nothing: another profile's layout is not our window.
    const preferred = join(root, 'profiles', active, 'profile-state.db')
    return existsSync(preferred) ? preferred : null
  }
  // Only without a readable index: one unambiguous profile is still safe to use.
  const profiles = join(root, 'profiles')
  const candidates: string[] = []
  try {
    for (const entry of readdirSync(profiles, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const candidate = join(profiles, entry.name, 'profile-state.db')
      try {
        statSync(candidate)
        candidates.push(candidate)
      } catch {
        // A profile without state yet.
      }
    }
  } catch {
    return null
  }
  return candidates.length === 1 ? candidates[0]! : null
}

/**
 * The two Orca folders worth watching: the active profile's own folder (tab layout and the
 * chat records live directly in it) and the user-data root (the profile index and the chat
 * record database). A missing profile is fine; the root still reports when one appears.
 */
export function orcaWatchPaths(args: {
  home?: string
  platform?: PlatformName | string
  env?: Env
} = {}): { userDataDir: string; profileDir: string | null } {
  const userDataDir = orcaUserDataDir(args)
  const db = findProfileStateDb(args)
  return { userDataDir, profileDir: db ? dirname(db) : null }
}

function loadSqlite(): SqliteModule | null {
  const getBuiltin = (
    process as unknown as { getBuiltinModule?: (id: string) => unknown }
  ).getBuiltinModule
  if (typeof getBuiltin !== 'function') return null
  try {
    const mod = getBuiltin.call(process, 'node:sqlite') as Partial<SqliteModule> | null
    return mod && typeof mod.DatabaseSync === 'function' ? (mod as SqliteModule) : null
  } catch {
    return null
  }
}

function supportedProvider(value: string): boolean {
  return value === 'claude' || value === 'dsh'
}

/**
 * Maps Orca's chat ids to the harness session ids the canvas can draw. Orca keeps one record
 * per chat in `agent-session-domain.db`; the last provider handle is the transcript in use
 * (a rewind or resume appends a new handle without changing the chat id).
 */
export type ChatRecordLookup = {
  records: Map<string, VisibleChat>
  /** Chat ids Orca has no record for yet, e.g. one just created. */
  missing: string[]
  /** Chats whose record exists but has no transcript id yet (not started / mid-update). */
  pending: string[]
  /** Chats on a harness this canvas cannot draw (codex, antigravity…). */
  unsupported: number
}

function readChatRecords(
  sessionDbPath: string,
  chatIds: string[]
): ChatRecordLookup | null {
  const sqlite = loadSqlite()
  if (!sqlite) return null
  let db: SqliteDatabase | null = null
  try {
    db = new sqlite.DatabaseSync(sessionDbPath, { readOnly: true })
    const statement = db.prepare(
      "select json_extract(record_json, '$.provider') as provider, " +
        "json_extract(record_json, '$.providerHandleChain') as chain, " +
        "json_extract(record_json, '$.conversationName') as conversation_name " +
        'from agent_session_records where session_id = ?'
    )
    const records = new Map<string, VisibleChat>()
    const missing: string[] = []
    const pending: string[] = []
    let unsupported = 0
    for (const orcaSessionId of chatIds) {
      const row = statement.get(orcaSessionId) as
        | { provider?: unknown; chain?: unknown; conversation_name?: unknown }
        | undefined
      if (!row) {
        missing.push(orcaSessionId)
        continue
      }
      const handle = pickProviderHandle(parseHandleChain(textOf(row.chain)))
      if (!handle) {
        pending.push(orcaSessionId)
        continue
      }
      const provider = textOf(row.provider) ?? handle.provider ?? null
      if (!provider || !supportedProvider(provider)) {
        unsupported += 1
        continue
      }
      records.set(orcaSessionId, {
        orcaSessionId,
        provider,
        sessionId: handle.sessionId,
        name: textOf(row.conversation_name)
      })
    }
    return { records, missing, pending, unsupported }
  } catch {
    return null
  } finally {
    try {
      db?.close()
    } catch {
      // Already closed.
    }
  }
}

export type HandleEntry = {
  linkId?: unknown
  handle?: {
    transport?: unknown
    sessionId?: unknown
    nativeId?: unknown
    threadId?: unknown
    provider?: unknown
    agent?: unknown
  }
}

function parseHandleChain(payload: string | null): HandleEntry[] {
  if (!payload) return []
  try {
    const value = JSON.parse(payload) as unknown
    return Array.isArray(value)
      ? value.filter((entry): entry is HandleEntry => Boolean(entry) && typeof entry === 'object')
      : []
  } catch {
    return []
  }
}

/**
 * The handle the chat is running now. The chain is append-ordered, and Orca's own
 * `adopted_native_id` is the newest handle; a released lease can still name an older one, so
 * the lease's "proven" link is deliberately not used here. Non-Claude providers (dsh, codex…)
 * carry the id as `nativeId`; Claude carries `sessionId`.
 */
export function pickProviderHandle(
  chain: HandleEntry[]
): { sessionId: string; provider: string | null } | null {
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const handle = chain[index]?.handle
    const sessionId =
      textOf(handle?.sessionId) ?? textOf(handle?.nativeId) ?? textOf(handle?.threadId)
    if (!sessionId) continue
    return {
      sessionId,
      provider: textOf(handle?.provider) ?? textOf(handle?.agent)
    }
  }
  return null
}

function textOf(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (value instanceof Uint8Array) {
    try {
      return new TextDecoder().decode(value)
    } catch {
      return null
    }
  }
  return null
}

function folderPaths(db: SqliteDatabase): Map<string, string> {
  const map = new Map<string, string>()
  try {
    const row = db
      .prepare("select payload from profile_state_documents where domain = 'folderWorkspaces'")
      .get()
    const payload = textOf((row as { payload?: unknown } | undefined)?.payload)
    if (!payload) return map
    const parsed = JSON.parse(payload) as unknown
    if (!Array.isArray(parsed)) return map
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue
      const { id, folderPath, isArchived } = entry as {
        id?: unknown
        folderPath?: unknown
        isArchived?: unknown
      }
      if (isArchived === true) continue
      if (typeof id === 'string' && typeof folderPath === 'string') {
        map.set(id, folderPath)
      }
    }
  } catch {
    // Folder workspaces are optional; git worktrees match by path alone.
  }
  return map
}

/**
 * Reads the active chat tab of each tab group for one workspace and maps each to its harness
 * session id. Returns null when Orca's layout cannot be read, so the caller can fall back
 * instead of claiming nothing is open.
 */
export function readVisibleSessions(args: {
  workspacePath: string
  workspaceId?: string | null
  workspaceKind?: 'worktree' | 'folder' | null
  /** Test seam; the resolved profile database otherwise. */
  dbPath?: string | null
  /** Test seam; the resolved agent-session database otherwise. */
  sessionDbPath?: string | null
  home?: string
  platform?: PlatformName | string
  env?: Env
}): VisibleSessions | null {
  if (!args.workspacePath) return null
  const dbPath = args.dbPath ?? findProfileStateDb(args)
  if (!dbPath) return null
  const sqlite = loadSqlite()
  if (!sqlite) return null
  let db: SqliteDatabase | null = null
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
    const rows = db
      .prepare(
        "select part_key, payload from profile_state_document_parts " +
          "where domain = 'workspaceSession' and part_key like '[\"tabGroups\"%'"
      )
      .all()
    const groupsByKey = new Map<string, string>()
    for (const row of rows) {
      const record = row as { part_key?: unknown; payload?: unknown }
      const partKey = textOf(record.part_key)
      const payload = textOf(record.payload)
      if (!partKey || !payload) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(partKey)
      } catch {
        continue
      }
      if (!Array.isArray(parsed) || parsed[0] !== 'tabGroups') continue
      if (typeof parsed[1] !== 'string') continue
      groupsByKey.set(parsed[1], payload)
    }
    if (groupsByKey.size === 0) return null
    const key = matchWorktreeKey({
      keys: [...groupsByKey.keys()],
      workspacePath: args.workspacePath,
      workspaceId: args.workspaceId,
      workspaceKind: args.workspaceKind,
      folderPathById: folderPaths(db)
    })
    if (!key) return null
    const groups = parseTabGroups(groupsByKey.get(key) ?? null)
    if (!groups || groups.length === 0) return null
    const chatIds = visibleSessionIdsFromGroups(groups)
    if (chatIds.length === 0) {
      // Every visible pane shows a terminal, editor or browser tab: no agent chat on screen.
      return {
        chats: [],
        sessionIds: [],
        chatTabs: 0,
        pending: 0,
        groups: groups.length,
        worktreeKey: key
      }
    }
    const sessionDbPath =
      args.sessionDbPath ?? join(orcaUserDataDir(args), 'agent-session-domain.db')
    const lookup = readChatRecords(sessionDbPath, chatIds)
    // Without the chat -> transcript mapping we cannot know which sessions are on screen;
    // report "unknown" so the caller can fall back instead of blanking the canvas.
    if (!lookup) return null
    const chats = chatIds
      .map((id) => lookup.records.get(id))
      .filter((chat): chat is VisibleChat => chat !== undefined)
    // A just-created chat may not have its record yet. That is unknown, not "unsupported":
    // fall back for a poll or two instead of telling the person nothing can be drawn.
    if (chats.length === 0 && lookup.missing.length > 0) return null
    return {
      chats,
      sessionIds: [...new Set(chats.map((chat) => chat.sessionId))],
      chatTabs: chatIds.length,
      pending: lookup.pending.length + lookup.missing.length,
      groups: groups.length,
      worktreeKey: key
    }
  } catch {
    return null
  } finally {
    try {
      db?.close()
    } catch {
      // Already closed.
    }
  }
}
