# Changelog

## 0.3.0

- **The root export is the whole codec.** `import { compress, decompress }
  from "wzstd"` now works; `compress`, `Compress` and `compressStream` joined
  the decoder on the root. Bundlers (esbuild, Rollup, Rolldown, Vite, Wrangler,
  Convex) tree-shake the half you don't import, so bundled sizes are
  unchanged. The `wzstd/compress`, `wzstd/decompress` and
  `wzstd/decompressStream` subpaths stay, for unbundled code that wants to
  load one side only.
- CI audits workflows with wactions 0.2.0.

## 0.2.0

- **The default `maxSize` is now 32 MiB** (was 64 MiB) on `decompress`,
  `Decompress` and `decompressStream`. A bomb stopped at the cap peaks near
  1.5× it during one-shot decode, which ran a 64 MiB Convex isolate out of
  memory before the old cap could throw. Pass `maxSize` to restore the old
  limit, or decode large trusted payloads with `decompressStream`, whose
  memory is bounded by the window rather than the output.
- One-shot decode of a frame without a content size no longer copies into a
  second cap-sized buffer on the way to `OutputTooLarge`: a bomb now peaks at
  1.5× `maxSize` (48 MiB at the default) instead of 2×.

## 0.1.1

No code changes. First release published from CI through npm trusted
publishing, so it carries provenance.

## 0.1.0

Initial public release.

- `compress`, `Compress`, and `compressStream` on the single `wzstd/compress`
  subpath (1 MiB window, XXH64 checksum, Huffman literals, custom FSE tables;
  no tier/level ladder).
- `decompress`, `Decompress`, `decompressStream` on the root `wzstd` export,
  `wzstd/decompress`, and `wzstd/decompressStream`. Frames from zstd levels
  −8 through 19 are in the tested band; 20–22 decode as well.
- Content checksums are verified by default; only `{ checksum: false }` skips.
- Decode output is capped by `maxSize` (default 64 MiB, `Infinity` opts out,
  `OutputTooLarge` when exceeded) on `decompress`, `Decompress` and
  `decompressStream`. Windows above 128 MiB (libzstd's default limit) throw
  `WindowSizeTooLarge`. Sequences are bounds-checked as they execute, so a
  hostile block cannot burn CPU past its 128 KiB output.
- The npm package ships no sourcemaps.
- The root `wzstd` export is **decode-only**. The encoder is imported from
  `wzstd/compress`.

Development:

- `pnpm fuzz` — seeded randomized differential fuzz against `node:zlib`
  (`--iters`, `--seed`, `--start` to replay).
- `@paddor/zrip` is declared as an `npm:@jsr/…` alias with the jsr registry in
  `.npmrc`, so plain `npm install` works for contributors (no `jsr:` protocol).
- Minimal CI (`pnpm check` + `pnpm test` on Node 24) and a tag-triggered
  release workflow that publishes with npm provenance.
