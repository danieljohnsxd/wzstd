/**
 * Pure TypeScript Zstandard encoder — single sweet-spot strategy.
 *
 * 17-bit hash table with 4-slot contiguous ring (above 512 KiB) / compact
 * linked chain (below 512 KiB), explicit rep-offset probes, incompressible-run
 * skip (shift 8), order-0 entropy match cost model, Huffman literals, and
 * custom FSE sequence tables. Always emits a 1 MiB window (RFC 9659 HTTP-safe)
 * and a 4-byte XXH64 content checksum.
 */

import type { ZstdStreamHandler } from "../decompress.ts";
import { Xxh64 } from "../xxh64.ts";
import {
  createSequenceBuffer,
  pushSequence,
  writeCompressedBlock,
  writeRawBlock,
  writeRLEBlock,
  type SequenceBuffer,
} from "./block.ts";
import { selectSequenceTable } from "./fse-tables.ts";
import { encodeLiteralsWithHuffman } from "./literals-huffman.ts";

export const BLOCK_MAX = 128 * 1024;
/**
 * Match window (1 MiB, within RFC 9659's 8 MiB HTTP limit).
 * One-shot frames up to this size are single-segment; larger frames emit an
 * explicit 1 MiB window descriptor. Streaming frames always omit FCS and emit
 * the 1 MiB window descriptor.
 */
export const WINDOW_SIZE = 1024 * 1024;

const MIN_MATCH = 4;
const HASH_BITS = 17;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const HASH_SHIFT = 32 - HASH_BITS;
const ROW_BITS = 2;
const CHAIN_LIMIT = 4;
const SKIP_SHIFT = 8;

/** Runtime guard for untyped JS callers (handles Buffer and cross-realm Uint8Array). */
function assertU8(v: unknown, name: string): void {
  if (!(v instanceof Uint8Array) && Object.prototype.toString.call(v) !== "[object Uint8Array]") {
    throw new TypeError(`${name} must be a Uint8Array`);
  }
}

/** Cost of a literal byte when Huffman cannot compress the block. */
const RAW_LITERAL_BITS16 = 8 << 4;
/** Per-sequence fixed cost in 1/16-bit units (LL/ML/OF FSE transitions). */
const SEQ_OVERHEAD_BITS16 = 16 << 4;
/** Margin over order-0 entropy for whole-bit Huffman codes + tree header. */
const LITERAL_COST_MARGIN16 = 8;
/** Content_Checksum_flag (bit 2 of Frame_Header_Descriptor). */
const CHECKSUM_FLAG = 0x04;

type RepOffsets = [number, number, number];

type FoundMatch = {
  distance: number;
  length: number;
  score: number;
};

type HashState = {
  /** Compact linked chain for inputs < 512 KiB; null when 4-slot row table is active. */
  heads: Int32Array | null;
  chain: Int32Array | null;
  chainMask: number;
  /** 4-slot newest-first per-bucket rows for inputs ≥ 512 KiB; null otherwise. */
  rows: Int32Array | null;
  nextHash: number;
};

/**
 * Window descriptor byte: `Exponent << 3 | Mantissa` for
 * `Window_Size = (1 << (10 + Exponent)) + (1 << (10 + Exponent) >> 3) * Mantissa`.
 */
export function windowDescriptorByte(windowSize: number): number {
  if (!Number.isInteger(windowSize) || windowSize < 1 << 10) {
    throw new RangeError("windowSize must be an integer ≥ 1024");
  }
  if ((windowSize & (windowSize - 1)) === 0) {
    const log = 31 - Math.clz32(windowSize);
    return (log - 10) << 3;
  }
  let exp = 0;
  while (1 << (10 + exp + 1) <= windowSize && exp < 21) exp++;
  const base = 1 << (10 + exp);
  const step = base >> 3;
  const mant = step > 0 ? Math.min(7, Math.floor((windowSize - base) / step)) : 0;
  return (exp << 3) | mant;
}

