import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { WatchManager, type WatchBatch } from './watch.ts'

/** File notifications replace polling for the layout database and the transcript stores. */

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) return
    await delay(20)
  }
}

test('watch: a nested transcript write produces one coalesced batch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'subagent-canvas-watch-'))
  try {
    const nested = join(root, 'session', 'subagents', 'workflows')
    mkdirSync(nested, { recursive: true })
    const file = join(nested, 'agent-1.jsonl')
    writeFileSync(file, '{"n":0}\n')

    const batches: WatchBatch[] = []
    const watching = new WatchManager({
      debounceMs: 60,
      minGapMs: 120,
      onBatch: (batch) => batches.push(batch)
    })
    watching.update([{ path: root, recursive: true }])
    assert.equal(watching.size, 1)
    // Let the kernel watcher settle before writing.
    await delay(100)
    for (let index = 1; index <= 8; index += 1) {
      writeFileSync(file, `{"n":${index}}\n`)
    }
    await waitFor(() => batches.length > 0)
    assert.ok(batches.length >= 1, 'a nested write notifies')
    // Rapid writes are collapsed rather than one snapshot per write.
    assert.ok(batches.length <= 3, `coalesced batches, saw ${batches.length}`)
    watching.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('watch: a new file is marked as created, and accept filters by basename', async () => {
  const root = mkdtempSync(join(tmpdir(), 'subagent-canvas-watch-'))
  const batches: WatchBatch[] = []
  const ignoring: string[] = []
  try {
    const manager = new WatchManager({
      debounceMs: 40,
      minGapMs: 80,
      onBatch: (batch) => batches.push(batch)
    })
    const filtered = new WatchManager({
      debounceMs: 40,
      minGapMs: 80,
      onBatch: () => ignoring.push('noise')
    })
    try {
      manager.update([{ path: root, recursive: true }])
      filtered.update([{ path: root, accept: (name) => name === 'profile-state.db-wal' }])
      await delay(100)
      writeFileSync(join(root, 'unrelated.log'), 'ignore me')
      await delay(200)
      assert.equal(ignoring.length, 0)
      writeFileSync(join(root, 'profile-state.db-wal'), 'layout')
      await waitFor(() => ignoring.length > 0)
      assert.ok(ignoring.length >= 1, 'the accepted basename notifies')

      const createdBefore = batches.length
      writeFileSync(join(root, 'agent-new.jsonl'), '{}\n')
      await waitFor(() => batches.length > createdBefore)
      assert.ok(
        batches.slice(createdBefore).some((batch) => batch.created),
        'a newly created file is flagged'
      )
    } finally {
      manager.close()
      filtered.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('watch: a file target reports writes to an open database WAL', async () => {
  const root = mkdtempSync(join(tmpdir(), 'subagent-canvas-watch-'))
  const batches: WatchBatch[] = []
  try {
    const file = join(root, 'profile-state.db-wal')
    writeFileSync(file, 'layout-1')
    const manager = new WatchManager({
      debounceMs: 40,
      minGapMs: 80,
      onBatch: (batch) => batches.push(batch)
    })
    try {
      // A direct file watcher is what macOS needs for a SQLite WAL held open by Orca.
      manager.update([{ path: file, file: true }])
      assert.equal(manager.size, 1)
      await delay(100)
      writeFileSync(file, 'layout-2')
      await waitFor(() => batches.length > 0)
      assert.ok(batches.length >= 1, 'a direct WAL write notifies')
    } finally {
      manager.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('watch: a closed manager stops notifying and drops its folders', async () => {
  const root = mkdtempSync(join(tmpdir(), 'subagent-canvas-watch-'))
  const batches: WatchBatch[] = []
  try {
    const manager = new WatchManager({
      debounceMs: 40,
      minGapMs: 80,
      onBatch: (batch) => batches.push(batch)
    })
    manager.update([{ path: root }])
    // Some platforms emit an initial event for the folder itself; let that settle first.
    await delay(200)
    batches.length = 0
    manager.close()
    assert.equal(manager.size, 0)
    writeFileSync(join(root, 'after-close.log'), 'x')
    await delay(250)
    assert.equal(batches.length, 0)
    // A closed manager ignores later plans instead of reopening watchers.
    manager.update([{ path: root }])
    assert.equal(manager.size, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
