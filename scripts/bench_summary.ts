/**
 * One summary of where wzstd stands against every peer, on both sides.
 *
 * Three benches, one question each: `bench_encode` and `bench_decode` are for
 * iterating on one side without paying for the other, and this one exists to be
 * *quotable* — both sides, every implementation, speed and ratio in one place.
 * `bench_compress` and `bench_throughput` were deleted rather than fixed: both
 * compared wzstd against zrip inside one process, which is the measurement
 * defect `helpers/isolate.ts` exists to prevent, and everything they reported is
 * here.
 *
 * **Who is a peer and who is a ceiling.** Only fzstd is a like-for-like
 * comparison — pure JS, no native code, and the implementation `src/decompress.ts`
 * derives from. zrip is Rust → WebAssembly and `node:zlib` is the C libzstd
 * in-process; both are ceilings, and both are useful precisely because they say
 * how much of the gap is language and how much is us.
 *
 * **Checksums are not free and not uniform.** Every row here except fzstd
 * verifies the frame content checksum by default. fzstd never does — it skips
 * the four bytes without hashing them. The `wzstd (checksum off)` row is the
 * like-for-like pair with fzstd; the verifying `wzstd` row is the default claim
 * and is strictly more work. Do **not** form a `vs-fz` ratio from this table —
 * that number lives in `bench:decode` (see the decode-table footer).
 *
 * **Level notation.** A bare minus is ambiguous — `zstd -19` is *level 19* while
 * `zstd --fast=8` is *level −8*. Positive levels are written `lvl3` / `lvl19`;
 * the negative band keeps its CLI spelling, `fast8`.
 *
 * Ratio is measured on **whole payloads** — a byte prefix changes what a codec
 * can find and makes the number a fiction. Throughput is a per-byte rate, so it
 * may use a cap.
 *
 * **Every timed row runs in its own process** (`helpers/isolate.ts`). This table
 * exists to be compared across implementations, which is exactly the thing a
 * shared process corrupts — it once put a no-verify decode row above the
 * verifying one on all four frame shapes. The parent builds frames and computes
 * ratios (both deterministic, and unaffected); it times nothing.
 *
 *   pnpm bench:summary                # main set (synthetic + silesia), 4 MB cap
 *   pnpm bench:summary --extra        # + your data
 *   pnpm bench:summary --extra-only 1000000
 *
 * **Order: encode, then decode.** Encode does not need peer frames; decode does
 * (and building lvl19 is most of the pre-decode wall clock). Encoder work used
 * to sit last, so a long decode matrix delayed the numbers people came for.
 * For encode-only iteration prefer `pnpm bench:encode`.
 */
import { gzipSync } from "fflate";
import { compress } from "../dist/compress.js";
import { hasNodeZstd, nodeZstdCompress } from "../tests/helpers/node_zstd.ts";
import { ensureZrip } from "../tests/helpers/zrip_init.ts";
import { hasZstdCli, zstdCompress } from "../tests/helpers/zstd_cli.ts";
import { MAIN_CORPUS_NOTE, selectCorpora } from "./helpers/corpora.ts";
import { ENCODER_OPTIONS, encoderGroup, encoderList } from "./helpers/encoders.ts";
import { createIsolate, num, type SubjectId } from "./helpers/isolate.ts";
import { createProgress } from "./helpers/progress.ts";

/** `--peers` adds host gzip / zrip / fast8 encode rows; `--lvl19` adds C -19. */
const { cap: CAP, corpora, mainOnly, values } = selectCorpora(ENCODER_OPTIONS);
const WANT_PEERS = values["peers"] === true;

const median = (v: Array<number>): number => {
  // oxlint-disable-next-line unicorn/no-array-sort -- filter() already copied
  const s = v.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return s[s.length >> 1] ?? Number.NaN;
};

