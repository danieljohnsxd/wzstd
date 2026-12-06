# wzstd

Zstandard in pure TypeScript. A **~6.5 KB gzipped decoder**, one tuned encoder
(**~8.8 KB gzipped**), streaming both ways, **no native or WASM dependency**,
and **content checksums verified by default**.

```bash
npm install wzstd     # or: pnpm add wzstd
```

ESM only, ES2022, Node ≥ 22. Runs anywhere typed arrays do — Node, Deno, Bun,
Cloudflare Workers, Convex, Supabase edge, browsers. The test suite runs on
Node; nothing in `src/` touches a Node-only API.

## When to use this

Agents: the same guidance, with the rules and error handling, is in
[`skills/zstd/SKILL.md`](skills/zstd/SKILL.md).

- **Decode zstd where there is no native zstd**: Workers, edge runtimes,
  Deno/Bun without a binding, browser code handling `.zst` bytes itself. On
  Node 22.15+ / 23.8+, `node:zlib` has zstd (still marked experimental) and is
  faster.
- **Compress zstd on the fly** (an API response, a log upload) from a runtime
  without native zstd: `compress`, `Compress`, or `compressStream` from
  `wzstd/compress`.
- **Not for build-time static assets.** Precompress those with the native
  `zstd` or `brotli` CLI at a high level; both beat any pure-JS encoder on
  ratio, and nothing is waiting on the request.
- **HTTP `Content-Encoding: zstd`**: browsers decode it natively (Chrome 123+,
  Firefox 126+, Safari 26.3+ on OS 26.3), so wzstd is only needed on the
  serving side, and only where native zstd is missing. `Accept-Encoding` still
  decides — fall back to gzip or brotli when zstd is not offered. RFC 9659
  limits HTTP zstd to an 8 MiB window; `wzstd/compress` uses 1 MiB.