export function writeFrameHeader(
  contentSize: number,
  checksum = false,
  windowSize: number = WINDOW_SIZE,
): Uint8Array {
  if (!Number.isInteger(contentSize) || contentSize < 0 || contentSize > 0xffff_ffff) {
    throw new RangeError("contentSize must be an integer in 0..0xFFFFFFFF for frame header");
  }
  const n = contentSize >>> 0;
  const ck = checksum ? CHECKSUM_FLAG : 0;
  if (n <= 255) {
    return new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x20 | ck, n & 0xff]);
  }
  if (n <= 256 + 0xffff) {
    const v = n - 256;
    return new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x60 | ck, v & 0xff, (v >>> 8) & 0xff]);
  }
  if (n <= windowSize) {
    return new Uint8Array([
      0x28,
      0xb5,
      0x2f,
      0xfd,
      0xa0 | ck,
      n & 0xff,
      (n >>> 8) & 0xff,
      (n >>> 16) & 0xff,
      (n >>> 24) & 0xff,
    ]);
  }
  return new Uint8Array([
    0x28,
    0xb5,
    0x2f,
    0xfd,
    0x80 | ck,
    windowDescriptorByte(windowSize),
    n & 0xff,
    (n >>> 8) & 0xff,
    (n >>> 16) & 0xff,
    (n >>> 24) & 0xff,
  ]);
}

export function writeStreamingFrameHeader(windowSize: number = WINDOW_SIZE): Uint8Array {
  return new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, CHECKSUM_FLAG, windowDescriptorByte(windowSize)]);
}

function isAllSame(data: Uint8Array, start: number, size: number): boolean {
  if (size <= 1) return size === 1;
  const first = data[start]!;
  const end = start + size;
  for (let i = start + 1; i < end; i++) {
    if (data[i]! !== first) return false;
  }
  return true;
}

function encodeOffsetValue(distance: number, litLen: number, reps: RepOffsets): number {
  if (litLen !== 0) {
    if (distance === reps[0]) return 1;
    if (distance === reps[1]) return 2;
    if (distance === reps[2]) return 3;
  } else {
    if (distance === reps[1]) return 1;
    if (distance === reps[2]) return 2;
    if (reps[0] > 1 && distance === reps[0] - 1) return 3;
  }
  return distance + 3;
}

function updateRepOffsets(reps: RepOffsets, offsetValue: number, litLen: number): void {
  if (offsetValue > 3) {
    const actual = offsetValue - 3;
    reps[2] = reps[1];
    reps[1] = reps[0];
    reps[0] = actual;
    return;
  }
  const idx = offsetValue - (litLen !== 0 ? 1 : 0);
  if (idx === 0) return;
  if (idx === 3) {
    const actual = reps[0] - 1;
    reps[2] = reps[1];
    reps[1] = reps[0];
    reps[0] = actual;
    return;
  }
  const selected = idx === 1 ? reps[1] : reps[2];
  if (idx === 1) {
    reps[1] = reps[0];
    reps[0] = selected;
  } else {
    reps[2] = reps[1];
    reps[1] = reps[0];
    reps[0] = selected;
  }
}

function hash4(u32: number): number {
  return (Math.imul(u32, 2654435761) >>> HASH_SHIFT) & HASH_MASK;
}

function matchLengthAt(
  data: Uint8Array,
  dv: DataView,
  pos: number,
  candidate: number,
  maxLen: number,
  from: number,
): number {
  let len = from;
  while (len + 4 <= maxLen) {
    const x = dv.getUint32(pos + len, true) ^ dv.getUint32(candidate + len, true);
    if (x !== 0) {
      return len + ((31 - Math.clz32(x & -x)) >>> 3);
    }
    len += 4;
  }
  while (len < maxLen && data[pos + len] === data[candidate + len]) {
    len++;
  }
  return len;
}

function chainSlots(inputLength: number): number {
  let slots = 4096;
  while (slots < inputLength && slots < WINDOW_SIZE) slots <<= 1;
  return slots;
}

function createHashState(inputLength: number): HashState {
  const slots = chainSlots(inputLength);
  // Above 512 KiB, a 4-slot newest-first row table uses the same 2 MiB as a
  // linked chain while keeping all 4 candidates in one 16-byte cache line and
  // eliminating both the 512 KiB `heads` table and the 128 KiB `rowHead` table.
  if (slots >= HASH_SIZE << ROW_BITS) {
    return {
      heads: null,
      chain: null,
      chainMask: 0,
      rows: new Int32Array(HASH_SIZE << ROW_BITS).fill(-1),
      nextHash: 0,
    };
  }
  return {
    heads: new Int32Array(HASH_SIZE).fill(-1),
    chain: new Int32Array(slots).fill(-1),
    chainMask: slots - 1,
    rows: null,
    nextHash: 0,
  };
}

