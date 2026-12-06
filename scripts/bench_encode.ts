/**
 * Encode-only bench, for iterating on `src/compress/`.
 *
 * The counterpart to `bench_decode`, and it exists for the same reason: a change
 * to the matcher should not have to wait on four frame shapes being built and
 * five decoders being timed to find out whether it helped. `bench_summary` still
 * reports both sides — it is the quotable table, not the iteration tool.
 *
 * **Ratio is over whole payloads; speed is over a cap.** A byte prefix changes
 * what a matcher can find, so a ratio from one is a fiction. Throughput is a
 * per-byte rate, so a slice is legitimate there.
 *
 * **Every timed row runs in its own process** (`helpers/isolate.ts`). Sizes are
 * deterministic and are computed here; nothing is timed in this process.
 *
 *   pnpm bench:encode                # main set (synthetic + silesia), 4 MB cap
 *   pnpm bench:encode --extra        # + your data, reported separately
 *   pnpm bench:encode --peers        # add zrip for context
 *   pnpm bench:encode --lvl19        # add node:zlib -19: how much ratio is left
 *   pnpm bench:encode --wzstd-only   # time only wzstd; skip peer controls
 *   pnpm bench:encode --extra-only 1000000
 */
import { hasNodeZstd } from "../tests/helpers/node_zstd.ts";
import { ensureZrip } from "../tests/helpers/zrip_init.ts";
import { MAIN_CORPUS_NOTE, selectCorpora } from "./helpers/corpora.ts";
import { ENCODER_OPTIONS, encoderGroup, encoderList } from "./helpers/encoders.ts";
import { createIsolate, num } from "./helpers/isolate.ts";
import { createProgress } from "./helpers/progress.ts";

/**
 * Encoder knobs compose with the corpus flags: `--peers` adds the zstd ceilings,
 * `--lvl19` adds the expensive ratio reference, `--no-ultra` drops Ultra.
 * fflate gzip is always on (pure-JS cross-format peer). The roster itself lives
 * in `helpers/encoders.ts`, shared with `bench_summary` so the two cannot drift;
 * that bench takes peers unconditionally.
 */
const {
  cap: CAP,
  corpora,
  mainOnly,
  values,
} = selectCorpora({
  ...ENCODER_OPTIONS,
  "wzstd-only": { type: "boolean", default: false },
});
const WANT_PEERS = values["peers"] === true;
const WZSTD_ONLY = values["wzstd-only"] === true;

if (WZSTD_ONLY && (WANT_PEERS || values["lvl19"] === true)) {
  throw new Error("--wzstd-only cannot be combined with --peers or --lvl19");
}

const median = (v: Array<number>): number => {
  // oxlint-disable-next-line unicorn/no-array-sort -- filter() already copied
  const s = v.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return s[s.length >> 1] ?? Number.NaN;
};

// Lazy peer import: without --peers this process never loads zrip WASM.
let zripCompress: ((d: Uint8Array, level: number) => Uint8Array) | undefined;
if (WANT_PEERS) {
  await ensureZrip();
  ({ compress: zripCompress } = await import("@paddor/zrip"));
}
const allEncoders = encoderList({
  peers: WANT_PEERS,
  lvl19: values["lvl19"] === true,
  ...(zripCompress === undefined ? {} : { zripCompress }),
});
const ENCODERS = allEncoders.filter(([label]) => {
  if (!WZSTD_ONLY) return true;
  return label.startsWith("wzstd");
});

if (mainOnly) {
  console.log("(main set: in-repo synthetic + silesia subset — --extra for your data)");
}
if (WZSTD_ONLY) {
  console.log("(fixed peer controls skipped — wzstd only)");
} else if (!WANT_PEERS) {
  console.log("(no zrip — --peers to add zrip -3; fflate gzip + node:zlib -3 always on)");
}
if (!hasNodeZstd()) console.log("(node:zlib zstd absent — those rows skipped)");

const iso = createIsolate();

for (const { label, payloads } of corpora) {
  const whole = payloads.filter((p) => p.data.length > 0);
  const capped = whole.map((p) => (p.data.length > CAP ? p.data.subarray(0, CAP) : p.data));
  const srcBytes = whole.reduce((sum, p) => sum + p.data.length, 0);

  console.log(
    `\n${"=".repeat(72)}\n== ${label} — ${whole.length} payloads, ${srcBytes} B\n${"=".repeat(72)}`,
  );

  const staged = iso.stage(capped.map((d) => ({ data: d, bytes: d.length })));

  /** Per-payload ratios as well as the total: one file can hide a regression. */
  type Row = {
    label: string;
    ratio: number;
    speed: number;
    worstName: string;
    worstRatio: number;
  };
  const rows: Array<Row> = [];
  const progress = createProgress(ENCODERS.length);

  for (const [eLabel, subject, fn] of ENCODERS) {
    let src = 0;
    let out = 0;
    let worstName = "";
    let worstRatio = Number.NEGATIVE_INFINITY;
    for (const p of whole) {
      const size = fn(p.data).length;
      src += p.data.length;
      out += size;
      const r = size / p.data.length;
      if (r > worstRatio) {
        worstRatio = r;
        worstName = p.name;
      }
    }
    rows.push({
      label: eLabel,
      ratio: out / src,
      speed: median(iso.measure(subject, staged)),
      worstName,
      worstRatio,
    });
    progress.tick(eLabel);
  }

  console.log(`\n=== Encode — corpus totals for ratio, median MB/s for speed ===\n`);
  console.log(
    "encoder".padEnd(18) +
      "ratio".padStart(8) +
      "saved".padStart(9) +
      "MB/s in".padStart(10) +
      "vs wzstd".padStart(9) +
      "  worst payload",
  );
  const wzRate = rows.find((r) => r.label === "wzstd")?.speed ?? Number.NaN;
  let lastGroup = "";
  for (const r of rows) {
    const group = encoderGroup(r.label);
    if (group !== lastGroup) {
      console.log(`  --- ${group} ---`);
      lastGroup = group;
    }
    const vsWz =
      Number.isFinite(r.speed) && Number.isFinite(wzRate) && wzRate !== 0
        ? `${(r.speed / wzRate).toFixed(2)}x`
        : "—";
    console.log(
      r.label.padEnd(18) +
        r.ratio.toFixed(4).padStart(8) +
        `${((1 - r.ratio) * 100).toFixed(1)}%`.padStart(9) +
        num(r.speed, 10) +
        vsWz.padStart(9) +
        `  ${r.worstRatio.toFixed(4)} ${r.worstName}`,
    );
  }
}

const measureFailed = iso.anyFailed();
iso.dispose();

console.log(
  "\n  ratio = compressed/original over WHOLE payloads; lower is better.\n" +
    "  worst payload = the single file with the highest ratio, which is where\n" +
    "  a regression shows before the total moves.\n" +
    "  Speed is measured per encoder in its own process, median across payloads.\n" +
    (mainOnly ? MAIN_CORPUS_NOTE : ""),
);

if (measureFailed) process.exitCode = 1;
