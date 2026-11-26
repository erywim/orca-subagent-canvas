import { watch, type FSWatcher } from 'node:fs'

/**
 * Event-driven change notification for the two things Orca does not publish events for.
 *
 * Orca's plugin events cover agent status and workspace context, but not which tab each pane
 * shows and not the harnesses' transcript files. Both are ordinary local files, so `fs.watch`
 * turns their changes into kernel notifications (FSEvents on macOS, inotify on Linux,
 * ReadDirectoryChangesW on Windows) instead of polling them. Watchers are best-effort: a
 * missing folder or a platform without recursive support just means the panel's slow fallback
 * poll notices the change, never an error in the canvas.
 */

export type WatchTarget = {
  /** Directory or file to watch. A missing path is skipped until the next update. */
  path: string
  /** Include subdirectories. Needed for a transcript folder with per-session subfolders. */
  recursive?: boolean
  /** The target is a file whose WAL/lock lifecycle is driven by another process. */
  file?: boolean
  /** Only fire for matching basenames; absent watches every entry in the folder. */
  accept?: (name: string) => boolean
}

export type WatchBatch = {
  /** An entry was created, removed or renamed, rather than only written to. */
  created: boolean
  /**
   * The relative paths seen in this batch (capped). A direct child name such as `abc.jsonl`
   * tells the stores a root session may be new; a nested one is a subagent write.
   */
  names: string[]
}

type Timer = ReturnType<typeof setTimeout>

function unref(handle: Timer | FSWatcher): void {
  ;(handle as unknown as { unref?: () => void }).unref?.()
}

function baseName(name: string): string {
  const cut = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'))
  return cut >= 0 ? name.slice(cut + 1) : name
}

/**
 * Watches a changing set of folders and coalesces their events.
 *
 * The first event after a quiet period fires after `debounceMs`; events that arrive while a
 * batch is already scheduled join it. Consecutive batches are at least `minGapMs` apart, so a
 * busy transcript produces a steady trickle of notifications rather than one per line. The
 * timer and the watchers are unref'd: they never keep the worker process alive.
 */
export class WatchManager {
  private readonly debounceMs: number
  private readonly minGapMs: number
  private readonly onBatch: (batch: WatchBatch) => void
  private readonly watchers = new Map<string, FSWatcher>()
  private timer: Timer | null = null
  private lastFiredAt = 0
  private sawCreated = false
  private readonly names = new Set<string>()
  private closed = false

  constructor(options: {
    debounceMs: number
    minGapMs?: number
    onBatch: (batch: WatchBatch) => void
  }) {
    this.debounceMs = Math.max(0, options.debounceMs)
    this.minGapMs = Math.max(0, options.minGapMs ?? options.debounceMs)
    this.onBatch = options.onBatch
  }

  /** How many folders are being watched; a cheap test/diagnostic seam. */
  get size(): number {
    return this.watchers.size
  }

  /** Adds folders that are not watched yet, drops the ones no longer in the plan, keeps the rest. */
  update(targets: WatchTarget[]): void {
    if (this.closed) return
    const wanted = new Map<string, WatchTarget>()
    for (const target of targets) {
      if (!target.path) continue
      const key = `${target.recursive === true ? 'r' : 'd'}|${target.path}`
      if (!wanted.has(key)) wanted.set(key, target)
    }
    for (const [key, watcher] of [...this.watchers]) {
      if (wanted.has(key)) continue
      this.closeWatcher(key, watcher)
    }
    for (const [key, target] of wanted) {
      if (this.watchers.has(key)) continue
      let watcher: FSWatcher
      try {
        watcher = watch(
          target.path,
          { persistent: false, recursive: target.recursive === true },
          (eventType, filename) => {
            if (this.closed) return
            if (target.accept && typeof filename === 'string') {
              const name = baseName(filename)
              if (!target.accept(name)) return
            }
            if (eventType === 'rename') this.sawCreated = true
            if (typeof filename === 'string' && this.names.size < 16) {
              this.names.add(filename)
            }
            // SQLite truncates its WAL in place, but last close can delete it. A deleted file
            // watcher never resumes, so drop it and let the next plan reattach it.
            if (eventType === 'rename' && target.file === true) {
              this.closeWatcher(key, watcher)
            }
            this.schedule()
          }
        )
      } catch {
        // The folder may not exist yet (a workspace without sessions, a different profile), or
        // this platform may lack recursive watches. The next update retries; the slow poll covers.
        continue
      }
      watcher.on('error', () => {
        // A watched folder can disappear (worktree removed, profile switched). Drop it and note
        // the change; the next snapshot builds a fresh plan.
        this.closeWatcher(key, watcher)
        this.sawCreated = true
        this.schedule()
      })
      unref(watcher)
      this.watchers.set(key, watcher)
    }
  }

  close(): void {
    this.closed = true
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    for (const [key, watcher] of [...this.watchers]) {
      this.closeWatcher(key, watcher)
    }
  }

  private closeWatcher(key: string, watcher: FSWatcher): void {
    this.watchers.delete(key)
    try {
      watcher.close()
    } catch {
      // Already closed by the runtime.
    }
  }

  private schedule(): void {
    if (this.closed || this.timer !== null) return
    const wait = Math.max(this.debounceMs, this.lastFiredAt + this.minGapMs - Date.now())
    this.timer = setTimeout(() => {
      this.timer = null
      if (this.closed) return
      this.lastFiredAt = Date.now()
      const created = this.sawCreated
      const names = [...this.names]
      this.sawCreated = false
      this.names.clear()
      try {
        this.onBatch({ created, names })
      } catch {
        // A throwing handler must not kill the watcher.
      }
    }, wait)
    unref(this.timer)
  }
}
