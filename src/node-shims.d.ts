/**
 * The few Node built-ins this plugin uses. Orca's plugin typings target the
 * panel/worker API and deliberately do not pull in @types/node, so these small
 * ambient modules keep `tsc` useful without adding a dependency.
 */

declare module 'node:fs' {
  export interface Stats {
    isDirectory(): boolean
    isFile(): boolean
    size: number
    mtimeMs: number
  }
  export interface Dirent {
    name: string
    isDirectory(): boolean
    isFile(): boolean
  }
  export function readdirSync(path: string): string[]
  export function readdirSync(path: string, options: { withFileTypes: true }): Dirent[]
  export function statSync(path: string): Stats
  export function existsSync(path: string): boolean
  export function realpathSync(path: string): string
  export function openSync(path: string, flags: string): number
  export function readSync(
    fd: number,
    buffer: Uint8Array,
    offset?: number | null,
    length?: number,
    position?: number | null
  ): number
  export function closeSync(fd: number): void
  export function readFileSync(path: string): Uint8Array
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function writeFileSync(path: string, data: string | Uint8Array): void
  export function renameSync(oldPath: string, newPath: string): void
  export function mkdtempSync(prefix: string): string
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
  export interface FSWatcher {
    close(): void
    on(event: 'error', listener: (error: Error) => void): FSWatcher
    unref?(): void
  }
  export function watch(
    path: string,
    options: { persistent?: boolean; recursive?: boolean },
    listener: (eventType: 'rename' | 'change', filename: string | null) => void
  ): FSWatcher
}

declare module 'node:path' {
  export const sep: string
  export function join(...parts: string[]): string
  export function resolve(...parts: string[]): string
  export function dirname(path: string): string
  export function basename(path: string, suffix?: string): string
  export function isAbsolute(path: string): boolean
  export function relative(from: string, to: string): string
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

/**
 * `process` is a Node global, not a module. Only the fields this plugin reads are typed;
 * `getBuiltinModule` is looked up through a cast so older runtimes can be probed safely.
 */
declare const process: {
  platform: string
  env: Record<string, string | undefined>
}

declare module 'node:zlib' {
  export const zstdDecompressSync: ((data: Uint8Array) => Uint8Array) | undefined
  export const zstdCompressSync: ((data: Uint8Array) => Uint8Array) | undefined
}
