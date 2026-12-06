# wzstd: context and rationale

Background for the rules in `../SKILL.md`. Sources are the repo's own records
(`README.md`, `AGENTS.md`, `HANDOFF.md`, `docs/experiments.md`) unless a link is
given.

## Platform facts

- **Browsers decode `Content-Encoding: zstd` natively**: Chrome 123+, Firefox
  126+, and Safari 26.3+ (February 2026; tied to the OS 26.3 networking stack,
  so older macOS / iOS with that Safari do not get it — caniuse marks it
  partial). Sources: [9to5mac, Safari 26.3](https://9to5mac.com/2026/02/11/safari-26-3-includes-welcome-improvements-for-users-and-developers-heres-whats-new/).
  `Accept-Encoding` negotiation is still the switch; never send zstd unasked.
- **`DecompressionStream` / `CompressionStream` do not support zstd** on any
  runtime (gzip, deflate, deflate-raw only). That gap is why this package
  exists for Workers, edge and browser code.
- **`node:zlib` has zstd from Node 22.15.0 / 23.8.0**, Stability 1
  (Experimental) in the Node docs. Native C libzstd: ~8–10× faster encode and
  ~4–5× faster decode than wzstd. Prefer it whenever the code only runs on Node.
- **RFC 9659** (Window Sizing for Zstandard Content Encoding) limits HTTP zstd
  to an 8 MiB window. `wzstd/compress` declares 1 MiB, so its output is safe
  as `Content-Encoding`.
- libzstd's default decoder window limit is 2^27 = 128 MiB
  (`ZSTD_WINDOWLOG_LIMIT_DEFAULT`); `zstd -d` and `node:zlib` reject larger
  windows unless told otherwise. wzstd uses the same fixed limit.

## Why one encoder, not levels or tiers

`wzstd` previously shipped three separate tiers (`compressFast`, `compressStrong`,
`compressUltra`). Hill-climbing uncovered a single sweet-spot strategy (17-bit
4-slot newest-first row table, explicit rep probes, incompressible-run skip,
edge-only match insertion for `len > 16`, zero offset surcharge, Huffman
literals, custom FSE sequence tables, 1 MiB window) that strictly outperforms
the old tiers:

- **In-repo synthetic (141 MB):** ratio **0.1500** (matching C `zstd -3`'s
  0.1497 and beating `fflate` gzip's 0.2044) at ~1.6× `fflate` speed.
- **Silesia subset (34 MB):** ratio **0.4054** (beating both `fflate` gzip's
  0.4227 and C `zstd -3`'s 0.4079) at parity with `fflate` speed.

Because one strategy hits both ratio and speed without trade-offs, exposing a
1–22 level ladder or multiple tier exports would only add bundle and API
complexity.

Numbers are Apple M3, Node 24, isolated child processes (`pnpm bench:summary`).
Absolute MB/s is machine-local; the ratios and peer multiples travel.

## Why the safety defaults

- **Checksums verified by default.** Over 400 single-bit flips, structural
  checks alone caught 210 and returned wrong bytes for 190; with the XXH64
  digest, 400 and 0. Cost: ~1.12–1.24× of decode. Only `checksum: false` skips
  it — there is no positional flag, so it cannot be skipped by accident.
  Structural validation never turns off.
- **`maxSize` 64 MiB.** A zstd RLE block regenerates 128 KiB from 4 bytes:
  a 10 KB input decoded to 327 MB before the cap existed. The cap counts every
  frame together and applies to one-shot, push and Web Streams decode alike.
  Same option name and default as the sibling `wgzip`.
- **Per-sequence bounds & RFC 8878 hardening.** Each sequence is bounds-checked
  before executing, compressed blocks enforce `bt <= ebt` and exact bitstream
  consumption, `Decompress.push` loops iteratively over concatenated frames (no
  call-stack overflow on 25k skippable frames), and `rhu` caps weight counts
  inside the FSE loop and validates `mb <= 11` before allocation (blocking a
  17-byte single-symbol FSE weight-table infinite loop).
- **No allocation from header fields alone.** The declared window is honoured
  as data arrives (a 27-byte frame once reserved 129 MiB); a declared content
  size is preallocated only up to `maxSize` and what the input could produce.
- **Runtime `Uint8Array` checks.** Passing strings, `ArrayBuffer`, or other
  non-`Uint8Array` inputs throws `TypeError` instead of silently producing
  corrupt frames or confusing errors.
- **Fixed limits, not knobs.** Window and block limits come from libzstd so
  that wzstd accepts and rejects the same frames native tools do.

## Size and shape

- Decoder: ~6.5 KB gzipped (`wzstd` root or `wzstd/decompress` + `xxh64` chunk);
  encoder (`wzstd/compress`): ~8.8 KB gzipped (~15 KB gzipped for both). WASM
  zstd ports are hundreds of KB.
- The root export is decode-only; encoding lives exclusively on `wzstd/compress`.
- Streaming `Compress` / `compressStream` emits 128 KiB blocks as input arrives
  (never buffers until flush), compacts lazily only when the 2 MiB buffer fills,
  omits the content size, and always carries a checksum.
- Decode is 1.13–1.31× fzstd (the pure-JS decoder it derives from) while
  verifying checksums fzstd never checks.

## Tried and rejected (see `docs/experiments.md`)

- Combined `compress(level)` or multi-tier exports (`compressFast`,
  `compressStrong`, `compressUltra`): superseded by the single sweet-spot
  encoder.
- Windows above 1 MiB, long-hash, binary tree, optimal parse: measured, too
  expensive for the ratio they bought.
- Dictionaries: not supported in either direction (decoder fails closed with an
  explicit `ZstdError` message).
