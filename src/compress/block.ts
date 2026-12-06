/**
 * Multi-sequence compressed block packing: literals + predefined-FSE sequences.
 * Literals encoding is injected so Fast never imports Huffman.
 */

import type { SequenceCodeTable } from "./fse-tables.js";
import { getPredefinedFseTables, buildStatePath, type FseDecodeTable } from "./fse.js";

/** Parallel typed arrays holding a block's sequences without per-sequence objects. */
export type SequenceBuffer = {
  ll: Uint32Array;
  ml: Uint32Array;
  /** Encoded offset_value: 1..3 repeat codes, ≥4 distance + 3. */
  of: Uint32Array;
  count: number;
  // Reusable scratch arrays for `buildSequenceSection` (sized lazily on demand).
  llCodes: Uint8Array;
  llExtraN: Uint8Array;
  llExtraV: Uint32Array;
  mlCodes: Uint8Array;
  mlExtraN: Uint8Array;
  mlExtraV: Uint32Array;
  ofCodes: Uint8Array;
  ofExtraN: Uint8Array;
  ofExtraV: Uint32Array;
  bsBuf: Uint8Array;
};

export function createSequenceBuffer(initialCapacity = 2048): SequenceBuffer {
  return {
    ll: new Uint32Array(initialCapacity),
    ml: new Uint32Array(initialCapacity),
    of: new Uint32Array(initialCapacity),
    count: 0,
    llCodes: new Uint8Array(0),
    llExtraN: new Uint8Array(0),
    llExtraV: new Uint32Array(0),
    mlCodes: new Uint8Array(0),
    mlExtraN: new Uint8Array(0),
    mlExtraV: new Uint32Array(0),
    ofCodes: new Uint8Array(0),
    ofExtraN: new Uint8Array(0),
    ofExtraV: new Uint32Array(0),
    bsBuf: new Uint8Array(0),
  };
}

function ensurePackScratch(buf: SequenceBuffer, n: number): void {
  if (buf.llCodes.length < n) {
    let cap = buf.llCodes.length || 2048;
    while (cap < n) cap <<= 1;
    buf.llCodes = new Uint8Array(cap);
    buf.llExtraN = new Uint8Array(cap);
    buf.llExtraV = new Uint32Array(cap);
    buf.mlCodes = new Uint8Array(cap);
    buf.mlExtraN = new Uint8Array(cap);
    buf.mlExtraV = new Uint32Array(cap);
    buf.ofCodes = new Uint8Array(cap);
    buf.ofExtraN = new Uint8Array(cap);
    buf.ofExtraV = new Uint32Array(cap);
  }
  const needBs = n * 11 + 8;
  if (buf.bsBuf.length < needBs) {
    buf.bsBuf = new Uint8Array(needBs);
  }
}

export function pushSequence(
  buf: SequenceBuffer,
  litLen: number,
  offset: number,
  matchLen: number,
): void {
  const i = buf.count;
  if (i >= buf.ll.length) {
    const nextCap = buf.ll.length << 1;
    const ll = new Uint32Array(nextCap);
    const ml = new Uint32Array(nextCap);
    const of = new Uint32Array(nextCap);
    ll.set(buf.ll);
    ml.set(buf.ml);
    of.set(buf.of);
    buf.ll = ll;
    buf.ml = ml;
    buf.of = of;
  }
  buf.ll[i] = litLen;
  buf.of[i] = offset;
  buf.ml[i] = matchLen;
  buf.count = i + 1;
}

/** Builds a literals section (raw/RLE and optionally Huffman). */
export type LiteralsEncoder = (literals: Uint8Array) => Uint8Array;

/**
 * Chooses the Compression_Mode for one sequence code stream. Injected so the
 * custom-table machinery stays out of the Fast module graph.
 */
export type SequenceTableSelector = (
  codes: Uint8Array,
  maxSymbolValue: number,
  maxTableLog: number,
  predefined: FseDecodeTable,
) => SequenceCodeTable;

