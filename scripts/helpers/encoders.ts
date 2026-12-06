/**
 * The encoder roster, shared by `bench_encode` and `bench_summary`.
 *
 * Both benches time the same implementations and only disagree about which ones
 * belong in the default set, so the list lives here rather than being written
 * twice and drifting. Each entry pairs the label and the `SubjectId` the child
 * process runs with the function this process calls for **sizes**, which are
 * deterministic and are never timed here.
 *
 * Always-on default roster (3 rows):
 * - **wzstd** — our single sweet-spot encoder.
 * - **fflate gzip** — pure-JS gzip peer (default level 6).
 * - **node:zlib -3** — host C libzstd ceiling (when present).
 *
 * Opt-in flags:
 * - **`--peers`** adds `zrip -3` (Rust → WASM zstd ceiling). No top-level zrip import.
 * - **`--lvl19`** adds `node:zlib -19` (high-compression ratio reference).
 */
import { gzipSync } from "fflate";
import { compress } from "../../dist/compress.js";
import { hasNodeZstd, nodeZstdCompress } from "../../tests/helpers/node_zstd.ts";
import type { SubjectId } from "./isolate.ts";

export type Encoder = [label: string, subject: SubjectId, size: (d: Uint8Array) => Uint8Array];

/** Option fragment to merge into `selectCorpora`'s parser. */
export const ENCODER_OPTIONS = {
  peers: { type: "boolean", default: false },
  lvl19: { type: "boolean", default: false },
} as const;

export type EncoderListOpts = {
  peers: boolean;
  lvl19: boolean;
  /**
   * Required when `peers` is true. The caller lazy-imports `@paddor/zrip` so
   * this module never pulls WASM for a wzstd-only run.
   */
  zripCompress?: (d: Uint8Array, level: number) => Uint8Array;
};

/**
 * Table section for an encoder label. Keep pure-JS gzip, host gzip, and zstd
 * ceilings apart — conflating them invents the wrong product story.
 */
export function encoderGroup(label: string): string {
  if (label.startsWith("wzstd")) return "wzstd";
  if (label.startsWith("fflate")) return "pure-js gzip";
  return "zstd ceilings";
}

export function encoderList(opts: EncoderListOpts): Array<Encoder> {
  const list: Array<Encoder> = [["wzstd", "wzstd-compress", compress]];
  // Default level 6 pure-JS gzip — the primary pure-JS cross-format peer.
  list.push(["fflate gzip", "fflate-gzip", (d) => gzipSync(d)]);

  const nodeZstd = hasNodeZstd();
  // C zstd at level 3 is the always-on format ceiling.
  if (nodeZstd) {
    list.push(["node:zlib -3", "node-zlib-3", (d) => nodeZstdCompress(d, 3)]);
  }

  if (opts.peers) {
    const zrip = opts.zripCompress;
    if (zrip === undefined) {
      throw new Error(
        "encoderList({ peers: true }) needs zripCompress — lazy-import @paddor/zrip first",
      );
    }
    list.push(["zrip -3", "zrip-3", (d) => zrip(d, 3)]);
  }

  // Level 19 is the ultra-band ratio reference.
  if (opts.lvl19 && nodeZstd) {
    list.push(["node:zlib -19", "node-zlib-19", (d) => nodeZstdCompress(d, 19)]);
  }

  return list;
}

/** True when any entry needs the zrip WASM module initialised in this process. */
export const needsZrip = (list: Array<Encoder>): boolean =>
  list.some(([, subject]) => subject.startsWith("zrip"));
