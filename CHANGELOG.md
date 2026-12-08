# Changelog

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