function resetHashState(state: HashState): void {
  if (state.rows !== null) {
    state.rows.fill(-1);
  } else {
    state.heads!.fill(-1);
    state.chain!.fill(-1);
  }
  state.nextHash = 0;
}

function insertOne(dv: DataView, p: number, state: HashState): void {
  const h = hash4(dv.getUint32(p, true));
  const rows = state.rows;
  if (rows !== null) {
    const b = h << ROW_BITS;
    rows[b + 3] = rows[b + 2]!;
    rows[b + 2] = rows[b + 1]!;
    rows[b + 1] = rows[b]!;
    rows[b] = p;
  } else {
    const heads = state.heads!;
    const prev = heads[h]!;
    if (prev !== p) {
      state.chain![p & state.chainMask] = prev;
      heads[h] = p;
    }
  }
}

function insertMatch(
  dataLen: number,
  dv: DataView,
  matchStart: number,
  matchEnd: number,
  state: HashState,
): void {
  const limit = Math.min(matchEnd - 1, dataLen - MIN_MATCH);
  const len = matchEnd - matchStart;
  if (len <= 16) {
    insertThrough(dataLen, dv, limit, state);
    return;
  }
  // Long matches: index the edges (start+1, start+2, end-2, end-1) instead of
  // hashing every interior byte — matches zstd's greedy/dfast insert strategy.
  if (state.nextHash <= matchStart && matchStart <= limit) insertOne(dv, matchStart, state);
  const p1 = matchStart + 1;
  if (p1 <= limit) insertOne(dv, p1, state);
  const p2 = matchStart + 2;
  if (p2 <= limit && p2 < limit - 1) insertOne(dv, p2, state);
  const e2 = limit - 1;
  if (e2 > p1) insertOne(dv, e2, state);
  if (limit > p1) insertOne(dv, limit, state);
  state.nextHash = limit + 1;
}

function insertThrough(dataLen: number, dv: DataView, pos: number, state: HashState): void {
  const limit = Math.min(pos, dataLen - MIN_MATCH);
  let p = state.nextHash;
  if (p > limit) return;
  const rows = state.rows;
  if (rows !== null) {
    while (p <= limit) {
      const b = hash4(dv.getUint32(p, true)) << ROW_BITS;
      rows[b + 3] = rows[b + 2]!;
      rows[b + 2] = rows[b + 1]!;
      rows[b + 1] = rows[b]!;
      rows[b] = p;
      p++;
    }
  } else {
    const heads = state.heads!;
    const chain = state.chain!;
    const chainMask = state.chainMask;
    while (p <= limit) {
      const h = hash4(dv.getUint32(p, true));
      const prev = heads[h]!;
      if (prev !== p) {
        chain[p & chainMask] = prev;
        heads[h] = p;
      }
      p++;
    }
  }
  state.nextHash = p;
}

function estimateLiteralBits16(data: Uint8Array, start: number, end: number): number {
  const n = end - start;
  if (n <= 0) return RAW_LITERAL_BITS16;
  const freq = new Uint32Array(256);
  let maxSymbol = 0;
  for (let i = start; i < end; i++) {
    const b = data[i]!;
    freq[b] = freq[b]! + 1;
    if (b > maxSymbol) maxSymbol = b;
  }
  let bits = 0;
  for (let s = 0; s <= maxSymbol; s++) {
    const f = freq[s]!;
    if (f > 0) bits += f * Math.log2(n / f);
  }
  const avg16 = Math.round((bits / n) * 16) + LITERAL_COST_MARGIN16;
  if (avg16 < 16) return 16;
  return avg16 > RAW_LITERAL_BITS16 ? RAW_LITERAL_BITS16 : avg16;
}

function matchGain16(
  length: number,
  distance: number,
  litBits16: number,
  r0: number,
  r1: number,
  r2: number,
): number {
  let offsetBits = 31 - Math.clz32(distance + 3);
  if (distance === r0) offsetBits = 1;
  else if (distance === r1 || distance === r2) offsetBits = 2;
  const lengthBits = length <= 34 ? 0 : 31 - Math.clz32(length);
  return length * litBits16 - SEQ_OVERHEAD_BITS16 - ((offsetBits + lengthBits) << 4);
}