let zripCompress: ((d: Uint8Array, level: number) => Uint8Array) | undefined;
if (WANT_PEERS) {
  await ensureZrip();
  ({ compress: zripCompress } = await import("@paddor/zrip"));
}
const cli = hasZstdCli();
const nodeZstd = hasNodeZstd();
if (!cli) console.log("(host zstd CLI absent — CLI-produced frames skipped)");
if (!nodeZstd) console.log("(node:zlib zstd absent — those columns skipped)");

// Corpus selection, the flags and the never-pool rule live in `helpers/corpora`.
if (mainOnly) {
  console.log("(main set: in-repo synthetic + silesia subset — --extra for your data)");
}

// ---------------------------------------------------------------- decode ----

const libzstd = (d: Uint8Array, level: number): Uint8Array | undefined => {
  // `checksum: true` so every frame carries a digest to verify.
  if (nodeZstd) return nodeZstdCompress(d, level, true);
  return cli ? zstdCompress(d, level) : undefined;
};

/** Summary focuses on own + lvl3 (+ gzip for fflate gunzip); full 4-shape sweep lives in `bench:decode`. */
const FRAMES: Array<[string, (d: Uint8Array) => Uint8Array | undefined]> = [
  ["own", (d) => compress(d)],
  ["lvl3", (d) => libzstd(d, 3)],
  ["gzip", (d) => gzipSync(d)],
];

type DecodePick = "own+lvl3" | "lvl3" | "gzip";

/**
 * Decode rows: pure-JS peers first (zstd + gzip), then native ceilings.
 * Cross-decoder zstd comparisons live on `lvl3`; `fflate gunzip` decodes the
 * gzip-compressed copy of the exact same payload so pure-JS zstd vs gzip
 * decode throughput compares apples-to-apples in output MB/s.
 */
const DECODERS: Array<[label: string, verifies: string, subject: SubjectId, pick: DecodePick]> = [
  ["wzstd", "yes", "wzstd", "own+lvl3"],
  ["wzstd streaming", "yes", "wzstd-stream", "lvl3"],
  ["fzstd", "never", "fzstd", "lvl3"],
  ["fflate gunzip", "crc32", "fflate-gunzip", "gzip"],
  ["zrip (Rust→WASM)", "yes", "zrip", "lvl3"],
  ...(nodeZstd
    ? ([["node:zlib (C)", "yes", "node-zlib", "lvl3"]] as Array<
        [string, string, SubjectId, DecodePick]
      >)
    : []),
];

// ---------------------------------------------------------------- encode ----

const ENCODERS = encoderList({
  peers: WANT_PEERS,
  lvl19: values["lvl19"] === true,
  ...(zripCompress === undefined ? {} : { zripCompress }),
});
if (!WANT_PEERS) {
  console.log("(sharp mode: wzstd vs fflate gzip + node:zlib -3; --peers to add zrip -3)");
}
if (values["lvl19"] !== true) {
  console.log("(node:zlib -19 encode skipped — --lvl19 to include)");
}

const iso = createIsolate();

