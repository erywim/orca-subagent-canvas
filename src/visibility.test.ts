import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import {
  findProfileStateDb,
  matchWorktreeKey,
  orcaWatchPaths,
  parseTabGroups,
  pickProviderHandle,
  readVisibleSessions,
  sessionIdFromTabId,
  visibleSessionIdsFromGroups
} from './visibility.ts'

/** Orca's tab layout names the chat visible in each pane; background tabs stay out. */

type SqliteStatement = { run(...params: unknown[]): unknown }
type SqliteDatabase = {
  exec(sql: string): void
  prepare(sql: string): SqliteStatement
  close(): void
}
type SqliteModule = { DatabaseSync: new (path: string) => SqliteDatabase }

function sqlite(): SqliteModule | null {
  const getBuiltin = (
    process as unknown as { getBuiltinModule?: (id: string) => unknown }
  ).getBuiltinModule
  if (typeof getBuiltin !== 'function') return null
  try {
    return getBuiltin.call(process, 'node:sqlite') as SqliteModule
  } catch {
    return null
  }
}

test('visibility: only the active tab of each pane is on screen', () => {
  assert.equal(sessionIdFromTabId('structured-agent-session-abc'), 'abc')
  assert.equal(sessionIdFromTabId('structured-agent-session-'), null)
  assert.equal(sessionIdFromTabId('terminal-abc'), null)
  assert.equal(sessionIdFromTabId(null), null)
  assert.deepEqual(
    visibleSessionIdsFromGroups([
      { activeTabId: 'structured-agent-session-a' },
      { activeTabId: 'structured-agent-session-b' },
      { activeTabId: 'structured-agent-session-a' },
      { activeTabId: 'editor-1' },
      { activeTabId: null }
    ]),
    ['a', 'b']
  )
  assert.deepEqual(parseTabGroups('[{"activeTabId":"structured-agent-session-x"},{}]'), [
    { activeTabId: 'structured-agent-session-x' },
    { activeTabId: null }
  ])
  assert.equal(parseTabGroups('not json'), null)
  assert.equal(parseTabGroups('{}'), null)
})

test('visibility: the newest provider handle is the transcript in use', () => {
  const chain = [
    { linkId: 'created', handle: { sessionId: 'first', provider: 'claude' } },
    { linkId: 'rewound', handle: { sessionId: 'second', provider: 'claude' } }
  ]
  // A released lease can keep pointing at "created"; Orca adopted the rewound handle.
  assert.deepEqual(pickProviderHandle(chain), {
    sessionId: 'second',
    provider: 'claude'
  })
  // Non-Claude providers encode the id as nativeId (dsh, codex…), not sessionId.
  assert.deepEqual(
    pickProviderHandle([
      { handle: { transport: 'native', agent: 'dsh', nativeId: 'dsh-native' } }
    ]),
    { sessionId: 'dsh-native', provider: 'dsh' }
  )
  assert.equal(pickProviderHandle([{ handle: {} }]), null)
})

test('visibility: a worktree key matches by its path, a folder key by folder id', () => {
  const keys = ['repo-a::/work/one', 'repo-b::/work/two', 'folder:f1']
  assert.equal(matchWorktreeKey({ keys, workspacePath: '/work/two' }), 'repo-b::/work/two')
  assert.equal(
    matchWorktreeKey({ keys, workspacePath: '/work/two/' }),
    'repo-b::/work/two'
  )
  assert.equal(matchWorktreeKey({ keys, workspacePath: '/work/missing' }), null)
  assert.equal(
    matchWorktreeKey({
      keys,
      workspacePath: '/work/folder',
      folderPathById: new Map([['f1', '/work/folder']])
    }),
    'folder:f1'
  )
  // When a folder and a worktree share a path, the focused workspace's kind decides.
  const shared = [...keys, 'repo-c::/work/shared']
  const folderPathById = new Map([['f1', '/work/shared']])
  assert.equal(
    matchWorktreeKey({
      keys: shared,
      workspacePath: '/work/shared',
      workspaceKind: 'worktree',
      folderPathById
    }),
    'repo-c::/work/shared'
  )
  assert.equal(
    matchWorktreeKey({
      keys: shared,
      workspacePath: '/work/shared',
      workspaceKind: 'folder',
      folderPathById
    }),
    'folder:f1'
  )
  assert.equal(
    matchWorktreeKey({
      keys: shared,
      workspacePath: '/work/shared',
      workspaceId: 'folder:f1',
      workspaceKind: 'folder',
      folderPathById
    }),
    'folder:f1'
  )
  // Orca reports some git worktrees with kind "folder"; the host's own id is the layout key,
  // so an exact id match wins over the misleading kind.
  assert.equal(
    matchWorktreeKey({
      keys: shared,
      workspacePath: '/work/shared',
      workspaceId: 'repo-c::/work/shared',
      workspaceKind: 'folder',
      folderPathById
    }),
    'repo-c::/work/shared'
  )
  // Kind "folder" with only a worktree key present still resolves through the path.
  assert.equal(
    matchWorktreeKey({
      keys: ['repo-c::/work/only'],
      workspacePath: '/work/only',
      workspaceKind: 'folder'
    }),
    'repo-c::/work/only'
  )
})