function bestMatchAt(
  data: Uint8Array,
  dv: DataView,
  pos: number,
  blockEnd: number,
  state: HashState,
  reps: RepOffsets,
  litBits16: number,
  scratch: FoundMatch,
): FoundMatch | null {
  const maxMatch = blockEnd - pos;
  if (maxMatch < MIN_MATCH) return null;
  const windowStart = pos > WINDOW_SIZE ? pos - WINDOW_SIZE : 0;
  const needle = dv.getUint32(pos, true);
  const r0 = reps[0];
  const r1 = reps[1];
  const r2 = reps[2];
  let best: FoundMatch | null = null;
  let bestScore = 0;
  let bestLength = 0;

  // Explicit rep-offset probes (the 4-byte hash table only surfaces a rep on collision).
  const maxDist = pos - windowStart;
  if (r0 > 0 && r0 <= maxDist) {
    const rc = pos - r0;
    if (dv.getUint32(rc, true) === needle) {
      const length = matchLengthAt(data, dv, pos, rc, maxMatch, 4);
      const score = matchGain16(length, r0, litBits16, r0, r1, r2);
      if (score > 0) {
        scratch.distance = r0;
        scratch.length = length;
        scratch.score = score;
        best = scratch;
        bestScore = score;
        bestLength = length;
      }
    }
  }
  if (r1 > 0 && r1 <= maxDist && r1 !== r0) {
    const rc = pos - r1;
    if (dv.getUint32(rc, true) === needle) {
      const length = matchLengthAt(data, dv, pos, rc, maxMatch, 4);
      const score = matchGain16(length, r1, litBits16, r0, r1, r2);
      if (score > bestScore || (score === bestScore && score > 0 && length > bestLength)) {
        scratch.distance = r1;
        scratch.length = length;
        scratch.score = score;
        best = scratch;
        bestScore = score;
        bestLength = length;
      }
    }
  }
  if (r2 > 0 && r2 <= maxDist && r2 !== r0 && r2 !== r1) {
    const rc = pos - r2;
    if (dv.getUint32(rc, true) === needle) {
      const length = matchLengthAt(data, dv, pos, rc, maxMatch, 4);
      const score = matchGain16(length, r2, litBits16, r0, r1, r2);
      if (score > bestScore || (score === bestScore && score > 0 && length > bestLength)) {
        scratch.distance = r2;
        scratch.length = length;
        scratch.score = score;
        best = scratch;
        bestScore = score;
        bestLength = length;
      }
    }
  }
  if (bestLength >= maxMatch) return best;

  const h = hash4(needle);
  let bestNextByte = best !== null ? data[pos + bestLength]! : -1;

  // Hash candidates are strictly newest-first (non-decreasing offset bits, and
  // reps were already probed above), so once a match is found any improvement
  // must have `length > bestLength` — checking `data[candidate + bestLength]`
  // replaces `minLenBase` and per-probe `Math.ceil` divisions with one byte check.
  const rows = state.rows;
  if (rows !== null) {
    const b = h << ROW_BITS;
    const c0 = rows[b]!;
    const c1 = rows[b + 1]!;
    const c2 = rows[b + 2]!;
    const c3 = rows[b + 3]!;
    // Inline single-position insert while the 16-byte bucket is in registers.
    if (state.nextHash === pos) {
      rows[b + 3] = c2;
      rows[b + 2] = c1;
      rows[b + 1] = c0;
      rows[b] = pos;
      state.nextHash = pos + 1;
    }
    for (let d = 0; d < 4; d++) {
      const candidate = d === 0 ? c0 : d === 1 ? c1 : d === 2 ? c2 : c3;
      if (candidate < windowStart) break;
      if (best === null) {
        if (dv.getUint32(candidate, true) !== needle) continue;
      } else {
        if (
          data[candidate + bestLength] !== bestNextByte ||
          dv.getUint32(candidate, true) !== needle
        ) {
          continue;
        }
      }
      const dist = pos - candidate;
      const length = matchLengthAt(data, dv, pos, candidate, maxMatch, 4);
      const score = matchGain16(length, dist, litBits16, r0, r1, r2);
      if (score > bestScore || (score === bestScore && score > 0 && length > bestLength)) {
        scratch.distance = dist;
        scratch.length = length;
        scratch.score = score;
        best = scratch;
        bestScore = score;
        bestLength = length;
        if (length >= maxMatch) break;
        bestNextByte = data[pos + length]!;
      }
    }
  } else {
    const heads = state.heads!;
    const chain = state.chain!;
    const chainMask = state.chainMask;
    let candidate = heads[h]!;
    if (state.nextHash === pos) {
      if (candidate !== pos) {
        chain[pos & chainMask] = candidate;
        heads[h] = pos;
      }
      state.nextHash = pos + 1;
    }
    for (let d = 0; d < CHAIN_LIMIT; d++) {
      if (candidate < windowStart || candidate >= pos) break;
      if (
        best === null
          ? dv.getUint32(candidate, true) === needle
          : data[candidate + bestLength] === bestNextByte &&
            dv.getUint32(candidate, true) === needle
      ) {
        const dist = pos - candidate;
        const length = matchLengthAt(data, dv, pos, candidate, maxMatch, 4);
        const score = matchGain16(length, dist, litBits16, r0, r1, r2);
        if (score > bestScore || (score === bestScore && score > 0 && length > bestLength)) {
          scratch.distance = dist;
          scratch.length = length;
          scratch.score = score;
          best = scratch;
          bestScore = score;
          bestLength = length;
          if (length >= maxMatch) break;
          bestNextByte = data[pos + length]!;
        }
      }
      const next = chain[candidate & chainMask]!;
      if (next >= candidate) break;
      candidate = next;
    }
  }
  return best;
}

