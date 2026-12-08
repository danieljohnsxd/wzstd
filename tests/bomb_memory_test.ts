/**
 * Memory a decompression bomb can claim before `maxSize` stops it.
 *
 * The default cap is sized so a bomb throws inside a 64 MiB Convex isolate.
 * That only holds if one-shot decode of a frame without a content size grows
 * its buffer straight from half the cap to cap + one block, and never copies
 * into a second cap-sized buffer: the old growth path reached exactly the cap
 * first and then allocated cap + 128 KiB, so a bomb held two cap-sized buffers
 * (~2× the cap) at once.
 *
 * Allocations are observed by wrapping the global `Uint8Array` before the
 * decoder is imported, so this file must not import `dist/` statically.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

const MiB = 1024 * 1024;
const sizes: Array<number> = [];
const Native = Uint8Array;
globalThis.Uint8Array = new Proxy(Native, {
  construct(target, args, newTarget) {
    if (typeof args[0] === "number") sizes.push(args[0]);
    return Reflect.construct(target, args, newTarget);
  },
});
const { Compress } = await import("../dist/compress.js");
const { decompress, ZstdError, ZstdErrorCode } = await import("../dist/index.js");

/** A frame without a content size that decodes to `n` zero bytes. */
const noSizeFrame = (n: number): Uint8Array => {
  const parts: Array<Uint8Array> = [];
  const enc = new Compress((chunk) => parts.push(chunk));
  const block = new Native(MiB);
  for (let done = 0; done < n; done += MiB) enc.push(block, done + MiB >= n);
  const out = new Native(parts.reduce((t, p) => t + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

test("a bomb at the 32 MiB default holds one cap-sized buffer, never two", () => {
  const cap = 32 * MiB;
  const bomb = noSizeFrame(40 * MiB);
  assert.ok(bomb.length < 64 * 1024, `bomb is ${bomb.length} bytes`);
  sizes.length = 0;
  assert.throws(
    () => decompress(bomb),
    (e) => e instanceof ZstdError && e.code === ZstdErrorCode.OutputTooLarge,
  );
  const big = sizes.filter((n) => n > cap / 2);
  assert.equal(big.length, 1, `allocations above half the cap: ${big.join(", ")}`);
  assert.ok((big[0] ?? 0) <= cap + 128 * 1024, `largest allocation ${big[0]}`);
});