for (const { label, payloads } of corpora) {
  const whole = payloads.filter((p) => p.data.length > 0);
  const capped = whole.map((p) => ({
    name: p.name,
    data: p.data.length > CAP ? p.data.subarray(0, CAP) : p.data,
  }));
  const srcBytes = whole.reduce((s, p) => s + p.data.length, 0);

  console.log(
    `\n${"=".repeat(72)}\n== ${label} — ${whole.length} payloads, ${srcBytes} B\n${"=".repeat(72)}`,
  );

  // Encode first, then decode. Encode does not need peer frames; decode does
  // (and building lvl19 frames is most of the pre-decode wall clock). Printer
  // order matches so a partial run still answers "how is Fast/Strong?".
  const steps = ENCODERS.length + FRAMES.length + DECODERS.length;
  const progress = createProgress(steps);

  // Measure everything before printing: the `vs Strong` column needs L3's rate,
  // and Fast is reported above it.
  const stagedPayloads = iso.stage(capped.map((p) => ({ data: p.data, bytes: p.data.length })));
  const encodeRows: Array<[string, number, number]> = [];
  for (const [eLabel, subject, fn] of ENCODERS) {
    // Ratio is over whole payloads and stays here — it is a byte count, not a
    // measurement. Speed is over the capped copies, in the child.
    let src = 0;
    let out = 0;
    for (const p of whole) {
      src += p.data.length;
      out += fn(p.data).length;
    }
    const speed = median(iso.measure(subject, stagedPayloads));
    encodeRows.push([eLabel, out / src, speed]);
    progress.tick(`encode ${eLabel}`);
  }

  console.log(`\n=== Encode — corpus totals for ratio, median MB/s for speed ===\n`);
  console.log(
    "encoder".padEnd(20) +
      "ratio".padStart(8) +
      "saved".padStart(9) +
      "MB/s in".padStart(10) +
      "vs wzstd".padStart(9),
  );
  const wzRate = encodeRows.find(([l]) => l === "wzstd")?.[2] ?? Number.NaN;
  let lastEncodeGroup = "";
  for (const [eLabel, ratio, speed] of encodeRows) {
    const group = encoderGroup(eLabel);
    if (group !== lastEncodeGroup) {
      console.log(`  --- ${group} ---`);
      lastEncodeGroup = group;
    }
    const vsWz =
      Number.isFinite(speed) && Number.isFinite(wzRate) && wzRate !== 0
        ? `${(speed / wzRate).toFixed(2)}x`
        : "—";
    console.log(
      eLabel.padEnd(20) +
        ratio.toFixed(4).padStart(8) +
        `${((1 - ratio) * 100).toFixed(1)}%`.padStart(9) +
        num(speed, 10) +
        vsWz.padStart(9),
    );
  }

  /**
   * Build every frame **once**. Generating them inside the decoder loop
   * rebuilt the identical frame for each decoder — six times over, `zstd -19`
   * included — which was most of the wall clock and bought nothing.
   */
  const built: Array<Array<{ frame: Uint8Array; out: number }>> = [];
  for (const [shape, make] of FRAMES) {
    const frames: Array<{ frame: Uint8Array; out: number }> = [];
    for (const p of capped) {
      const f = make(p.data);
      if (f) frames.push({ frame: f, out: p.data.length });
    }
    built.push(frames);
    progress.tick(`frames ${shape} (${frames.length})`);
  }

  /**
   * Stage every shape's frames once, then hand the same file to each decoder's
   * child. Frames are built by this process and only *read* by the children, so
   * nothing about who decodes them changes what they contain.
   */
  const stagedFrames = iso.stage(
    built.flat().map(({ frame, out }) => ({ data: frame, bytes: out })),
  );
  const shapeCounts = built.map((frames) => frames.length);
  const ownCount = shapeCounts[0] ?? 0;
  const lvl3Count = shapeCounts[1] ?? 0;
  const gzipCount = shapeCounts[2] ?? 0;
  const ownAndLvl3Picks = Array.from({ length: ownCount + lvl3Count }, (_, i) => i);
  const lvl3Picks = Array.from({ length: lvl3Count }, (_, i) => ownCount + i);
  const gzipPicks = Array.from({ length: gzipCount }, (_, i) => ownCount + lvl3Count + i);

  const decodeRows: Array<[string, string, Array<number>]> = [];
  let wzOwnRates: Array<number> = [];
  let wzLvl3Rates: Array<number> = [];
  let fzLvl3Rates: Array<number> = [];
  let fflateGzipRates: Array<number> = [];
  for (const [dLabel, verifies, subject, pick] of DECODERS) {
    if (pick === "lvl3") {
      const rates = iso.measure(subject, stagedFrames, lvl3Picks);
      if (subject === "fzstd") fzLvl3Rates = rates;
      decodeRows.push([dLabel, verifies, [Number.NaN, median(rates), Number.NaN]]);
    } else if (pick === "gzip") {
      const rates = iso.measure(subject, stagedFrames, gzipPicks);
      fflateGzipRates = rates;
      decodeRows.push([dLabel, verifies, [Number.NaN, Number.NaN, median(rates)]]);
    } else {
      const rates = iso.measure(subject, stagedFrames, ownAndLvl3Picks);
      const ownSlice = rates.slice(0, ownCount);
      const lvl3Slice = rates.slice(ownCount, ownCount + lvl3Count);
      if (subject === "wzstd") {
        wzOwnRates = ownSlice;
        wzLvl3Rates = lvl3Slice;
      }
      decodeRows.push([dLabel, verifies, [median(ownSlice), median(lvl3Slice), Number.NaN]]);
    }
    progress.tick(`decode ${dLabel}`);
  }
  const vsFz = median(
    wzLvl3Rates.map((w, i) => {
      const f = fzLvl3Rates[i] ?? Number.NaN;
      return Number.isFinite(w) && Number.isFinite(f) && f !== 0 ? w / f : Number.NaN;
    }),
  );
  const vsGunzip = median(
    wzOwnRates.map((w, i) => {
      const g = fflateGzipRates[i] ?? Number.NaN;
      return Number.isFinite(w) && Number.isFinite(g) && g !== 0 ? w / g : Number.NaN;
    }),
  );

  console.log(`\n=== Decode — MB/s of output, median of ${capped.length} payloads ===`);
  console.log("  rows = decoder · columns = who produced the frame (not different decoders)");
  console.log(
    "\n" +
      "decoder".padEnd(20) +
      "verifies".padStart(9) +
      FRAMES.map(([h]) => h.padStart(10)).join(""),
  );
  // Pure-JS rows first (product claim), then ceilings — DECODERS is ordered
  // that way; the group rule just makes the break visible.
  let lastGroup = "";
  for (let i = 0; i < decodeRows.length; i++) {
    const row = decodeRows[i];
    if (row === undefined) continue;
    const [dLabel, verifies, vals] = row;
    const subject = DECODERS[i]?.[2];
    const group = subject === "zrip" || subject === "node-zlib" ? "ceilings" : "pure JS";
    if (group !== lastGroup) {
      console.log(`  --- ${group} ---`);
      lastGroup = group;
    }
    console.log(dLabel.padEnd(20) + verifies.padStart(9) + vals.map((v) => num(v, 10)).join(""));
  }
  if (Number.isFinite(vsFz)) {
    console.log(
      `\n  vs-fz on lvl3 (median of per-payload ratios, wzstd verifies): ${vsFz.toFixed(2)}x`,
    );
  }
  if (Number.isFinite(vsGunzip)) {
    console.log(
      `  vs fflate gunzip (median of per-payload ratios, wzstd own / fflate): ${vsGunzip.toFixed(2)}x`,
    );
  }
  console.log(
    "\n  Full 4-shape + checksum-cost breakdown: `pnpm bench:decode`.\n" +
      (nodeZstd
        ? "  Frames here are node:zlib with FCS + digest; `bench:decode` uses CLI pipe (no FCS).\n"
        : cli
          ? "  Frames here fell back to host CLI (no FCS) — same path as bench:decode.\n"
          : "  No node:zlib and no host CLI — only own frames were measured here.\n"),
  );
}

const measureFailed = iso.anyFailed();
iso.dispose();

console.log(
  "\n  Every timed row above ran in its own process; ratios are byte counts.\n" +
    "  fast8 = zstd --fast=8 (level −8). lvl3 / lvl19 = zstd -3 / -19 (positive).\n" +
    "  ratio = compressed/original over WHOLE payloads; lower is better.\n" +
    "  Only fzstd is a peer (pure JS). zrip is Rust→WASM and node:zlib is C —\n" +
    "  both are ceilings, and neither is a like-for-like comparison.\n" +
    "  fzstd never hashes; `wzstd (checksum off)` opts out; every other row verifies.\n" +
    "  The corpora are reported separately and must NOT be averaged: the\n" +
    "  synthetic set is ~3 MB of small fixtures that sit in cache and reads\n" +
    "  high. Quote the extra rows; reproduce anywhere with the synthetic ones.\n" +
    (mainOnly ? MAIN_CORPUS_NOTE : ""),
);

if (measureFailed) process.exitCode = 1;
