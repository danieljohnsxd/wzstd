/**
 * compress / Compress / compressStream: single sweet-spot encoder + interop
 * with zrip + host zstd CLI, plus the root's full export surface.
 */
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { compress as zripCompress, decompress as zripDecompress } from "@paddor/zrip";
import { Compress, compress, compressStream } from "../dist/compress.js";
import { decompress as decompressSubpath } from "../dist/decompress.js";
import { decompressStream as decompressStreamSubpath } from "../dist/decompressStream.js";
import * as root from "../dist/index.js";
import { decompress } from "../dist/index.js";
import { frameHeaderSize } from "./helpers/frame.ts";
import { ensureZrip } from "./helpers/zrip_init.ts";
import { hasZstdCli, zstdDecompress } from "./helpers/zstd_cli.ts";

const encoder = new TextEncoder();
const DIST_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");

function bytes(s: string): Uint8Array {
  return encoder.encode(s);
}

function assertBytesEqual(a: Uint8Array, b: Uint8Array, msg?: string): void {
  assert.equal(a.length, b.length, msg ?? "length mismatch");
  assert.deepEqual(a, b, msg);
}

function assertInterop(frame: Uint8Array, data: Uint8Array, label: string): void {
  assertBytesEqual(decompress(frame), data, `${label} wzstd`);
  assertBytesEqual(zripDecompress(frame), data, `${label} zrip`);
  if (hasZstdCli()) {
    assertBytesEqual(zstdDecompress(frame), data, `${label} zstd-cli`);
  }
}

function compressedBlockLiteralTypes(frame: Uint8Array): Array<number> {
  assert.ok(frame.length >= 6, "frame too short");
  assert.equal(frame[0], 0x28);
  assert.equal(frame[1], 0xb5);
  assert.equal(frame[2], 0x2f);
  assert.equal(frame[3], 0xfd);
  let pos = frameHeaderSize(frame);
  const litTypes: Array<number> = [];
  while (pos + 3 <= frame.length) {
    const b0 = frame[pos] ?? 0;
    const b1 = frame[pos + 1] ?? 0;
    const b2 = frame[pos + 2] ?? 0;
    const h = b0 | (b1 << 8) | (b2 << 16);
    const last = (h & 1) === 1;
    const blockType = (h >>> 1) & 3;
    const size = h >>> 3;
    pos += 3;
    if (blockType === 2) {
      assert.ok(pos < frame.length, "missing literals header");
      litTypes.push((frame[pos] ?? 0) & 3);
    }
    pos += size;
    if (last) break;
  }
  return litTypes;
}

function huffmanLiteralsPayload(len = 400): Uint8Array {
  const out = new Uint8Array(len);
  let s = 7;
  for (let i = 0; i < out.length; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    const r = s % 100;
    out[i] = r < 50 ? 0x61 : r < 75 ? 0x62 : r < 90 ? 0x63 : 0x64;
  }
  for (let i = 40; i + 8 < out.length; i += 40) {
    out.set(out.subarray(i - 20, i - 12), i);
  }
  return out;
}

before(async () => {
  await ensureZrip();
});

const CASES: Array<{ name: string; data: Uint8Array }> = [
  {
    name: "lorem",
    data: bytes("Lorem ipsum dolor sit amet, consectetur adipiscing elit."),
  },
  { name: "repeat-ascii", data: bytes("hello world ".repeat(2_000)) },
  { name: "json-lines", data: bytes(jsonLines(200)) },
  { name: "zeros-100k", data: new Uint8Array(100_000) },
  { name: "binary-ramp", data: binaryRamp(20_000) },
  { name: "short-repeat", data: bytes("abcd".repeat(500)) },
  { name: "size-255", data: new Uint8Array(255).fill(7) },
  { name: "size-256", data: new Uint8Array(256).fill(8) },
  { name: "size-4096", data: bytes("xy".repeat(2048)) },
  { name: "over-block", data: bytes("block-edge-".repeat(15_000)) },
  { name: "mixed", data: mixedCorpus(40_000) },
  { name: "rep-friendly", data: repFriendly(30_000) },
];

describe("API surface", () => {
  test("root export is the whole codec and matches the subpaths", () => {
    assert.equal(decompress, decompressSubpath);
    assert.equal(root.compress, compress);
    assert.deepEqual(Object.keys(root).sort(), [
      "Compress",
      "Decompress",
      "ZstdError",
      "ZstdErrorCode",
      "compress",
      "compressStream",
      "decompress",
      "decompressStream",
    ]);
  });

  test("package subpath entries export compress and decompress", () => {
    const sample = bytes("subpath smoke");
    assertBytesEqual(decompressSubpath(compress(sample)), sample);
    assert.equal(typeof compress, "function");
    assert.equal(typeof Compress, "function");
    assert.equal(typeof compressStream, "function");
    assert.equal(typeof decompressSubpath, "function");
    assert.equal(typeof decompressStreamSubpath, "function");
    assert.equal(decompressStreamSubpath, root.decompressStream);
    const files = readdirSync(DIST_DIR);
    assert.ok(files.includes("compress.js"), "dist/compress.js missing");
    assert.ok(files.includes("decompress.js"), "dist/decompress.js missing");
  });

  test("empty input round-trips", () => {
    assertInterop(compress(new Uint8Array(0)), new Uint8Array(0), "empty");
  });
});