function planBlock(
  data: Uint8Array,
  dv: DataView,
  blockStart: number,
  blockEnd: number,
  state: HashState,
  repsIn: RepOffsets,
  sequences: SequenceBuffer,
  litBuf: Uint8Array,
): { literals: Uint8Array; sequences: SequenceBuffer; reps: RepOffsets } {
  sequences.count = 0;
  let litOut = 0;
  let anchor = blockStart;
  let pos = blockStart;
  const litBits16 = estimateLiteralBits16(data, blockStart, blockEnd);
  const reps: RepOffsets = [repsIn[0], repsIn[1], repsIn[2]];
  const scratch: FoundMatch = { distance: 0, length: 0, score: 0 };

  while (pos + MIN_MATCH <= blockEnd) {
    const match = bestMatchAt(data, dv, pos, blockEnd, state, reps, litBits16, scratch);
    if (state.nextHash <= pos) insertThrough(data.length, dv, pos, state);

    if (match === null) {
      const skip = ((pos - anchor) >> SKIP_SHIFT) + 1;
      pos += skip;
      if (skip > 1) state.nextHash = pos;
      continue;
    }

    const litLen = pos - anchor;
    if (litLen > 0) {
      if (litLen >= 16) {
        litBuf.set(data.subarray(anchor, pos), litOut);
      } else {
        for (let i = 0; i < litLen; i++) litBuf[litOut + i] = data[anchor + i]!;
      }
      litOut += litLen;
    }
    const offsetValue = encodeOffsetValue(match.distance, litLen, reps);
    pushSequence(sequences, litLen, offsetValue, match.length);
    updateRepOffsets(reps, offsetValue, litLen);

    const matchEnd = pos + match.length;
    insertMatch(data.length, dv, pos, matchEnd, state);
    anchor = matchEnd;
    pos = matchEnd;
  }

  if (anchor < blockEnd) {
    litBuf.set(data.subarray(anchor, blockEnd), litOut);
    litOut += blockEnd - anchor;
  }

  return {
    literals: litBuf.subarray(0, litOut),
    sequences,
    reps,
  };
}

function concat(parts: Array<Uint8Array>): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

function checksumTail(digest32: number): Uint8Array {
  return new Uint8Array([
    digest32 & 0xff,
    (digest32 >>> 8) & 0xff,
    (digest32 >>> 16) & 0xff,
    (digest32 >>> 24) & 0xff,
  ]);
}