- **gzip instead** when the consumer is old or unknown, or the built-in
  `CompressionStream` is enough — see the sibling
  [wgzip](https://github.com/danieljohnsxd/wgzip). Image uploads (resize,
  re-encode) are [wimages](https://github.com/danieljohnsxd/wimages).

## Design choices

- **One encoder, no knobs.** No `compress(level)`, no 1–22 ladder, and no
  tier choice paralysis. `wzstd/compress` ships a single tuned strategy (17-bit
  4-slot contiguous hash ring, explicit rep probes, incompressible-run skip,
  Huffman literals, custom FSE tables, 1 MiB window) that beats `fflate` gzip
  and C `zstd -3` on Silesia ratio while staying fast enough for on-the-fly use.
- **Safe by default on untrusted input.** Content checksums are verified
  unless you write `checksum: false`. Output is capped at **64 MiB**
  (`maxSize`; `Infinity` opts out). Windows above **128 MiB** — libzstd's own
  default decoder limit — are rejected, with no option to raise it.
- **Fixed limits over knobs.** Window and block limits are constants taken
  from libzstd, not options.
- **Decode-only root.** `import { decompress } from "wzstd"` never loads the
  encoder; encoding lives on `wzstd/compress`.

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

## Use

```ts
import { decompress, decompressStream } from "wzstd";
import { Compress, compress, compressStream } from "wzstd/compress";

const frame = compress(data); // Uint8Array → standard zstd frame
const bytes = decompress(frame); // checksum verified

// Web Streams
response.body?.pipeThrough(decompressStream());
readable.pipeThrough(compressStream());

// Push API (no TransformStream needed)
const enc = new Compress((chunk) => sink(chunk));
enc.push(part);
enc.push(new Uint8Array(0), true); // final
```

### Imports

The root export is **decode-only**, so `import { decompress } from "wzstd"`
never evaluates the encoder.

| Import                   | Exports                                                                      |
| ------------------------ | ---------------------------------------------------------------------------- |
| `wzstd`                  | `decompress`, `Decompress`, `decompressStream`, `ZstdError`, `ZstdErrorCode` |
| `wzstd/decompress`       | Same minus `decompressStream`                                                |
| `wzstd/decompressStream` | `decompressStream`, `ZstdError`, `ZstdErrorCode`                             |
| `wzstd/compress`         | `compress`, `Compress`, `compressStream`                                     |

## API

### Decode

**`decompress(data: Uint8Array, opts?: { out?: Uint8Array; checksum?: boolean; maxSize?: number }): Uint8Array`**

- Decodes **any number of concatenated frames** and joins the output. Skippable
  frames are skipped.
- Frames from zstd levels **−8 through 19** are the exhaustively tested band;
  levels 20–22 decode and are tested too. Frames declaring a window above
  128 MiB (libzstd's default decoder limit; `--long=28` and up) throw
  `WindowSizeTooLarge`. Dictionary frames throw.
- `maxSize` caps the total output, **default 64 MiB**; exceeding it throws
  `OutputTooLarge`, and a declared content size above it throws before
  anything is allocated. Pass `maxSize: Infinity` only for trusted input. It
  must be `Infinity` or a non-negative safe integer (`TypeError` otherwise).
  A zstd frame can expand ~32,000× (10 KB → 300+ MB), so keep a cap on
  anything you did not produce.
- `checksum` **defaults to `true`**. `{}`, `undefined`, and omitting it all
  verify; only an explicit `checksum: false` skips the hash. Turning it off
  disables the hash only — bounds, offsets, window, FSE, and frame-size checks
  never turn off. There is no positional flag: you cannot skip verification
  by accident.
- `out` is a pre-sized output buffer for a **single data frame** (skippable
  frames still allowed). Multi-frame input with `out` throws, because every
  frame writes from offset 0. Omit it and the function allocates.

**`new Decompress(ondata?: (chunk: Uint8Array, final?: boolean) => void, opts?: { checksum?: boolean; maxSize?: number })`**

Push-based streaming decode with a real bounded window. `push(chunk, final?)`;
an empty final push closes the last frame and raises `UnexpectedEOF` if the
input ended mid-frame. Chunks handed to `ondata` are fresh allocations you may
keep. `maxSize` (default 64 MiB) counts everything emitted; the chunk that
would cross it is never emitted.

**`decompressStream(opts?: { checksum?: boolean; maxSize?: number }): TransformStream<Uint8Array, Uint8Array>`**

`Decompress` wrapped in a `TransformStream`. The global is looked up when you
call the factory, not at import time, so the module loads on hosts without it.

**Errors.** Every failure is a `ZstdError` with a numeric `code` from
`ZstdErrorCode`: `InvalidData`, `WindowSizeTooLarge`, `InvalidBlockType`,
`FSEAccuracyTooHigh`, `DistanceTooFarBack`, `UnexpectedEOF`,
`ChecksumMismatch`, `OutputTooLarge`. Invalid options throw `TypeError`. Corrupt or truncated input never escapes as any other
exception type and never returns wrong bytes — `tests/unguarded_reads_test.ts`
sweeps every byte flip and every truncation of every fixture, and `pnpm fuzz`
does the same on random inputs against `node:zlib`.

### Encode

| Function                        | Role                                                                 | Window |
| ------------------------------- | -------------------------------------------------------------------- | ------ |
| `compress(data)`                | One-shot; writes FCS + XXH64 checksum; Huffman + custom FSE          | 1 MiB  |
| `Compress` / `compressStream()` | Streaming; omits FCS, emits 128 KiB blocks as they fill, checksummed | 1 MiB  |

There is no `compress(level)` and no tier ladder. One-shot frames carry the
content size and a checksum; streaming frames carry an explicit 1 MiB window
and a checksum without content size. Output is a standard zstd frame with no
dictionary (single-segment up to 1 MiB, explicit window descriptor above it);
`zstd`, `node:zlib`, and every other conforming decoder reads it.

**Not supported:** dictionaries.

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
[`docs/experiments.md`](docs/experiments.md).

## Development

```bash
pnpm install
pnpm check                # oxfmt + oxlint (type-aware)
pnpm test                 # hermetic: synthetic fixtures, three oracles
pnpm test --extra         # + your own corpus in extra-bench-data/
pnpm fuzz                 # seeded differential fuzz vs node:zlib
pnpm bench:summary        # encode then decode, the quotable table
pnpm build
```

Tests are differential against three independent decoders — `zrip` (WASM),
the host `zstd` CLI, and `node:zlib` — in both directions. See
[`tests/README.md`](tests/README.md) and [`AGENTS.md`](AGENTS.md) for the
conventions.

## Maintenance

wzstd is maintained by one person. The encoder stays frozen at its single
sweet-spot strategy unless a measured change moves the ledger.

## Credit

The decoder began as a study of [fzstd](https://github.com/101arrowz/fzstd) by
Arjun Barrett — the table layouts and the bit-reader shape are his idea, and
his copyright notice stays in [`LICENSE`](LICENSE). fzstd does not verify
content checksums and does little structural validation of hostile input;
wzstd adds both (bounds-guarded reads of untrusted data, checksum verification
on by default, a bounded streaming window, RFC 8878 block/bitstream/FSE
hardening), plus the encoder, the streams, and the test and bench harnesses,
which are original. Security reports: see [`SECURITY.md`](SECURITY.md). Changes:
[`CHANGELOG.md`](CHANGELOG.md).

MIT.