describe("compress", () => {
  for (const { name, data } of CASES) {
    test(`round-trip ${name} (${data.length} B)`, () => {
      assertInterop(compress(data), data, name);
    });
  }

  test("repetitive data shrinks", () => {
    const data = bytes("compress-me-please ".repeat(400));
    const frame = compress(data);
    assert.ok(frame.length < data.length * 0.2);
    assertInterop(frame, data, "shrink");
  });

  test("zeros shrink", () => {
    const data = new Uint8Array(50_000);
    const frame = compress(data);
    assert.ok(frame.length < 64);
    assertInterop(frame, data, "zeros");
  });

  test("random data round-trips", () => {
    const data = new Uint8Array(8_000);
    for (let i = 0; i < data.length; i++) {
      data[i] = (Math.imul(i + 17, 1103515245) + 12345) & 0xff;
    }
    assertInterop(compress(data), data, "random");
  });

  test("multi-block round-trip", () => {
    const data = mixedCorpus(200_000);
    const frame = compress(data);
    assertInterop(frame, data, "multi-block");
    assert.ok(frame.length < data.length * 0.6);
  });

  test("emits Huffman-compressed literals (type 2) and interops", () => {
    const data = huffmanLiteralsPayload(400);
    const frame = compress(data);
    const litTypes = compressedBlockLiteralTypes(frame);
    assert.ok(
      litTypes.includes(2),
      `expected Huffman literals type 2, got ${JSON.stringify(litTypes)}`,
    );
    assertInterop(frame, data, "Huffman");
  });

  test("rep-friendly corpus crushes well under 1%", () => {
    const data = repFriendly(60_000);
    const frame = compress(data);
    assertInterop(frame, data, "rep-friendly");
    assert.ok(frame.length < data.length * 0.01, `expected <1% ratio, got ${frame.length}`);
  });

  test("emits content checksum (4 trailing digest bytes)", () => {
    const data = bytes("checksum test ".repeat(200));
    const frame = compress(data);
    const broken = new Uint8Array(frame);
    const last = broken.length - 1;
    broken[last] = ((broken[last] ?? 0) ^ 0xff) & 0xff;
    assert.throws(() => decompress(broken));
    assertInterop(frame, data, "checksum frame");
  });
});

describe("decode path still accepts zrip", () => {
  test("zrip L1 frame decompresses", () => {
    const data = bytes("decode path ".repeat(100));
    assertBytesEqual(decompress(zripCompress(data, 1)), data);
  });
});

function jsonLines(n: number): string {
  const lines: Array<string> = [];
  for (let i = 0; i < n; i++) {
    lines.push(
      JSON.stringify({
        id: i,
        user: `user_${i % 20}`,
        action: ["click", "view", "scroll", "type"][i % 4],
      }),
    );
  }
  return lines.join("\n");
}

function binaryRamp(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = i & 0xff;
  return out;
}

function mixedCorpus(n: number): Uint8Array {
  const out = new Uint8Array(n);
  let i = 0;
  let seq = 0;
  while (i < n) {
    const phrase = encoder.encode(`token-${seq % 17}-payload `);
    const unique = encoder.encode(`U${seq.toString(16)}:${(seq * 31) & 0xff}|`);
    const chunk = seq % 3 === 0 ? unique : phrase;
    const take = Math.min(chunk.length, n - i);
    out.set(chunk.subarray(0, take), i);
    i += take;
    seq++;
  }
  return out;
}

function repFriendly(n: number): Uint8Array {
  const a = encoder.encode("ALPHA_BLOCK_");
  const b = encoder.encode("BETA_SEGMENT_");
  const c = encoder.encode("GAMMA_CHUNK_");
  const out = new Uint8Array(n);
  let i = 0;
  let k = 0;
  while (i < n) {
    const phrase = k % 3 === 0 ? a : k % 3 === 1 ? b : c;
    const pick = k % 5 === 0 ? phrase : k % 5 === 1 ? a : phrase;
    const take = Math.min(pick.length, n - i);
    out.set(pick.subarray(0, take), i);
    i += take;
    k++;
  }
  return out;
}