function writeBlock(
  data: Uint8Array,
  dv: DataView,
  start: number,
  end: number,
  last: boolean,
  state: HashState,
  reps: RepOffsets,
  sequences: SequenceBuffer,
  litBuf: Uint8Array,
): { chunk: Uint8Array; reps: RepOffsets } {
  const rawSize = end - start;
  // Constant blocks emit a 4-byte RLE block immediately without running LZ/FSE.
  // Fails at byte 1 on non-constant blocks; keeps only the last 4 positions in
  // the hash bucket (the 4-slot table would overwrite earlier duplicates anyway).
  if (rawSize > 0 && isAllSame(data, start, rawSize)) {
    if (!last && end >= MIN_MATCH) {
      const tailFrom = Math.max(state.nextHash, end - MIN_MATCH - 3);
      state.nextHash = tailFrom;
      insertThrough(data.length, dv, end - 1, state);
    }
    return { chunk: writeRLEBlock(data[start]!, rawSize, last), reps };
  }
  const plan = planBlock(data, dv, start, end, state, reps, sequences, litBuf);
  const compressed = writeCompressedBlock(
    plan.literals,
    plan.sequences,
    last,
    encodeLiteralsWithHuffman,
    selectSequenceTable,
  );
  if (compressed && compressed.length < 3 + rawSize) {
    insertThrough(data.length, dv, end - 1, state);
    return { chunk: compressed, reps: plan.reps };
  }
  insertThrough(data.length, dv, end - 1, state);
  return { chunk: writeRawBlock(data, start, rawSize, last), reps };
}

/**
 * Compress bytes into a standard Zstandard frame.
 *
 * Writes Frame_Content_Size and a 4-byte XXH64 content checksum. Uses a 1 MiB
 * window (single-segment up to 1 MiB, explicit window descriptor above it),
 * within RFC 9659's 8 MiB limit for HTTP `Content-Encoding: zstd`.
 *
 * For push or `pipeThrough` streaming, use {@link Compress} or {@link compressStream}.
 */
export function compress(data: Uint8Array): Uint8Array {
  assertU8(data, "data");
  const chunks: Array<Uint8Array> = [];
  chunks.push(writeFrameHeader(data.length, true, WINDOW_SIZE));

  if (data.length === 0) {
    chunks.push(writeRawBlock(data, 0, 0, true));
    const h = new Xxh64();
    h.update(data);
    chunks.push(checksumTail(h.digest32()));
    return concat(chunks);
  }

  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const state = createHashState(data.length);
  const sequences = createSequenceBuffer();
  const litBuf = new Uint8Array(Math.min(BLOCK_MAX, data.length));
  let reps: RepOffsets = [1, 4, 8];
  let offset = 0;
  while (offset < data.length) {
    const blockEnd = Math.min(offset + BLOCK_MAX, data.length);
    const last = blockEnd >= data.length;
    const out = writeBlock(data, dv, offset, blockEnd, last, state, reps, sequences, litBuf);
    chunks.push(out.chunk);
    reps = out.reps;
    offset = blockEnd;
  }

  const h = new Xxh64();
  h.update(data);
  chunks.push(checksumTail(h.digest32()));
  return concat(chunks);
}

/**
 * Push-based streaming Zstandard encoder. One instance is one frame.
 *
 * Emits a no-FCS, 1 MiB window, checksummed frame with a real bounded sliding
 * window. Blocks leave as soon as 128 KiB of input has arrived — never buffers
 * the full payload until flush.
 *
 * ```ts
 * const enc = new Compress((chunk) => sink(chunk));
 * enc.push(part);
 * enc.push(new Uint8Array(0), true);
 * ```
 *
 * Prefer {@link compressStream} when composing with `pipeThrough`.
 */
export class Compress {
  ondata: ZstdStreamHandler;
  private readonly digest = new Xxh64();
  private buf: Uint8Array;
  private dv: DataView;
  private hist = 0;
  private end = 0;
  private reps: RepOffsets = [1, 4, 8];
  private state: HashState | null = null;
  private readonly sequences = createSequenceBuffer();
  private readonly litBuf = new Uint8Array(BLOCK_MAX);
  private headerSent = false;
  private done = false;

  constructor(ondata?: ZstdStreamHandler) {
    this.buf = new Uint8Array(Math.min(WINDOW_SIZE, BLOCK_MAX * 2));
    this.dv = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
    this.ondata = ondata ?? (() => {});
  }

