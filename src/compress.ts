/**
 * `wzstd/compress` — the encoder: one tuned strategy, a 1 MiB window and an
 * XXH64 checksum on every frame. No levels.
 */
export { Compress, compress, compressStream } from "./compress/index.ts";
export type { ZstdStreamHandler } from "./decompress.ts";