/** Max Accuracy_Log the format allows per code stream. */
const LL_MAX_TABLE_LOG = 9;
const OF_MAX_TABLE_LOG = 8;
const ML_MAX_TABLE_LOG = 9;
/** Highest code value each stream can carry. */
const LL_MAX_SYMBOL = 35;
const OF_MAX_SYMBOL = 28;
const ML_MAX_SYMBOL = 52;

/** Fast's policy: always the predefined tables, no description bytes. */
export const usePredefinedTables: SequenceTableSelector = (
  _codes,
  _maxSymbolValue,
  _maxTableLog,
  predefined,
) => ({ mode: 0, table: predefined, description: EMPTY_DESCRIPTION });

const EMPTY_DESCRIPTION = new Uint8Array(0);

const LL_BASELINE = [
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 16, 18, 20, 22, 24, 28, 32, 40, 48, 64, 128, 256,
  512, 1024, 2048, 4096, 8192, 16384, 32768, 65536,
] as const;
const LL_BITS = [
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9, 10, 11, 12,
  13, 14, 15, 16,
] as const;
const ML_BASELINE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28,
  29, 30, 31, 32, 33, 34, 35, 37, 39, 41, 43, 47, 51, 59, 67, 83, 99, 131, 259, 515, 1027, 2051,
  4099, 8195, 16387, 32771, 65539,
] as const;
const ML_BITS = [
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1,
  1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
] as const;

/** O(1) code lookup for literal lengths 0..127 (covers >99% of sequences). */
const LL_CODE_LUT = new Uint8Array(128);
for (let v = 0; v < 128; v++) {
  if (v <= 15) {
    LL_CODE_LUT[v] = v;
  } else {
    for (let code = 16; code < LL_BASELINE.length; code++) {
      const base = LL_BASELINE[code]!;
      if (v >= base && v < base + (1 << LL_BITS[code]!)) {
        LL_CODE_LUT[v] = code;
        break;
      }
    }
  }
}

/** O(1) code lookup for match lengths 0..130 (covers >99% of sequences). */
const ML_CODE_LUT = new Uint8Array(131);
for (let v = 3; v < 131; v++) {
  if (v <= 34) {
    ML_CODE_LUT[v] = v - 3;
  } else {
    for (let code = 32; code < ML_BASELINE.length; code++) {
      const base = ML_BASELINE[code]!;
      if (v >= base && v < base + (1 << ML_BITS[code]!)) {
        ML_CODE_LUT[v] = code;
        break;
      }
    }
  }
}

/**
 * Write LL/ML/OF code + extra bits into parallel arrays (no per-seq objects).
 * Returns false only if the offset code exceeds the format max (28).
 */