  push(chunk: Uint8Array, final?: boolean): void {
    assertU8(chunk, "chunk");
    if (this.done) {
      throw new TypeError("Compress.push called after final");
    }
    this.append(chunk);
    while (this.end - this.hist >= BLOCK_MAX) {
      this.emitBlock(BLOCK_MAX, false);
    }
    if (final) this.finish();
  }

  private finish(): void {
    this.done = true;
    if (!this.headerSent) {
      this.ondata(writeStreamingFrameHeader(WINDOW_SIZE));
      this.headerSent = true;
    }
    this.emitBlock(this.end - this.hist, true);
    this.ondata(checksumTail(this.digest.digest32()), true);
    this.buf = new Uint8Array(0);
    this.dv = new DataView(this.buf.buffer);
    this.state = null;
  }

  private emitBlock(size: number, last: boolean): void {
    if (!this.headerSent) {
      this.ondata(writeStreamingFrameHeader(WINDOW_SIZE));
      this.headerSent = true;
    }
    if (size <= 0) {
      this.ondata(writeRawBlock(this.buf, 0, 0, last));
      return;
    }
    const start = this.hist;
    const end = start + size;
    this.digest.update(this.buf.subarray(start, end));
    if (this.state === null) {
      this.state = createHashState(last ? end : WINDOW_SIZE);
    }
    const live = this.buf.subarray(0, this.end);
    const out = writeBlock(
      live,
      this.dv,
      start,
      end,
      last,
      this.state,
      this.reps,
      this.sequences,
      this.litBuf,
    );
    this.reps = out.reps;
    this.ondata(out.chunk);
    this.hist = end;
  }

  private append(chunk: Uint8Array): void {
    let off = 0;
    while (off < chunk.length) {
      if (this.end === this.buf.length) {
        if (this.end - this.hist >= BLOCK_MAX) {
          this.emitBlock(BLOCK_MAX, false);
          continue;
        }
        const before = this.buf.length;
        this.grow(chunk.length - off);
        if (this.buf.length === before) {
          // Amortized compaction: only compact once the full 2 MiB buffer fills
          // (once per 8 blocks = 1 MiB of output), keeping the retained 1 MiB
          // window and resetting hash slots in place with zero allocations.
          if (this.hist > WINDOW_SIZE) {
            this.compact();
            continue;
          }
          if (this.end > this.hist) this.emitBlock(this.end - this.hist, false);
          else return;
        }
      }
      const n = Math.min(this.buf.length - this.end, chunk.length - off);
      this.buf.set(chunk.subarray(off, off + n), this.end);
      this.end += n;
      off += n;
    }
  }

  private grow(need: number): void {
    const max = WINDOW_SIZE + BLOCK_MAX * 8;
    if (this.buf.length >= max) return;
    const want = this.end + need;
    let cap = this.buf.length > 0 ? this.buf.length : Math.min(WINDOW_SIZE, BLOCK_MAX * 2);
    while (cap < want && cap < max) cap <<= 1;
    if (cap === this.buf.length) return;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.end));
    this.buf = next;
    this.dv = new DataView(next.buffer, next.byteOffset, next.byteLength);
  }

  private compact(): void {
    if (this.hist <= WINDOW_SIZE) return;
    const drop = this.hist - WINDOW_SIZE;
    this.buf.copyWithin(0, drop, this.end);
    this.end -= drop;
    this.hist -= drop;
    if (this.state === null) {
      this.state = createHashState(WINDOW_SIZE);
    } else {
      resetHashState(this.state);
    }
    if (this.hist >= MIN_MATCH) {
      insertThrough(this.end, this.dv, this.hist - 1, this.state);
    }
  }
}

/**
 * A `TransformStream` that compresses bytes with {@link Compress}.
 *
 * ```ts
 * readable.pipeThrough(compressStream());
 * ```
 *
 * `TransformStream` is referenced lazily inside the factory so importing this
 * module still works where the host API is absent. Never `extends` it.
 */
export function compressStream(): TransformStream<Uint8Array, Uint8Array> {
  let enc: Compress | undefined;
  return new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      enc = new Compress((chunk) => {
        if (chunk.length > 0) controller.enqueue(chunk);
      });
    },
    transform(chunk) {
      enc?.push(chunk);
    },
    flush() {
      enc?.push(new Uint8Array(0), true);
    },
  });
}

export type { ZstdStreamHandler };
