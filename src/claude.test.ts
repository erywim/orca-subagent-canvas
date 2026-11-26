import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { ClaudeStore, claudeProjectDirName, workflowSubagentKey } from './claude.ts'

/** Claude transcripts are plain JSONL; subagent metadata lives beside each agent transcript. */

const encoder = new TextEncoder()

function writeJsonl(file: string, lines: unknown[]): void {
  writeFileSync(file, encoder.encode(lines.map((line) => JSON.stringify(line)).join('\n') + '\n'))
}

function iso(time: number): string {
  return new Date(time).toISOString()
}

test('claude: root + nested subagents, metadata, tokens and status', () => {
  const home = mkdtempSync(join(tmpdir(), 'subagent-canvas-claude-'))
  try {
    const now = Date.now()
    const cwd = '/workspace/claude-app'
    const projectDir = join(home, 'projects', claudeProjectDirName(cwd))
    const sessionId = '11111111-2222-3333-4444-555555555555'
    const subagentsDir = join(projectDir, sessionId, 'subagents')
    mkdirSync(subagentsDir, { recursive: true })

    writeJsonl(join(projectDir, `${sessionId}.jsonl`), [
      { type: 'custom-title', customTitle: 'Auth review', timestamp: iso(now - 70_000) },
      {
        type: 'user',
        message: { role: 'user', content: 'Review the auth flow' },
        timestamp: iso(now - 60_000),
        sessionId
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          model: 'claude-opus-4-5',
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 100,
            cache_creation_input_tokens: 10,
            cache_read_input_tokens: 40,
            output_tokens: 20
          },
          content: [{ type: 'text', text: 'I delegated the review to two subagents.' }]
        },
        timestamp: iso(now - 50_000),
        sessionId
      }
    ])

    const meta = (agentId: string, overrides: Record<string, unknown> = {}): void => {
      writeFileSync(
        join(subagentsDir, `agent-${agentId}.meta.json`),
        JSON.stringify({
          agentType: 'Explore',
          description: `Task ${agentId}`,
          spawnDepth: 1,
          requestShape: 'background',
          ...overrides
        })
      )
    }
    meta('aaaaaaaaaaaaaaaaa')
    meta('bbbbbbbbbbbbbbbbb', { parentAgentId: 'aaaaaaaaaaaaaaaaa', spawnDepth: 2 })

    writeJsonl(join(subagentsDir, 'agent-aaaaaaaaaaaaaaaaa.jsonl'), [
      {
        type: 'user',
        message: { role: 'user', content: 'Find the middleware' },
        timestamp: iso(now - 40_000)
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          model: 'claude-opus-4-5',
          stop_reason: 'tool_use',
          usage: { input_tokens: 200, output_tokens: 15, cache_read_input_tokens: 50 },
          content: [
            { type: 'text', text: 'Searching the server tree.' },
            { type: 'tool_use', id: 'toolu_1', name: 'Grep', input: { pattern: 'auth' } }
          ]
        },
        timestamp: iso(now - 30_000)
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', content: 'server/auth.ts:12' }
          ]
        },
        timestamp: iso(now - 20_000)
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          model: 'claude-opus-4-5',
          stop_reason: 'end_turn',
          usage: { input_tokens: 300, output_tokens: 30, cache_read_input_tokens: 80 },
          content: [{ type: 'text', text: 'The middleware is in server/auth.ts.' }]
        },
        timestamp: iso(now - 10_000)
      }
    ])

    writeJsonl(join(subagentsDir, 'agent-bbbbbbbbbbbbbbbbb.jsonl'), [
      {
        type: 'user',
        message: { role: 'user', content: 'Check the token parser' },
        timestamp: iso(now - 9_000)
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          stop_reason: 'end_turn',
          usage: { input_tokens: 50, output_tokens: 5 },
          content: [{ type: 'text', text: 'The parser is fine.' }]
        },
        timestamp: iso(now - 8_000)
      }
    ])

    const store = new ClaudeStore({ home, now: () => now, staleMs: 120_000 })
    const graph = store.graph(sessionId, { state: 'waiting', title: 'Terminal title' })
    assert.ok(graph)
    assert.equal(graph.nodes.length, 3)
    assert.equal(graph.edges.length, 2)
    const root = graph.nodes.find((node) => node.id === sessionId)
    assert.ok(root)
    assert.equal(root.label, 'Auth review')
    assert.equal(root.status, 'waiting')
    assert.equal(root.tokens.input, 150)
    assert.equal(root.tokens.output, 20)
    const first = graph.nodes.find((node) => node.id === 'aaaaaaaaaaaaaaaaa')
    const second = graph.nodes.find((node) => node.id === 'bbbbbbbbbbbbbbbbb')
    assert.ok(first && second)
    assert.equal(first.label, 'Task aaaaaaaaaaaaaaaaa')
    assert.equal(first.agentType, 'Explore')
    assert.equal(first.status, 'done')
    assert.equal(first.parentId, sessionId)
    assert.equal(first.toolCalls, 1)
    assert.equal(first.tokens.input, 630)
    assert.equal(first.tokens.output, 45)
    assert.equal(second.depth, 2)
    assert.equal(second.parentId, 'aaaaaaaaaaaaaaaaa')
    assert.equal(second.model, 'claude-sonnet-4-5')

    const choices = store.choices(cwd)
    assert.equal(choices.length, 1)
    assert.equal(choices[0]!.id, sessionId)
    assert.equal(choices[0]!.title, 'Auth review')
    assert.equal(choices[0]!.subagents, 2)

    const detail = store.detail(sessionId, 'aaaaaaaaaaaaaaaaa')
    assert.ok(detail)
    assert.equal(detail.path.length, 2)
    assert.equal(detail.turnCount, 1)
    assert.ok(detail.activity.some((item) => item.kind === 'tool' && item.title === 'Grep'))
    assert.ok(detail.activity.some((item) => item.kind === 'result'))
    assert.equal(detail.node.lastMessage, 'The middleware is in server/auth.ts.')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('claude: one-shot helper runs are hidden; Orca naming beats a raw prompt', () => {
  const home = mkdtempSync(join(tmpdir(), 'subagent-canvas-claude-helpers-'))
  try {
    const now = Date.now()
    const cwd = '/workspace/helpers'
    const projectDir = join(home, 'projects', claudeProjectDirName(cwd))
    mkdirSync(projectDir, { recursive: true })
    const sessionId = '12121212-3434-5656-7878-909090909090'
    const helperId = 'abababab-cdcd-efef-0101-232323232323'
    const resumedId = 'cdcdcdcd-efef-0101-2323-454545454545'

    writeJsonl(join(projectDir, `${sessionId}.jsonl`), [
      {
        type: 'user',
        message: { role: 'user', content: 'Fix the flaky test' },
        timestamp: iso(now - 30_000),
        sessionId
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          model: 'claude-opus-4-5',
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 2 },
          content: [{ type: 'text', text: 'Fixed.' }]
        },
        timestamp: iso(now - 20_000),
        sessionId
      }
    ])
    const namingPrompt =
      "Name this chat from the user's first request.\n" +
      'Write a short, specific title of at most 48 characters.'
    const namingRun = (id: string, at: number, followUp: boolean): unknown[] => [
      {
        type: 'user',
        message: {
          role: 'user',
          content: followUp ? `${namingPrompt}\n\nFirst request:\nFix it` : namingPrompt
        },
        timestamp: iso(at),
        sessionId: id,
        entrypoint: 'sdk-cli'
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          model: 'claude-haiku-4-5',
          stop_reason: 'end_turn',
          usage: { input_tokens: 8, output_tokens: 3 },
          content: [{ type: 'text', text: 'Flaky test fix' }]
        },
        timestamp: iso(at + 500),
        sessionId: id,
        entrypoint: 'sdk-cli'
      },
      ...(followUp
        ? [
            {
              type: 'user',
              message: { role: 'user', content: 'Actually, keep it shorter.' },
              timestamp: iso(at + 1_000),
              sessionId: id,
              entrypoint: 'sdk-cli'
            }
          ]
        : [])
    ]
    writeJsonl(join(projectDir, `${helperId}.jsonl`), namingRun(helperId, now - 10_000, false))
    writeJsonl(join(projectDir, `${resumedId}.jsonl`), namingRun(resumedId, now - 60_000, true))

    const store = new ClaudeStore({ home, now: () => now, staleMs: 120_000 })
    const choices = store.choices(cwd)
    assert.deepEqual(
      choices.map((choice) => choice.id).sort(),
      [sessionId, resumedId].sort()
    )
    assert.equal(choices.find((choice) => choice.id === sessionId)?.title, 'Fix the flaky test')

    // A raw first prompt is not a conversation name; Orca's pane title is.
    const graph = store.graph(sessionId, { state: 'working', title: 'Orca named chat' })
    assert.ok(graph)
    assert.equal(graph.nodes[0]!.label, 'Orca named chat')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('claude: a session with only subagents still has a root card', () => {
  const home = mkdtempSync(join(tmpdir(), 'subagent-canvas-claude-orphan-'))
  try {
    const now = Date.now()
    const cwd = '/workspace/orphan'
    const projectDir = join(home, 'projects', claudeProjectDirName(cwd))
    const sessionId = '99999999-8888-7777-6666-555555555555'
    const subagentsDir = join(projectDir, sessionId, 'subagents')
    mkdirSync(subagentsDir, { recursive: true })
    writeFileSync(join(projectDir, sessionId, 'custom-title.json'), '{"customTitle":"Recovered title"}')
    writeFileSync(
      join(subagentsDir, 'agent-ccccccccccccccccc.meta.json'),
      JSON.stringify({ agentType: 'general-purpose', description: 'Recovered child', spawnDepth: 1 })
    )
    writeJsonl(join(subagentsDir, 'agent-ccccccccccccccccc.jsonl'), [
      {
        type: 'user',
        message: { role: 'user', content: 'Do the thing' },
        timestamp: iso(now - 5_000)
      }
    ])

    const store = new ClaudeStore({ home, now: () => now, staleMs: 120_000 })
    const graph = store.graph(sessionId, { state: 'working', title: 'Orca title' })
    assert.ok(graph)
    assert.equal(graph.nodes.length, 2)
    const root = graph.nodes.find((node) => node.id === sessionId)
    assert.equal(root?.status, 'working')
    const choices = store.choices(cwd)
    assert.equal(choices[0]?.title, 'Recovered title')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('claude: Workflow labels expose a numbered subagent identity only for subagent-N', () => {
  assert.equal(workflowSubagentKey('subagent-3:清晨(再输出)'), 'subagent-3')
  assert.equal(workflowSubagentKey('subagent-3:清晨(睡60s)'), 'subagent-3')
  assert.equal(workflowSubagentKey(' subagent-3 '), 'subagent-3')
  assert.equal(workflowSubagentKey('Subagent_03: x'), 'subagent-3')
  assert.equal(workflowSubagentKey('subagent #4: 星空'), 'subagent-4')
  // A role name is not an identity: two verify:panel agents are different tasks.
  assert.equal(workflowSubagentKey('verify:panel'), null)
  assert.equal(workflowSubagentKey('phase-2:review'), null)
  assert.equal(workflowSubagentKey('subagent-3x: nope'), null)
  assert.equal(workflowSubagentKey('subagent-3.5: nope'), null)
  assert.equal(workflowSubagentKey(null), null)
})

test('claude: a re-run of subagent-3 updates its node instead of adding a duplicate', () => {
  const home = mkdtempSync(join(tmpdir(), 'subagent-canvas-claude-reuse-'))
  try {
    const now = Date.now()
    const cwd = '/workspace/workflow-reuse'
    const projectDir = join(home, 'projects', claudeProjectDirName(cwd))
    const sessionId = '88888888-7777-6666-5555-444444444444'
    const subagentsDir = join(projectDir, sessionId, 'subagents')
    const firstRun = join(subagentsDir, 'workflows', 'wf_first')
    const secondRun = join(subagentsDir, 'workflows', 'wf_second')
    mkdirSync(firstRun, { recursive: true })
    mkdirSync(secondRun, { recursive: true })
    writeJsonl(join(projectDir, `${sessionId}.jsonl`), [
      {
        type: 'user',
        message: { role: 'user', content: 'Run two agents, then re-run them' },
        timestamp: iso(now - 60_000),
        sessionId
      }
    ])

    const agent = (
      dir: string,
      id: string,
      description: string,
      firstAt: number,
      input: number,
      output: number
    ): void => {
      writeFileSync(
        join(dir, `agent-${id}.meta.json`),
        JSON.stringify({
          agentType: 'workflow-subagent',
          description,
          spawnDepth: 1,
          inWorkflowRun: true
        })
      )
      writeJsonl(join(dir, `agent-${id}.jsonl`), [
        {
          type: 'user',
          message: { role: 'user', content: description },
          timestamp: iso(firstAt)
        },
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            model: 'claude-opus-4-5',
            stop_reason: 'end_turn',
            usage: { input_tokens: input, output_tokens: output },
            content: [{ type: 'text', text: `Done: ${description}` }]
          },
          timestamp: iso(firstAt + 2_000)
        }
      ])
    }

    agent(firstRun, 'aaaaaaaaaaaaaaaaa', 'subagent-3: 清晨(睡60s)', now - 30_000, 100, 10)
    agent(firstRun, 'ccccccccccccccccc', 'verify:panel', now - 28_000, 20, 2)
    agent(secondRun, 'bbbbbbbbbbbbbbbbb', 'subagent-3: 清晨(再输出)', now - 10_000, 40, 8)
    agent(secondRun, 'ddddddddddddddddd', 'verify:panel', now - 8_000, 30, 3)

    const store = new ClaudeStore({ home, now: () => now, staleMs: 120_000 })
    const graph = store.graph(sessionId, { state: 'waiting', title: 'Workflow chat' })
    assert.ok(graph)
    // Root + one logical subagent-3 + two distinct verify:panel tasks.
    assert.equal(graph.nodes.length, 4)
    assert.equal(graph.edges.length, 3)
    const root = graph.nodes.find((node) => node.id === sessionId)
    assert.equal(root?.childCount, 3)
    const merged = graph.nodes.find((node) => node.id === 'bbbbbbbbbbbbbbbbb')
    assert.ok(merged, 'the latest run represents subagent-3')
    assert.equal(merged.label, 'subagent-3: 清晨(再输出)')
    assert.equal(merged.tokens.input, 40)
    assert.equal(merged.tokens.output, 8)
    assert.equal(graph.nodes.some((node) => node.id === 'aaaaaaaaaaaaaaaaa'), false)
    // Both verify:panel agents stay, since their label carries no number.
    assert.ok(graph.nodes.some((node) => node.id === 'ccccccccccccccccc'))
    assert.ok(graph.nodes.some((node) => node.id === 'ddddddddddddddddd'))
    // Detail follows the node that is on the canvas.
    assert.ok(store.detail(sessionId, 'bbbbbbbbbbbbbbbbb'))
    assert.equal(store.detail(sessionId, 'aaaaaaaaaaaaaaaaa'), null)
    // The picker counts logical subagents too: one subagent-3 plus two verify tasks.
    assert.equal(store.choices(cwd)[0]?.subagents, 3)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
test('claude: Workflow agents under subagents/workflows appear as children', () => {
  const home = mkdtempSync(join(tmpdir(), 'subagent-canvas-claude-workflow-'))
  try {
    const now = Date.now()
    const cwd = '/workspace/workflow'
    const projectDir = join(home, 'projects', claudeProjectDirName(cwd))
    const sessionId = '77777777-6666-5555-4444-333333333333'
    const workflowsDir = join(projectDir, sessionId, 'subagents', 'workflows', 'wf_test')
    mkdirSync(workflowsDir, { recursive: true })
    writeJsonl(join(projectDir, `${sessionId}.jsonl`), [
      {
        type: 'user',
        message: { role: 'user', content: 'Run a workflow' },
        timestamp: iso(now - 30_000),
        sessionId
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          model: 'claude-opus-4-5',
          stop_reason: 'end_turn',
          usage: { input_tokens: 100, output_tokens: 10 },
          content: [{ type: 'text', text: 'Two workflow agents are running.' }]
        },
        timestamp: iso(now - 20_000),
        sessionId
      }
    ])
    writeFileSync(
      join(workflowsDir, 'agent-ddddddddddddddddd.meta.json'),
      JSON.stringify({
        agentType: 'workflow-subagent',
        description: 'subagent-3: 清晨',
        spawnDepth: 1,
        inWorkflowRun: true
      })
    )
    writeJsonl(join(workflowsDir, 'agent-ddddddddddddddddd.jsonl'), [
      {
        type: 'user',
        message: { role: 'user', content: 'Sleep 60 seconds, then write about morning.' },
        timestamp: iso(now - 10_000)
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          model: 'claude-opus-4-5',
          stop_reason: 'tool_use',
          usage: { input_tokens: 40, output_tokens: 8 },
          content: [{ type: 'tool_use', id: 'toolu_sleep', name: 'Bash', input: { command: 'sleep 60' } }]
        },
        timestamp: iso(now - 5_000)
      }
    ])
    writeFileSync(join(workflowsDir, 'journal.jsonl'), '{"type":"launched"}\n')

    const store = new ClaudeStore({ home, now: () => now, staleMs: 120_000 })
    const graph = store.graph(sessionId, { state: 'working', title: 'Workflow chat' })
    assert.ok(graph)
    assert.equal(graph.nodes.length, 2)
    assert.equal(graph.edges.length, 1)
    const root = graph.nodes.find((node) => node.id === sessionId)
    const child = graph.nodes.find((node) => node.id === 'ddddddddddddddddd')
    assert.ok(child)
    assert.equal(child.parentId, sessionId)
    assert.equal(child.depth, 1)
    assert.equal(child.label, 'subagent-3: 清晨')
    assert.equal(child.agentType, 'workflow-subagent')
    assert.equal(root?.childCount, 1)
    assert.equal(store.choices(cwd)[0]?.subagents, 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
