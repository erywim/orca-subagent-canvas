import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import { assert, test } from 'orca/testing'
import { DshStore } from './dsh.ts'

/**
 * Fixtures are real dsh logs: one zstd frame per JSONL event, concatenated, exactly how the
 * harness appends to a session. The store must read them incrementally and derive the tree.
 */

const encoder = new TextEncoder()

function frame(lines: unknown[], compress: (data: Uint8Array) => Uint8Array): Uint8Array {
  const chunks = lines.map((line) =>
    compress(encoder.encode(`${JSON.stringify(line)}\n`))
  )
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

function writeDshSession(
  sessionsDir: string,
  projectDir: string,
  sessionDir: string,
  lines: unknown[]
): string {
  const compress = zlib.zstdCompressSync
  assert.ok(compress, 'this Node has zstd compression')
  const dir = join(sessionsDir, projectDir, sessionDir)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(file, frame(lines, compress))
  return file
}

test('dsh: root + nested subagent, statuses, tokens and incremental appends', () => {
  const home = mkdtempSync(join(tmpdir(), 'subagent-canvas-dsh-'))
  try {
    const now = Date.now()
    const cwd = '/workspace/project'
    const sessionsDir = join(home, 'sessions')
    const project = '-workspace-project-'
    const rootEvents = [
      { type: 'session', version: 4, id: 'session-root', cwd, createdAt: now - 60_000 },
      { type: 'session/title', seq: 0, time: now - 59_000, data: { title: 'Main session' } },
      { type: 'turn/start', seq: 1, time: now - 50_000, data: { turn: 1 } },
      { type: 'step/start', seq: 2, time: now - 49_000, data: { turn: 1, step: 1 } },
      {
        type: 'user/message',
        seq: 3,
        time: now - 49_000,
        data: { message: { role: 'user', content: [{ type: 'text', text: 'Map the auth flow' }] } }
      },
      {
        type: 'assistant/message',
        seq: 4,
        time: now - 45_000,
        data: {
          turn: 1,
          step: 1,
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'I will delegate this.' },
              { type: 'tool-call', id: 'c1', name: 'subagent', arguments: '{"label":"Explore"}' }
            ],
            source: { kind: 'model', provider: 'magpie', model: 'deepseek-flash' }
          }
        }
      },
      {
        type: 'tool/call',
        seq: 5,
        time: now - 45_000,
        data: { turn: 1, step: 1, callId: 'c1', name: 'subagent', arguments: '{"label":"Explore"}' }
      },
      {
        type: 'tool/result',
        seq: 6,
        time: now - 44_000,
        data: {
          turn: 1,
          step: 1,
          toolCallId: 'c1',
          message: { role: 'tool', content: [{ type: 'text', text: 'started' }] }
        }
      },
      { type: 'turn/end', seq: 7, time: now - 43_000, data: { turn: 1, reason: { kind: 'completed' } } }
    ]
    const childEvents = [
      {
        type: 'session',
        version: 4,
        id: 'child-1',
        cwd,
        createdAt: now - 45_000,
        parentSession: 'session-root',
        origin: 'subagent',
        delegationDepth: 1
      },
      {
        type: 'subagent/descriptor',
        seq: 0,
        time: now - 45_000,
        data: {
          version: 3,
          mode: 'continuable',
          provider: 'spawn',
          label: 'Explore the auth middleware',
          agentProvider: 'magpie',
          agentModel: 'deepseek-v4-flash',
          agentReasoningEffort: 'max'
        }
      },
      { type: 'turn/start', seq: 1, time: now - 10_000, data: { turn: 1 } },
      { type: 'step/start', seq: 2, time: now - 9_000, data: { turn: 1, step: 1 } },
      {
        type: 'user/message',
        seq: 3,
        time: now - 9_000,
        data: { message: { role: 'user', content: [{ type: 'text', text: 'Find the middleware' }] } }
      },
      {
        type: 'assistant/message',
        seq: 4,
        time: now - 5_000,
        data: {
          turn: 1,
          step: 1,
          usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Looking through the server.' },
              { type: 'tool-call', id: 'c2', name: 'grep', arguments: '{"pattern":"auth"}' }
            ],
            source: { kind: 'model', provider: 'magpie', model: 'deepseek-v4-flash' }
          }
        }
      },
      {
        type: 'tool/call',
        seq: 5,
        time: now - 4_000,
        data: { turn: 1, step: 1, callId: 'c2', name: 'grep', arguments: '{"pattern":"auth"}' }
      }
    ]
    writeDshSession(sessionsDir, project, 'session-root', rootEvents)
    const childFile = writeDshSession(sessionsDir, project, 'child-1', childEvents)

    const store = new DshStore({ home, now: () => now, staleMs: 60_000 })
    const graph = store.graph('session-root', { state: 'waiting', title: 'Orca title' })
    assert.ok(graph, 'graph exists')
    assert.equal(graph.nodes.length, 2)
    assert.equal(graph.edges.length, 1)
    const root = graph.nodes.find((node) => node.id === 'session-root')
    const child = graph.nodes.find((node) => node.id === 'child-1')
    assert.ok(root && child)
    assert.equal(root.label, 'Main session')
    assert.equal(root.status, 'waiting')
    assert.equal(root.tokens.total, 120)
    assert.equal(child.kind, 'subagent')
    assert.equal(child.label, 'Explore the auth middleware')
    assert.equal(child.status, 'working')
    assert.equal(child.currentTool, 'grep')
    assert.equal(child.agentProvider, 'magpie')
    assert.equal(child.model, 'deepseek-v4-flash')
    assert.equal(child.tokens.total, 60)
    assert.equal(child.parentId, 'session-root')
    assert.equal(child.depth, 1)

    const choices = store.choices(cwd)
    assert.equal(choices.length, 1)
    assert.equal(choices[0]!.id, 'session-root')
    assert.equal(choices[0]!.title, 'Main session')
    assert.equal(choices[0]!.subagents, 1)

    const detail = store.detail('session-root', 'child-1')
    assert.ok(detail)
    assert.equal(detail.path.length, 2)
    assert.equal(detail.path[0]!.label, 'Main session')
    assert.ok(detail.activity.some((item) => item.kind === 'tool' && item.title === 'grep'))
    assert.equal(detail.node.currentTool, 'grep')

    // The harness appends frames; a completed turn must flip the card without a full re-read.
    const completed = [
      ...childEvents,
      { type: 'turn/end', seq: 6, time: now - 1_000, data: { turn: 1, reason: { kind: 'completed' } } }
    ]
    writeDshSession(sessionsDir, project, 'child-1', completed)
    const next = store.graph('session-root')
    const nextChild = next?.nodes.find((node) => node.id === 'child-1')
    assert.equal(nextChild?.status, 'done')
    assert.equal(nextChild?.currentTool, null)
    assert.ok(childFile.endsWith('session.v4.jsonl.zstd'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('dsh: an untitled root takes Orca’s pane title over its first prompt', () => {
  const home = mkdtempSync(join(tmpdir(), 'subagent-canvas-dsh-title-'))
  try {
    const now = Date.now()
    const cwd = '/workspace/untitled'
    const sessionsDir = join(home, 'sessions')
    writeDshSession(sessionsDir, '-untitled-', 'session-untitled', [
      { type: 'session', version: 4, id: 'session-untitled', cwd, createdAt: now - 30_000 },
      {
        type: 'user/message',
        seq: 0,
        time: now - 20_000,
        data: { message: { role: 'user', content: [{ type: 'text', text: 'Do the work' }] } }
      }
    ])
    const store = new DshStore({ home, now: () => now, staleMs: 60_000 })
    const graph = store.graph('session-untitled', { state: 'working', title: 'Orca pane name' })
    assert.ok(graph)
    assert.equal(graph.nodes[0]!.label, 'Orca pane name')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('dsh: side chats are not subagents and approvals block', () => {
  const home = mkdtempSync(join(tmpdir(), 'subagent-canvas-dsh-side-'))
  try {
    const now = Date.now()
    const cwd = '/workspace/side'
    const sessionsDir = join(home, 'sessions')
    const root = [
      { type: 'session', version: 4, id: 'session-main', cwd, createdAt: now - 20_000 },
      { type: 'turn/start', seq: 0, time: now - 15_000, data: { turn: 1 } },
      {
        type: 'turn/end',
        seq: 1,
        time: now - 14_000,
        data: { turn: 1, reason: { kind: 'completed' } }
      }
    ]
    const side = [
      {
        type: 'session',
        version: 4,
        id: 'session-side',
        cwd,
        createdAt: now - 10_000,
        parentSession: 'session-main',
        origin: 'subagent',
        delegationDepth: 1
      },
      {
        type: 'subagent/descriptor',
        seq: 0,
        time: now - 10_000,
        data: { provider: 'sidechat', mode: 'continuable', label: 'Side thread' }
      }
    ]
    const worker = [
      {
        type: 'session',
        version: 4,
        id: 'worker-1',
        cwd,
        createdAt: now - 9_000,
        parentSession: 'session-main',
        origin: 'subagent',
        delegationDepth: 1
      },
      {
        type: 'subagent/descriptor',
        seq: 0,
        time: now - 9_000,
        data: { provider: 'spawn', mode: 'continuable', label: 'Worker' }
      },
      { type: 'turn/start', seq: 1, time: now - 8_000, data: { turn: 1 } },
      { type: 'step/start', seq: 2, time: now - 7_000, data: { turn: 1, step: 1 } },
      {
        type: 'approval/asked',
        seq: 3,
        time: now - 6_000,
        data: { id: 'a1', toolName: 'bash', callId: 'c1', reason: 'Needs full disk access' }
      }
    ]
    writeDshSession(sessionsDir, '-side-', 'session-main', root)
    writeDshSession(sessionsDir, '-side-', 'session-side', side)
    writeDshSession(sessionsDir, '-side-', 'worker-1', worker)

    const store = new DshStore({ home, now: () => now, staleMs: 60_000 })
    const graph = store.graph('session-main')
    assert.ok(graph)
    assert.equal(graph.nodes.length, 2, 'the side chat is not on the subagent canvas')
    assert.equal(graph.nodes.find((node) => node.id === 'worker-1')?.status, 'blocked')
    const detail = store.detail('session-main', 'worker-1')
    assert.ok(detail?.activity.some((item) => item.kind === 'approval'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
