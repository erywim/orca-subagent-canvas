/** The subset of fzstd 0.1.1 this plugin uses. MIT; see fzstd.LICENSE.txt. */
export declare function decompress(data: Uint8Array): Uint8Array
export declare class Decompress {
  constructor(ondata?: (data: Uint8Array) => void)
  push(chunk: Uint8Array, final?: boolean): void
}
