# HANDOFF

Current product orientation. Absolute MB/s is machine-local — re-run benches.
A/B history lives in `docs/experiments.md`.

## Product

| Export                                           | Role                                                                                                                                                                   |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compress` (`wzstd/compress`)                    | One-shot sweet-spot encoder. FCS + checksum. 17-bit 4-slot newest-first rows, explicit rep probes, skip-shift 8, edge-only insert (>16 B), Huffman + custom FSE, 1 MiB |
| `Compress` / `compressStream` (`wzstd/compress`) | Streaming encoder. No FCS, explicit 1 MiB window, checksum. Real 128 KiB blocks, lazy amortized compaction (in-place hash reset)                                       |
| `decompress` / `Decompress` / `decompressStream` | Verify checksums **by default**; only `{ checksum: false }` skips the hash. Output capped at 64 MiB (`maxSize`); windows above 128 MiB rejected                        |

Public names only — no tier exports (`compressFast`/`compressStrong`/`compressUltra`), no `compressL1`/`compressL3` aliases, no `compress(level)` knob.

Subpaths are the isolation: `wzstd/compress`, `wzstd/decompress`, `wzstd/decompressStream`. The root (`wzstd`, `src/index.ts`) is **decode-only**: `decompress` / `Decompress` / `ZstdError` / `ZstdErrorCode` plus `decompressStream`. Error types ship with every decode entry. There is no barrel that re-exports the encoder; `tests/compress_test.ts` pins the root's export list.

One-shot `compress` always writes FCS. Streaming `Compress` / `compressStream` writes the pipe shape (no FCS). Both always write the XXH64 digest. A stream that buffers until flush is not a stream.

Encode is judged against **fflate gzip** (pure-JS peer) and **C zstd** (`node:zlib -3` for ratio and as a speed ceiling). Decode is judged against **fzstd** (`vs-fz`, we verify) with **zrip** / `node:zlib` as native ceilings.

## Standing numbers

Isolated `bench:encode` / `bench:summary` / `bench:decode` on the main set. Quote
**ratios** and **vs-fz / vs-fflate**, not absolute MB/s, on another machine.

**Encode — in-repo synthetic (78 payloads, 141 MB)**

| encoder      |      ratio |     saved |     MB/s |  vs wzstd |
| ------------ | ---------: | --------: | -------: | --------: |
| **wzstd**    | **0.1500** | **85.0%** | **42.5** | **1.00×** |
| fflate gzip  |     0.2044 |     79.6% |     31.0 |     0.73× |
| node:zlib -3 |     0.1497 |     85.0% |    603.8 |    14.21× |

**Encode — Silesia subset (4 pinned files, 34.1 MB)**

| encoder      |      ratio |     saved |     MB/s |  vs wzstd | worst payload    |
| ------------ | ---------: | --------: | -------: | --------: | ---------------- |
| **wzstd**    | **0.4054** | **59.5%** | **17.3** | **1.00×** | **0.6660 x-ray** |
| fflate gzip  |     0.4227 |     57.7% |     16.5 |     0.96× | 0.7039 x-ray     |
| node:zlib -3 |     0.4079 |     59.2% |    111.6 |     6.46× | 0.7180 x-ray     |

`wzstd` matches C `node:zlib -3` on synthetic ratio, beats both `fflate gzip` and
C `node:zlib -3` on Silesia ratio, and beats `fflate gzip` on encode speed.

**Decode** — `bench:summary` (same run, MB/s of output). `vs-fz` and `vs-gunzip`
are medians of per-payload ratios, never ratios of medians.

| decoder         | verifies | syn own | syn lvl3 | syn gzip | Sil own | Sil lvl3 | Sil gzip |
| --------------- | -------: | ------: | -------: | -------: | ------: | -------: | -------: |
| **wzstd**       |      yes |   282.8 |    302.8 |        — |   100.4 |    111.8 |        — |
| wzstd streaming |      yes |       — |    244.0 |        — |       — |    113.4 |        — |
| fzstd           |    never |       — |    282.1 |        — |       — |     98.0 |        — |
| fflate gunzip   |    crc32 |       — |        — |    379.6 |       — |        — |    129.8 |
| zrip (WASM)     |      yes |       — |    736.8 |        — |       — |    546.1 |        — |
| node:zlib (C)   |      yes |       — |    646.2 |        — |       — |    424.2 |        — |

- `vs-fz` (we verify; fzstd never hashes): **1.16×** synthetic (`1.31×` CLI pipe),
  **~1.02–1.18×** Silesia (`nv/fz` like-for-like **1.23×** Silesia / **1.73×** synthetic).
- `vs fflate gunzip` (`wzstd own / fflate`): **0.82×** synthetic, **0.83×** Silesia.

## Do not reopen

These are priced, not open tradeoffs. Conditions to revisit live in the ledger.

- **Re-adding tier exports (`compressFast` / `compressStrong` / `compressUltra`) or `compress(level)`.** The single sweet-spot strategy beats old Fast on speed/ratio and beats old Strong by −16.5% size and >3× relative speed on Silesia.
- **Restoring `offsetSurcharge16 > 0`.** The old surcharge (`72` from code 3) caused the Silesia ratio cliff (0.4853 vs 0.4054) by rejecting ~97% of long Silesia matches.
- **Even-stride entropy sampling (`estimateLiteralBits16` step = 4).** Silently regresses 16-bit binary files like `x-ray` (`0.6660 → 0.6738`) by missing alternating bytes.
- **Long-hash, binary tree, optimal parse, window > 1 MiB.** Already too expensive for pure JS; 1 MiB stays within RFC 9659's 8 MiB HTTP limit.
- **Decoder load-side reshapes** — packed tables, bit accumulator, `dhu` pairing, r32 word cache, overlapping-chunk `copyWithin`, distance-1 `fill`, skip-zero extra-bit loads. Work-removed pays; work-traded and per-sequence branches do not.
- **A compress `TransformStream` that buffers until flush, or per-block streaming compaction.** `Compress` emits 128 KiB blocks as they fill and compacts lazily only when the 2 MiB buffer fills, reusing its hash table in place.

## Commands

```bash
pnpm check
pnpm test                 # synthetic only (hermetic)
pnpm test --extra         # + extra corpus if present
pnpm fuzz --iters 2000    # seeded differential fuzz vs node:zlib; --seed/--start replay
pnpm bench:encode                     # wzstd vs fflate gzip + node:zlib -3
pnpm bench:encode --silesia-only
pnpm bench:encode --peers             # + zrip -3 (WASM encode ceiling)
pnpm bench:decode
pnpm bench:ab-decode --silesia-only   # cached frames; rebuild dist between variants
pnpm bench:summary                    # sharp summary: encode then decode
pnpm bench:summary --silesia-only     # ~40 s full encode + decode on Silesia
pnpm bench:check
pnpm build
```

Main set is in-repo synthetic + pinned Silesia, **never pooled**. Quote sections
by name. `--extra` is your data. Re-check both corpus halves after any matcher
change; synthetic alone hid the Silesia ratio hole.

## Still true

- Decoder: correct → durable → performant.
- Checksums verify by default; only `{ checksum: false }` skips the hash.
- `vs-fz` = median of per-payload ratios while we verify.
- Isolated benches (`scripts/helpers/isolate.ts`, `TARGET_MS = 50, TRIALS = 3`) for any peer speed claim.
- Extra corpus is opt-in. Never pool corpora.
- Streaming `Compress` is real (128 KiB blocks as they fill, lazy amortized compaction).
- oxlint / oxfmt are the `--init` defaults (spaces, printWidth 100) plus `typeAware` / `typeCheck`. Do not re-add house style or extra recommended rules.

## Where to look

| Topic                        | Source                                                |
| ---------------------------- | ----------------------------------------------------- |
| Product claims / conventions | `AGENTS.md`, `README.md`                              |
| Fuzz harness                 | `scripts/fuzz.ts`                                     |
| Package `exports` / entries  | `package.json`, `tsdown.config.ts`, `src/index.ts`    |
| Experiment ledger            | `docs/experiments.md` (end: Current product snapshot) |
| Encoder + `Compress` stream  | `src/compress/index.ts`                               |
| Block / FSE / Huffman pack   | `src/compress/{block,fse,fse-tables,huffman}.ts`      |
| Decoder + `Decompress`       | `src/decompress.ts`                                   |
| Decode stream adapter        | `src/stream.ts`                                       |
| Decode A/B                   | `scripts/ab_decode.ts`                                |
| Silesia pins                 | `scripts/helpers/silesia.ts`                          |
| Encode roster                | `scripts/helpers/encoders.ts`                         |