function encodeSeqCodes(
  litLen: number,
  matchLen: number,
  offsetValue: number,
  llCodes: Uint8Array,
  llExtraN: Uint8Array,
  llExtraV: Uint32Array,
  mlCodes: Uint8Array,
  mlExtraN: Uint8Array,
  mlExtraV: Uint32Array,
  ofCodes: Uint8Array,
  ofExtraN: Uint8Array,
  ofExtraV: Uint32Array,
  i: number,
): boolean {
  // Literal length code
  if (litLen <= 15) {
    llCodes[i] = litLen;
    llExtraN[i] = 0;
    llExtraV[i] = 0;
  } else if (litLen < 128) {
    const code = LL_CODE_LUT[litLen]!;
    llCodes[i] = code;
    llExtraN[i] = LL_BITS[code]!;
    llExtraV[i] = litLen - LL_BASELINE[code]!;
  } else {
    let llCode = 35;
    let llN = 16;
    let llExtra = litLen > 65536 ? litLen - 65536 : 0;
    for (let code = 26; code < LL_BASELINE.length; code++) {
      const base = LL_BASELINE[code]!;
      const n = LL_BITS[code]!;
      if (litLen >= base && litLen < base + (1 << n)) {
        llCode = code;
        llN = n;
        llExtra = litLen - base;
        break;
      }
    }
    llCodes[i] = llCode;
    llExtraN[i] = llN;
    llExtraV[i] = llExtra;
  }

  // Match length code (full match length; codes 0..31 → lengths 3..34, 0 extra).
  if (matchLen < 3) {
    mlCodes[i] = 0;
    mlExtraN[i] = 0;
    mlExtraV[i] = 0;
  } else if (matchLen <= 34) {
    mlCodes[i] = matchLen - 3;
    mlExtraN[i] = 0;
    mlExtraV[i] = 0;
  } else if (matchLen < 131) {
    const code = ML_CODE_LUT[matchLen]!;
    mlCodes[i] = code;
    mlExtraN[i] = ML_BITS[code]!;
    mlExtraV[i] = matchLen - ML_BASELINE[code]!;
  } else {
    let mlCode = 52;
    let mlN = 16;
    let mlExtra = matchLen > 65539 ? matchLen - 65539 : 0;
    for (let code = 43; code < ML_BASELINE.length; code++) {
      const base = ML_BASELINE[code]!;
      const n = ML_BITS[code]!;
      if (matchLen >= base && matchLen < base + (1 << n)) {
        mlCode = code;
        mlN = n;
        mlExtra = matchLen - base;
        break;
      }
    }
    mlCodes[i] = mlCode;
    mlExtraN[i] = mlN;
    mlExtraV[i] = mlExtra;
  }

  // Offset code
  if (offsetValue < 1) {
    ofCodes[i] = 0;
    ofExtraN[i] = 0;
    ofExtraV[i] = 0;
    return true;
  }
  const ofCode = 31 - Math.clz32(offsetValue);
  if (ofCode > 28) return false;
  ofCodes[i] = ofCode;
  ofExtraN[i] = ofCode;
  ofExtraV[i] = offsetValue - (1 << ofCode);
  return true;
}

function writeBlockHeader(last: boolean, blockType: 0 | 1 | 2, size: number): Uint8Array {
  const header = (last ? 1 : 0) | (blockType << 1) | (size << 3);
  return new Uint8Array([header & 0xff, (header >>> 8) & 0xff, (header >>> 16) & 0xff]);
}

export function writeRawBlock(
  data: Uint8Array,
  start: number,
  size: number,
  last: boolean,
): Uint8Array {
  const header = writeBlockHeader(last, 0, size);
  const out = new Uint8Array(3 + size);
  out.set(header, 0);
  if (size > 0) out.set(data.subarray(start, start + size), 3);
  return out;
}

export function writeRLEBlock(value: number, size: number, last: boolean): Uint8Array {
  const header = writeBlockHeader(last, 1, size);
  return new Uint8Array([header[0] ?? 0, header[1] ?? 0, header[2] ?? 0, value & 0xff]);
}

function encodeNumSequences(n: number): Uint8Array | null {
  if (n < 0 || n > 0xffff + 0x7f00) return null;
  if (n < 128) return new Uint8Array([n & 0xff]);
  if (n < 0x7f00) {
    return new Uint8Array([(((n >>> 8) & 0x7f) + 0x80) & 0xff, n & 0xff]);
  }
  const v = n - 0x7f00;
  return new Uint8Array([0xff, v & 0xff, (v >>> 8) & 0xff]);
}

