/**
 * wzstd — pure TypeScript Zstandard codec (ES2022 ESM).
 *
 * The root export is the whole codec. Bundlers drop whichever half you don't
 * import; the subpaths load one side only, for unbundled code:
 * - `wzstd/compress` — {@link compress} / {@link Compress} / {@link compressStream}
 * - `wzstd/decompress` — {@link decompress} / {@link Decompress}
 * - `wzstd/decompressStream` — {@link decompressStream}
 *
 * Decode handles −8…19 frames; ultra 20–22 decodes too.
 */

export { Compress, compress, compressStream } from "./compress/index.ts";

export {
  Decompress,
  decompress,
  type ZstdDecodeOptions,
  ZstdError,
  ZstdErrorCode,
  type ZstdErrorCodeValue,
  type ZstdStreamHandler,
} from "./decompress.ts";

export { decompressStream } from "./stream.ts";