test('visibility: the active profile decides which state database is read', () => {
  const root = mkdtempSync(join(tmpdir(), 'subagent-canvas-profile-'))
  try {
    const env = { ORCA_USER_DATA_PATH: root }
    const profile = (id: string): void => {
      mkdirSync(join(root, 'profiles', id), { recursive: true })
      writeFileSync(join(root, 'profiles', id, 'profile-state.db'), '')
    }
    profile('a')
    profile('b')
    // No index: two profiles are ambiguous, so nothing is read.
    assert.equal(findProfileStateDb({ env }), null)
    // Index names b: its own database is used even though a also exists.
    writeFileSync(
      join(root, 'orca-profile-index.json'),
      JSON.stringify({ activeProfileId: 'b' })
    )
    assert.equal(findProfileStateDb({ env }), join(root, 'profiles', 'b', 'profile-state.db'))
    assert.deepEqual(orcaWatchPaths({ env }), {
      userDataDir: root,
      profileDir: join(root, 'profiles', 'b')
    })
    // The indexed profile has no state yet: do not borrow another profile's layout.
    writeFileSync(
      join(root, 'orca-profile-index.json'),
      JSON.stringify({ activeProfileId: 'missing' })
    )
    assert.equal(findProfileStateDb({ env }), null)
    // The root is still watched so a profile appearing later is noticed.
    assert.deepEqual(orcaWatchPaths({ env }), { userDataDir: root, profileDir: null })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('visibility: reads the active chat tabs from Orca’s profile state', () => {
  const sqliteModule = sqlite()
  assert.ok(sqliteModule, 'this runtime has node:sqlite')
  const dir = mkdtempSync(join(tmpdir(), 'subagent-canvas-visible-'))
  const dbPath = join(dir, 'profile-state.db')
  const sessionDbPath = join(dir, 'agent-session-domain.db')
  const worktreeKey = 'repo-a::/work/one'
  try {
    const db = new sqliteModule!.DatabaseSync(dbPath)
    db.exec(
      'create table profile_state_document_parts (' +
        'domain text, part_key text, ordinal integer, payload text, content_hash text)'
    )
    db.exec('create table profile_state_documents (domain text, payload text)')
    const insertGroups = db.prepare(
      'insert into profile_state_document_parts (domain, part_key, ordinal, payload, content_hash) values (?, ?, ?, ?, ?)'
    )
    insertGroups.run(
      'workspaceSession',
      JSON.stringify(['tabGroups', worktreeKey]),
      1,
      JSON.stringify([
        { activeTabId: 'structured-agent-session-visible-1' },
        {
          activeTabId: 'structured-agent-session-visible-2',
          tabOrder: [
            'structured-agent-session-hidden',
            'structured-agent-session-visible-2'
          ]
        }
      ]),
      'hash'
    )
    insertGroups.run(
      'workspaceSession',
      JSON.stringify(['tabGroups', 'repo-b::/work/two']),
      2,
      JSON.stringify([{ activeTabId: 'structured-agent-session-other' }]),
      'hash'
    )
    db.prepare('insert into profile_state_documents (domain, payload) values (?, ?)').run(
      'folderWorkspaces',
      JSON.stringify([{ id: 'f1', folderPath: '/work/folder' }])
    )
    insertGroups.run(
      'workspaceSession',
      JSON.stringify(['tabGroups', 'folder:f1']),
      3,
      JSON.stringify([{ activeTabId: 'structured-agent-session-folder' }]),
      'hash'
    )
    insertGroups.run(
      'workspaceSession',
      JSON.stringify(['tabGroups', 'repo-c::/work/three']),
      4,
      JSON.stringify([{ activeTabId: 'structured-agent-session-codex-chat' }]),
      'hash'
    )
    insertGroups.run(
      'workspaceSession',
      JSON.stringify(['tabGroups', 'repo-d::/work/four']),
      5,
      JSON.stringify([{ activeTabId: 'structured-agent-session-starting' }]),
      'hash'
    )
    db.close()

    // Orca's chat ids are not the harness session ids; its session records carry the mapping.
    const sessions = new sqliteModule!.DatabaseSync(sessionDbPath)
    sessions.exec('create table agent_session_records (session_id text, record_json text)')
    const insertRecord = sessions.prepare(
      'insert into agent_session_records (session_id, record_json) values (?, ?)'
    )
    const records: [string, Record<string, unknown>][] = [
      [
        'visible-1',
        {
          provider: 'claude',
          conversationName: 'First chat',
          providerHandleChain: [{ handle: { sessionId: 'claude-1' } }]
        }
      ],
      [
        'visible-2',
        {
          provider: 'claude',
          conversationName: 'Second chat',
          providerHandleChain: [{ handle: { sessionId: 'claude-2' } }]
        }
      ],
      [
        'folder',
        {
          provider: 'dsh',
          conversationName: 'Folder chat',
          // dsh handles carry nativeId, not sessionId.
          providerHandleChain: [
            { handle: { transport: 'native', agent: 'dsh', nativeId: 'dsh-1' } }
          ]
        }
      ],
      [
        'codex-chat',
        {
          provider: 'codex',
          conversationName: 'Codex chat',
          providerHandleChain: [{ handle: { nativeId: 'codex-1' } }]
        }
      ],
      [
        'starting',
        {
          provider: 'claude',
          conversationName: 'Just started',
          providerHandleChain: []
        }
      ]
    ]
    for (const [orcaId, record] of records) {
      insertRecord.run(orcaId, JSON.stringify(record))
    }
    sessions.close()

    assert.deepEqual(readVisibleSessions({ dbPath, sessionDbPath, workspacePath: '/work/one' }), {
      chats: [
        {
          orcaSessionId: 'visible-1',
          provider: 'claude',
          sessionId: 'claude-1',
          name: 'First chat'
        },
        {
          orcaSessionId: 'visible-2',
          provider: 'claude',
          sessionId: 'claude-2',
          name: 'Second chat'
        }
      ],
      sessionIds: ['claude-1', 'claude-2'],
      chatTabs: 2,
      pending: 0,
      groups: 2,
      worktreeKey
    })
    assert.deepEqual(readVisibleSessions({ dbPath, sessionDbPath, workspacePath: '/work/folder' }), {
      chats: [
        {
          orcaSessionId: 'folder',
          provider: 'dsh',
          sessionId: 'dsh-1',
          name: 'Folder chat'
        }
      ],
      sessionIds: ['dsh-1'],
      chatTabs: 1,
      pending: 0,
      groups: 1,
      worktreeKey: 'folder:f1'
    })
    // A just-created chat with no record yet is unknown, so the caller falls back; a chat whose
    // record exists but has no transcript id yet is on screen and pending.
    assert.equal(readVisibleSessions({ dbPath, sessionDbPath, workspacePath: '/work/two' }), null)
    assert.deepEqual(readVisibleSessions({ dbPath, sessionDbPath, workspacePath: '/work/three' }), {
      chats: [],
      sessionIds: [],
      chatTabs: 1,
      pending: 0,
      groups: 1,
      worktreeKey: 'repo-c::/work/three'
    })
    assert.deepEqual(readVisibleSessions({ dbPath, sessionDbPath, workspacePath: '/work/four' }), {
      chats: [],
      sessionIds: [],
      chatTabs: 1,
      pending: 1,
      groups: 1,
      worktreeKey: 'repo-d::/work/four'
    })
    assert.equal(readVisibleSessions({ dbPath, sessionDbPath, workspacePath: '/work/missing' }), null)
    assert.equal(
      readVisibleSessions({ dbPath, sessionDbPath: join(dir, 'nope.db'), workspacePath: '/work/one' }),
      null
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