function buildSequenceSection(
  sequences: SequenceBuffer,
  selectTables: SequenceTableSelector,
): Uint8Array | null {
  const n = sequences.count;
  if (n === 0) return new Uint8Array([0]);
  ensurePackScratch(sequences, n);
  const seqLL = sequences.ll;
  const seqML = sequences.ml;
  const seqOF = sequences.of;
  const llCodes = sequences.llCodes.subarray(0, n);
  const llExtraN = sequences.llExtraN;
  const llExtraV = sequences.llExtraV;
  const mlCodes = sequences.mlCodes.subarray(0, n);
  const mlExtraN = sequences.mlExtraN;
  const mlExtraV = sequences.mlExtraV;
  const ofCodes = sequences.ofCodes.subarray(0, n);
  const ofExtraN = sequences.ofExtraN;
  const ofExtraV = sequences.ofExtraV;

  for (let i = 0; i < n; i++) {
    if (
      !encodeSeqCodes(
        seqLL[i]!,
        seqML[i]!,
        seqOF[i]!,
        llCodes,
        llExtraN,
        llExtraV,
        mlCodes,
        mlExtraN,
        mlExtraV,
        ofCodes,
        ofExtraN,
        ofExtraV,
        i,
      )
    ) {
      return null;
    }
  }

  const predefined = getPredefinedFseTables();
  const llSel = selectTables(llCodes, LL_MAX_SYMBOL, LL_MAX_TABLE_LOG, predefined.ll);
  const ofSel = selectTables(ofCodes, OF_MAX_SYMBOL, OF_MAX_TABLE_LOG, predefined.of);
  const mlSel = selectTables(mlCodes, ML_MAX_SYMBOL, ML_MAX_TABLE_LOG, predefined.ml);
  const ll = llSel.table;
  const of = ofSel.table;
  const ml = mlSel.table;
  const llPath = buildStatePath(llCodes, ll);
  const ofPath = buildStatePath(ofCodes, of);
  const mlPath = buildStatePath(mlCodes, ml);
  if (!llPath || !ofPath || !mlPath) return null;

  // Write the reverse sequence bitstream directly with inlined register locals
  // (no closure context boxing). Max bits per sequence: 86 bits ≤ 11 B.
  const bsBuf = sequences.bsBuf;
  let wp = 0;
  let bc = 0;
  let bcnt = 0;

  const llStates = llPath.states;
  const mlStates = mlPath.states;
  const ofStates = ofPath.states;
  const llUpd = llPath.updateBits;
  const mlUpd = mlPath.updateBits;
  const ofUpd = ofPath.updateBits;
  const llNB = ll.numBits;
  const mlNB = ml.numBits;
  const ofNB = of.numBits;

  for (let i = n - 1; i >= 0; i--) {
    if (i !== n - 1) {
      // OF / ML / LL FSE state updates (each ≤ 9 bits; bcnt stays ≤ 23).
      let bits = ofNB[ofStates[i]!]!;
      if (bits > 0) {
        bc |= ofUpd[i]! << bcnt;
        bcnt += bits;
      }
      bits = mlNB[mlStates[i]!]!;
      if (bits > 0) {
        bc |= mlUpd[i]! << bcnt;
        bcnt += bits;
      }
      if (bcnt >= 16) {
        bsBuf[wp++] = bc & 0xff;
        bsBuf[wp++] = (bc >>> 8) & 0xff;
        bc >>>= 16;
        bcnt -= 16;
      }
      bits = llNB[llStates[i]!]!;
      if (bits > 0) {
        bc |= llUpd[i]! << bcnt;
        bcnt += bits;
      }
      while (bcnt >= 8) {
        bsBuf[wp++] = bc & 0xff;
        bc >>>= 8;
        bcnt -= 8;
      }
    }
    // LL extra (0..16 bits).
    const lxn = llExtraN[i]!;
    if (lxn > 0) {
      bc |= llExtraV[i]! << bcnt;
      bcnt += lxn;
      while (bcnt >= 8) {
        bsBuf[wp++] = bc & 0xff;
        bc >>>= 8;
        bcnt -= 8;
      }
    }
    // ML extra (0..16 bits).
    const mxn = mlExtraN[i]!;
    if (mxn > 0) {
      bc |= mlExtraV[i]! << bcnt;
      bcnt += mxn;
      while (bcnt >= 8) {
        bsBuf[wp++] = bc & 0xff;
        bc >>>= 8;
        bcnt -= 8;
      }
    }
    // OF extra (0..28 bits; split >16 so bcnt + take <= 23).
    const oxn = ofExtraN[i]!;
    if (oxn > 0) {
      const oxv = ofExtraV[i]!;
      if (oxn <= 16) {
        bc |= oxv << bcnt;
        bcnt += oxn;
        while (bcnt >= 8) {
          bsBuf[wp++] = bc & 0xff;
          bc >>>= 8;
          bcnt -= 8;
        }
      } else {
        bc |= (oxv & 0xffff) << bcnt;
        bcnt += 16;
        while (bcnt >= 8) {
          bsBuf[wp++] = bc & 0xff;
          bc >>>= 8;
          bcnt -= 8;
        }
        const rem = oxn - 16;
        bc |= (oxv >>> 16) << bcnt;
        bcnt += rem;
        while (bcnt >= 8) {
          bsBuf[wp++] = bc & 0xff;
          bc >>>= 8;
          bcnt -= 8;
        }
      }
    }
  }
  // Initial states in reverse of decode order (decode reads LL, OF, ML).
  bc |= mlStates[0]! << bcnt;
  bcnt += ml.tableLog;
  while (bcnt >= 8) {
    bsBuf[wp++] = bc & 0xff;
    bc >>>= 8;
    bcnt -= 8;
  }
  bc |= ofStates[0]! << bcnt;
  bcnt += of.tableLog;
  while (bcnt >= 8) {
    bsBuf[wp++] = bc & 0xff;
    bc >>>= 8;
    bcnt -= 8;
  }
  bc |= llStates[0]! << bcnt;
  bcnt += ll.tableLog;
  while (bcnt >= 8) {
    bsBuf[wp++] = bc & 0xff;
    bc >>>= 8;
    bcnt -= 8;
  }
  // End marker bit (1).
  bc |= 1 << bcnt;
  bcnt += 1;
  if (bcnt >= 8) {
    bsBuf[wp++] = bc & 0xff;
    bc >>>= 8;
    bcnt -= 8;
  }
  if (bcnt > 0) {
    bsBuf[wp++] = bc & 0xff;
  }

  const numBytes = encodeNumSequences(n);
  if (!numBytes) return null;
  // Symbol_Compression_Modes: LL bits 6-7, OF bits 4-5, ML bits 2-3, low two
  // bits reserved zero. Descriptions follow in that same order.
  const modes = (llSel.mode << 6) | (ofSel.mode << 4) | (mlSel.mode << 2);
  const descLen = llSel.description.length + ofSel.description.length + mlSel.description.length;
  const out = new Uint8Array(numBytes.length + 1 + descLen + wp);
  out.set(numBytes, 0);
  let q = numBytes.length;
  out[q++] = modes;
  out.set(llSel.description, q);
  q += llSel.description.length;
  out.set(ofSel.description, q);
  q += ofSel.description.length;
  out.set(mlSel.description, q);
  q += mlSel.description.length;
  out.set(bsBuf.subarray(0, wp), q);
  return out;
}

/**
 * Build a compressed block (type 2). Returns null if packing fails.
 */
export function writeCompressedBlock(
  literals: Uint8Array,
  sequences: SequenceBuffer,
  last: boolean,
  encodeLiterals: LiteralsEncoder,
  selectTables: SequenceTableSelector,
): Uint8Array | null {
  const litSection = encodeLiterals(literals);
  const seqSection = buildSequenceSection(sequences, selectTables);
  if (!seqSection) return null;
  const payloadLen = litSection.length + seqSection.length;
  if (payloadLen > 128 * 1024) return null;
  const out = new Uint8Array(3 + payloadLen);
  out.set(writeBlockHeader(last, 2, payloadLen), 0);
  out.set(litSection, 3);
  out.set(seqSection, 3 + litSection.length);
  return out;
}
