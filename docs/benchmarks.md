# Benchmarks

Moved out of the README. Re-measure with `pnpm bench:summary` before quoting.

## How it compares

- **vs `fzstd` (pure-JS zstd decoder):** `wzstd` is **parity to ~1.16–1.31×
  faster while verifying XXH64 checksums by default** (`fzstd` skips checksums
  completely, letting single-bit corruption silently return wrong bytes;
  like-for-like with `{ checksum: false }` is ~1.23–1.73× faster). `wzstd` also
  ships streaming (`Decompress` / `decompressStream`), `maxSize` DoS caps,
  RFC 8878 structural hardening, and an encoder — `fzstd` is decode-only.
- **vs `fflate` (pure-JS gzip):** `wzstd/compress` produces **smaller output on
  both corpora** (`0.1500` vs `0.2044` on synthetic — 27% smaller; `0.4054` vs
  `0.4227` on Silesia — 4% smaller) at **~1.04–1.37× `fflate`'s encode speed**.
  On pure-JS decode, `fflate gunzip` is ~1.2× faster (`0.82–0.83×`) because
  CRC32 is a single byte-table lookup in JS while XXH64 emulates 64-bit
  multiplies and zstd decodes three interleaved FSE streams — whereas when
  serving HTTP `Content-Encoding: zstd`, browsers decode zstd natively in C++.
- **vs WASM zstd (`zrip`, `zstd-wasm`):** `wzstd` is **~6.5 KB gzipped** for
  decode-only (or **~15.3 KB gzipped** for encode + decode) with zero `.wasm`
  assets, zero async instantiation, and zero CSP/Worker friction. WASM still
  wins raw bulk throughput (~3–5× faster decode, ~7–10× faster encode).
- **vs `node:zlib` (native C `libzstd` in Node 22.15+):** `wzstd` matches or
  edges out C `zstd -3` on compression ratio (`0.4054` vs `0.4079` on Silesia;
  `0.1500` vs `0.1497` on synthetic), while native C is ~6–14× faster on encode
  and ~2–4× faster on decode. If your code only runs on modern Node, use
  `node:zlib`.

## Numbers

Measured on an **Apple M3, 16 GB RAM, Node 24**, each subject in its own
**isolated Node child process** (`scripts/helpers/isolate.ts`). Absolute MB/s
will differ on your machine; the ratios and the relative columns travel.
`zrip` (Rust → WASM) and `node:zlib` (C libzstd) are **ceilings**, not peers —
they exist to show where native lands, not as a target.

Two corpora, never pooled: the in-repo synthetic set and a pinned
[Silesia](https://sun.aei.polsl.pl/~sdeor/index.php?page=silesia) subset.
**Ratio** is compressed ÷ original (lower is better).

**Encode** — corpus totals for ratio, median MB/s of input across payloads.

| encoder            | synthetic ratio | synthetic MB/s | Silesia ratio | Silesia MB/s |
| ------------------ | --------------: | -------------: | ------------: | -----------: |
| **wzstd**          |      **0.1500** |       **42.5** |    **0.4054** |     **17.3** |
| fflate gzip (JS)   |          0.2044 |           31.0 |        0.4227 |         16.5 |
| `node:zlib` zstd 3 |          0.1497 |          603.8 |        0.4079 |        111.6 |

`wzstd` matches C `zstd -3` on synthetic ratio (`0.1500` vs `0.1497`), edges out
both `fflate` gzip (`0.4227`) and C `zstd -3` (`0.4079`) on Silesia ratio
(`0.4054`), and beats `fflate` gzip on encode speed (1.37× on synthetic, 1.04×
on Silesia). Encode is still ~6–14× slower than native C `libzstd`; that is the
cost of pure JS, not a bug to file.

**Decode** — median MB/s of output from the same `pnpm bench:summary` run (`own`
= wzstd frames, `lvl3` = `node:zlib -3` checksummed frames, `gzip` = `fflate`
gzip of the same payloads). `vs fzstd` and `vs fflate gunzip` are medians of
per-payload ratios, never ratios of medians.

| decoder         | verifies | syn own | syn lvl3 | syn gzip | Sil own | Sil lvl3 | Sil gzip |
| --------------- | -------: | ------: | -------: | -------: | ------: | -------: | -------: |
| **wzstd**       |      yes |   282.8 |    302.8 |        — |   100.4 |    111.8 |        — |
| wzstd streaming |      yes |       — |    244.0 |        — |       — |    113.4 |        — |
| fzstd (JS)      |    never |       — |    282.1 |        — |       — |     98.0 |        — |
| fflate gunzip   |    crc32 |       — |        — |    379.6 |       — |        — |    129.8 |
| zrip (WASM)     |      yes |       — |    736.8 |        — |       — |    546.1 |        — |
| `node:zlib` (C) |      yes |       — |    646.2 |        — |       — |    424.2 |        — |

- **vs `fzstd` (verifying vs unverified):** **1.16×** on synthetic (`bench:summary`)
  / **1.31×** on CLI pipe (`bench:decode`); **~1.02–1.18×** on Silesia (1.23×
  like-for-like with `{ checksum: false }`).
- **vs `fflate gunzip`:** **0.82×** on synthetic, **0.83×** on Silesia (CRC32 in
  JS is a single byte-table lookup; XXH64 emulates 64-bit math).
- **Streaming decode:** **0.81×** of one-shot on synthetic, **~1.0×** on Silesia
  with a real bounded sliding window.

Every number above comes from isolated `pnpm bench:summary` / `pnpm bench:decode`
runs. How they were arrived at — including the declined 1.08× decoder win, the
ratio-of-medians mistake, the `offsetSurcharge` Silesia discovery, and every
matcher lever that was tried and priced — is in
[`experiments.md`](experiments.md).
