// PNG Squeeze — a lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// Pipeline per image: decode the stored input PNG, reduce the colour type
// (palette / grey / grey+alpha / RGB / RGBA, with a tRNS key when the image
// has a single fully-transparent value), choose each row's filter with a
// cost model, then compress the filtered bytes with an original optimal-
// parsing DEFLATE encoder (hash-chain LZ77 search, shortest-path parse with
// two refinement passes, per-block dynamic Huffman codes), keeping the
// smallest of the tried encodings. Everything is deterministic: fixed
// iteration counts, no clock, no randomness.
//
// Node 22, erasable TypeScript only, Node built-ins only.
import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------------------
// PNG container: CRC-32, Adler-32, chunk assembly, decoding.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s: string): Uint8Array => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = SIG.length;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paethPredict(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array;
}

/** Decode any bit-depth-8 non-interlaced PNG of colour type 0/2/3/4/6 to RGBA. */
function decodePng(bytes: Uint8Array): Decoded {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIG.length;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colourType = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType] as number;
  const stride = width * channels;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  const bpp = channels;
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paethPredict(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = (palette as Uint8Array).length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = (palette as Uint8Array)[e * 3];
      lut[e * 4 + 1] = (palette as Uint8Array)[e * 3 + 1];
      lut[e * 4 + 2] = (palette as Uint8Array)[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis and colour-type reduction.
// ---------------------------------------------------------------------------

interface Colour {
  r: number;
  g: number;
  b: number;
  a: number;
  word: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when more than 256 distinct colours
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours: Colour[] | null = null;
  if (!many) {
    colours = [];
    for (const [c, count] of counts) {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      colours.push({ r: b[0], g: b[1], b: b[2], a: b[3], word: c, count });
    }
  }
  return { opaque, grey, colours };
}

/** The one fully-transparent value the image may key by tRNS (grey or RGB). */
function transparentKey(rgba: Uint8Array, grey: boolean): number {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): Form {
  const lum = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]) as number;
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function channelSamples(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/** Every lossless form worth trying for an image. */
function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? -1 : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({ colourType: ct, bpp, samples: channelSamples(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------------------
// Row filtering and filter choice.
// ---------------------------------------------------------------------------

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredict(a, b, c);
    }
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

/**
 * Filter every row of `samples` by `choice`: a fixed filter (0-4), 'minsum'
 * (least signed-sum), 'pairs' (fewest distinct byte pairs), 'entropy'
 * (least estimated bits under `costTable`, a per-byte cost in 1/256 bit), or
 * 'brute' (each row the filter whose zlib level-4 stream, with the previous
 * 32 KiB as dictionary, is smallest).
 */
function filtered(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: number | string,
  costTable: Uint32Array | null = null,
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'pairs') cost = pairsOf(trial[t], seen, ++stamp);
      else if (choice === 'brute') {
        const before = raw.subarray(Math.max(0, at - 32768), at);
        const row = new Uint8Array(stride + 1);
        row[0] = t;
        row.set(trial[t], 1);
        cost = deflateSync(row, before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      } else {
        // entropy: sum of per-byte costs from the table (1/256 bit units)
        const ct = costTable as Uint32Array;
        let s = 0;
        for (let i = 0; i < trial[t].length; i++) s += ct[trial[t][i]];
        cost = s;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

/** Byte costs (1/256 bit) from a filtered stream's byte frequencies. */
function byteCostTable(raw: Uint8Array): Uint32Array {
  const freq = new Float64Array(256);
  for (let i = 0; i < raw.length; i++) freq[raw[i]]++;
  const total = raw.length + 256;
  const table = new Uint32Array(256);
  for (let b = 0; b < 256; b++) table[b] = Math.round((-Math.log2((freq[b] + 1) / total)) * 256);
  return table;
}

const chunkBytes = (form: Form): number =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** Screen a filtered stream with zlib level 6; returns stream bytes + chunk overhead. */
function screenBytes(data: Uint8Array, form: Form): number {
  return deflateSync(data, { level: 6, memLevel: 8 }).length + chunkBytes(form);
}

// ---------------------------------------------------------------------------
// DEFLATE: an original optimal-parsing encoder (hash-chain LZ77 search,
// shortest-path parse refined over two passes, per-block dynamic Huffman).
// ---------------------------------------------------------------------------

const WSIZE = 32768;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MIN_MATCH = 3;
const MAX_MATCH = 258;
const BLOCK_SIZE = 262144;
/** Optimal-parse refinement passes after the greedy seed. */
const OPT_ITERS = 2;
const MAX_CHAIN = 256;
/** A match at distance <= NEAR_DIST is tracked separately: the optimal parse
 * tries both it and the longest match, since a slightly shorter match at a
 * much cheaper distance often wins. */
const NEAR_DIST = 48;

// RFC 1951 length / distance symbol tables.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const DIST_SYM = (() => {
  const t = new Int32Array(WSIZE + 1);
  let s = 0;
  for (let d = 1; d <= WSIZE; d++) {
    while (s < 29 && DIST_BASE[s + 1] <= d) s++;
    t[d] = s;
  }
  return t;
})();
const LEN_SYM = (() => {
  const t = new Int32Array(MAX_MATCH + 1);
  for (let l = 3; l <= MAX_MATCH; l++) {
    let s = 0;
    while (s < 28 && LEN_BASE[s + 1] <= l) s++;
    t[l] = s;
  }
  return t;
})();

function hash3(data: Uint8Array, i: number): number {
  return ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK;
}

/** Length-limited Huffman code lengths from symbol frequencies (maxLen bits). */
function huffmanLengths(freq: Int32Array, nSyms: number, maxLen: number): Int32Array {
  const lengths = new Int32Array(nSyms);
  let nonzero = 0;
  let only = -1;
  for (let s = 0; s < nSyms; s++) {
    if (freq[s] > 0) {
      nonzero++;
      only = s;
    }
  }
  if (nonzero === 0) return lengths;
  if (nonzero === 1) {
    lengths[only] = 1;
    return lengths;
  }
  // Build a Huffman tree with a min-heap ordered by (frequency, depth, index).
  const maxNodes = 2 * nSyms;
  const nodeFreq = new Float64Array(maxNodes);
  const nodeDepth = new Int32Array(maxNodes);
  const dad = new Int32Array(maxNodes).fill(-1);
  const heap: number[] = [];
  const less = (a: number, b: number): boolean =>
    nodeFreq[a] !== nodeFreq[b]
      ? nodeFreq[a] < nodeFreq[b]
      : nodeDepth[a] !== nodeDepth[b]
        ? nodeDepth[a] < nodeDepth[b]
        : a < b;
  const push = (v: number): void => {
    heap.push(v);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i], heap[p])) break;
      const t = heap[i];
      heap[i] = heap[p];
      heap[p] = t;
      i = p;
    }
  };
  const pop = (): number => {
    const top = heap[0];
    const last = heap.pop() as number;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        const t = heap[i];
        heap[i] = heap[m];
        heap[m] = t;
        i = m;
      }
    }
    return top;
  };
  for (let s = 0; s < nSyms; s++) {
    if (freq[s] > 0) {
      nodeFreq[s] = freq[s];
      nodeDepth[s] = 0;
      push(s);
    }
  }
  let next = nSyms;
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    nodeFreq[next] = nodeFreq[a] + nodeFreq[b];
    nodeDepth[next] = Math.max(nodeDepth[a], nodeDepth[b]) + 1;
    dad[a] = next;
    dad[b] = next;
    push(next);
    next++;
  }
  const root = heap[0];
  // Lengths are the leaf depths; count overflow past maxLen.
  const blCount = new Int32Array(maxLen + 1);
  let overflow = 0;
  for (let s = 0; s < nSyms; s++) {
    if (freq[s] === 0) continue;
    let len = 0;
    let n = s;
    while (n !== root) {
      n = dad[n];
      len++;
    }
    if (len > maxLen) {
      len = maxLen;
      overflow++;
    }
    lengths[s] = len;
    blCount[len]++;
  }
  if (overflow > 0) {
    // Rebalance: move one leaf down a level and drop one overflowed leaf,
    // keeping the Kraft sum at 1 (the classic overflow repair).
    let guard = 0;
    while (overflow > 0 && guard++ < 10000) {
      let bits = maxLen - 1;
      while (bits > 0 && blCount[bits] === 0) bits--;
      if (bits === 0) break;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxLen]--;
      overflow -= 2;
    }
    if (overflow > 0) {
      // Extremely skewed distribution: fall back to flat lengths.
      const flat = Math.max(1, Math.ceil(Math.log2(nonzero)));
      for (let s = 0; s < nSyms; s++) if (freq[s] > 0) lengths[s] = flat;
      return lengths;
    }
    // Reassign the repaired length multiset: shortest lengths to the
    // most frequent symbols (deterministic order).
    const order = [];
    for (let s = 0; s < nSyms; s++) if (freq[s] > 0) order.push(s);
    order.sort((a, b) => freq[b] - freq[a] || a - b);
    let oi = 0;
    for (let bits = 1; bits <= maxLen; bits++) {
      for (let k = 0; k < blCount[bits]; k++) lengths[order[oi++]] = bits;
    }
  }
  return lengths;
}

/** Reverse the low `len` bits of `v` (DEFLATE emits Huffman codes most-significant bit first). */
function revBits(v: number, len: number): number {
  let r = 0;
  for (let k = 0; k < len; k++) {
    r = (r << 1) | (v & 1);
    v >>>= 1;
  }
  return r;
}

/** Canonical Huffman codes from code lengths, bit-reversed for LSB-first output. */
function canonicalCodes(lengths: Int32Array, nSyms: number): Int32Array {
  const codes = new Int32Array(nSyms);
  const blCount = new Int32Array(16);
  for (let s = 0; s < nSyms; s++) if (lengths[s] > 0) blCount[lengths[s]]++;
  let code = 0;
  const nextCode = new Int32Array(16);
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let s = 0; s < nSyms; s++) {
    const len = lengths[s];
    if (len > 0) codes[s] = revBits(nextCode[len]++, len);
  }
  return codes;
}

/** Check a length set is a complete prefix code (Kraft sum exactly 1). */
function lengthsComplete(lengths: Int32Array, nSyms: number, maxLen: number): boolean {
  let sum = 0;
  let count = 0;
  for (let s = 0; s < nSyms; s++) {
    if (lengths[s] > 0) {
      if (lengths[s] > maxLen) return false;
      sum += 1 << (maxLen - lengths[s]);
      count++;
    }
  }
  return count >= 2 && sum === 1 << maxLen;
}

interface BitWriter {
  buf: Uint8Array;
  pos: number;
  bitBuf: number;
  bitCnt: number;
}

function bwEnsure(bw: BitWriter, extra: number): void {
  if (bw.pos + extra + 8 > bw.buf.length) {
    const nb = new Uint8Array(Math.max(bw.buf.length * 2, bw.pos + extra + 1024));
    nb.set(bw.buf.subarray(0, bw.pos));
    bw.buf = nb;
  }
}

function bwBits(bw: BitWriter, value: number, count: number): void {
  bw.bitBuf |= (value & ((1 << count) - 1)) << bw.bitCnt;
  bw.bitCnt += count;
  while (bw.bitCnt >= 8) {
    bwEnsure(bw, 1);
    bw.buf[bw.pos++] = bw.bitBuf & 0xff;
    bw.bitBuf >>>= 8;
    bw.bitCnt -= 8;
  }
}

function bwAlign(bw: BitWriter): void {
  if (bw.bitCnt > 0) {
    bwEnsure(bw, 1);
    bw.buf[bw.pos++] = bw.bitBuf & 0xff;
    bw.bitBuf = 0;
    bw.bitCnt = 0;
  }
}

/** A parsed block: tokens (literal byte, or match length in tokLen with distance in tokDist). */
interface Parse {
  tokLen: Int32Array; // 0 = literal, else match length
  tokVal: Int32Array; // literal byte, or match distance
  nTok: number;
  llCount: Int32Array;
  dCount: Int32Array;
}

/** Longest match at block position i (hash h already computed). */
function longestMatch(
  data: Uint8Array,
  i: number,
  h: number,
  maxLen: number,
  head: Int32Array,
  prev: Int32Array,
): { len: number; dist: number; nLen: number; nDist: number } {
  let bestLen = 0;
  let bestDist = 0;
  let nLen = 0;
  let nDist = 0;
  let p = head[h];
  const floor = i - WSIZE;
  let steps = 0;
  while (p >= 0 && p > floor && steps < MAX_CHAIN) {
    const dist = i - p;
    if (dist <= NEAR_DIST) {
      // Near candidate: gate on nLen so a shorter near match is still found.
      if (data[p + nLen] === data[i + nLen]) {
        let l = 0;
        while (l < maxLen && data[p + l] === data[i + l]) l++;
        if (l > nLen) {
          nLen = l;
          nDist = dist;
        }
        if (l > bestLen) {
          bestLen = l;
          bestDist = dist;
          if (l >= maxLen) break;
        }
      }
    } else if (data[p + bestLen] === data[i + bestLen]) {
      let l = 0;
      while (l < maxLen && data[p + l] === data[i + l]) l++;
      if (l > bestLen) {
        bestLen = l;
        bestDist = dist;
        if (l >= maxLen) break;
      }
    }
    p = prev[p & (WSIZE - 1)];
    steps++;
    if (bestLen >= 64 && steps >= 16) break;
    if (bestLen >= 32 && steps >= 32) break;
  }
  return { len: bestLen, dist: bestDist, nLen, nDist };
}

/**
 * Find the longest match at every position of data[lo, hi) in one sweep,
 * storing lengths and distances (0 when no match of 3 or more). `head`/`prev`
 * hold the match state for positions before lo and are advanced past hi, so
 * the next block's sweep continues the same window. The sweep is the only
 * pass that walks hash chains; the parses below just read these arrays.
 */
function findMatches(
  data: Uint8Array,
  lo: number,
  hi: number,
  head: Int32Array,
  prev: Int32Array,
  lenArr: Int32Array,
  distArr: Int32Array,
  lenArr2?: Int32Array,
  distArr2?: Int32Array,
): void {
  for (let i = lo; i < hi; i++) {
    const r = i - lo;
    if (i + 2 < hi) {
      const m = longestMatch(data, i, hash3(data, i), Math.min(MAX_MATCH, hi - i), head, prev);
      lenArr[r] = m.len;
      distArr[r] = m.dist;
      if (lenArr2) {
        lenArr2[r] = m.nLen;
        distArr2[r] = m.nDist;
      }
    } else {
      lenArr[r] = 0;
      distArr[r] = 0;
      if (lenArr2) {
        lenArr2[r] = 0;
        distArr2[r] = 0;
      }
    }
    if (i + 2 < data.length) {
      const h = hash3(data, i);
      prev[i & (WSIZE - 1)] = head[h];
      head[h] = i;
    }
  }
}

/**
 * Greedy parse of data[lo, hi) from precomputed matches, only to seed
 * symbol statistics. Positions are absolute; the parse is block-local.
 */
function greedyParse(data: Uint8Array, lo: number, hi: number, lenArr: Int32Array, distArr: Int32Array): Parse {
  const n = hi - lo;
  const cap = n + 1;
  const tokLen = new Int32Array(cap);
  const tokVal = new Int32Array(cap);
  const llCount = new Int32Array(288);
  const dCount = new Int32Array(32);
  let nTok = 0;
  let i = lo;
  while (i < hi) {
    const r = i - lo;
    const len = lenArr[r];
    if (len >= MIN_MATCH) {
      const dist = distArr[r];
      tokLen[nTok] = len;
      tokVal[nTok] = dist;
      nTok++;
      llCount[257 + LEN_SYM[len]]++;
      dCount[DIST_SYM[dist]]++;
      i += len;
    } else {
      tokLen[nTok] = 0;
      tokVal[nTok] = data[i];
      nTok++;
      llCount[data[i]]++;
      i++;
    }
  }
  llCount[256]++;
  return { tokLen, tokVal, nTok, llCount, dCount };
}

/**
 * Shortest-path (optimal) parse of data[lo, hi) under the given code lengths,
 * reading the precomputed longest matches. Considers, per position, the
 * literal and every length-symbol maximum up to the longest match found at
 * that position. Positions are absolute; the cost arrays are relative to lo.
 */
function optimalParse(
  data: Uint8Array,
  lo: number,
  hi: number,
  llLen: Int32Array,
  dLen: Int32Array,
  lenArr: Int32Array,
  distArr: Int32Array,
  lenArr2?: Int32Array,
  distArr2?: Int32Array,
): Parse {
  const n = hi - lo;
  const INF = 1 << 29;
  const cost = new Int32Array(n + 1);
  const choice = new Int32Array(n + 1);
  const distAt = new Int32Array(n + 1);
  cost.fill(INF);
  cost[0] = 0;
  for (let r = 0; r < n; r++) {
    const i = lo + r;
    const ci = cost[r];
    if (ci >= INF) continue;
    const lc = ci + llLen[data[i]];
    if (lc < cost[r + 1]) {
      cost[r + 1] = lc;
      choice[r + 1] = 0;
    }
    // Try both the longest match and the best near match: a slightly shorter
    // match at a much cheaper distance often wins.
    for (let opt = 0; opt < 2; opt++) {
      const mLen = opt === 0 ? lenArr[r] : lenArr2 ? lenArr2[r] : 0;
      if (mLen < MIN_MATCH) continue;
      const mDist = opt === 0 ? distArr[r] : (distArr2 as Int32Array)[r];
      if (opt === 1 && mDist === distArr[r]) continue;
      const dSym = DIST_SYM[mDist];
      const base = ci + dLen[dSym] + DIST_EXTRA[dSym];
      for (let s = 0; s < 29; s++) {
        const lb = LEN_BASE[s];
        if (lb > mLen) break;
        const L = Math.min(mLen, lb + ((1 << LEN_EXTRA[s]) - 1));
        const c = base + llLen[257 + s] + LEN_EXTRA[s];
        if (c < cost[r + L]) {
          cost[r + L] = c;
          choice[r + L] = L;
          distAt[r + L] = mDist;
        }
      }
    }
  }
  // Backtrack into tokens.
  const cap = n + 1;
  const tokLen = new Int32Array(cap);
  const tokVal = new Int32Array(cap);
  const llCount = new Int32Array(288);
  const dCount = new Int32Array(32);
  let nTok = 0;
  let j = n;
  const revLen: number[] = [];
  const revVal: number[] = [];
  while (j > 0) {
    const L = choice[j];
    if (L === 0) {
      revLen.push(0);
      revVal.push(data[lo + j - 1]);
      j--;
    } else {
      revLen.push(L);
      revVal.push(distAt[j]);
      j -= L;
    }
  }
  for (let k = revLen.length - 1; k >= 0; k--) {
    const L = revLen[k];
    const v = revVal[k];
    tokLen[nTok] = L;
    tokVal[nTok] = v;
    nTok++;
    if (L === 0) llCount[v]++;
    else {
      llCount[257 + LEN_SYM[L]]++;
      dCount[DIST_SYM[v]]++;
    }
  }
  llCount[256]++;
  return { tokLen, tokVal, nTok, llCount, dCount };
}

/** Bit cost of a parse under fixed Huffman codes. */
function fixedCost(parse: Parse): number {
  let bits = 0;
  for (let t = 0; t < parse.nTok; t++) {
    const L = parse.tokLen[t];
    if (L === 0) {
      const b = parse.tokVal[t];
      bits += b < 144 ? 8 : 9;
    } else {
      const s = LEN_SYM[L];
      bits += s < 23 ? 7 : 8; // length symbols 257-279: 7 bits, 280-285: 8
      bits += LEN_EXTRA[s];
      bits += 5; // distance: fixed 5 bits
      bits += DIST_EXTRA[DIST_SYM[parse.tokVal[t]]];
    }
  }
  bits += 7; // end of block (256)
  return bits;
}

/** Bit cost of a parse under dynamic Huffman codes with the given lengths. */
function dynamicCost(parse: Parse, llLen: Int32Array, dLen: Int32Array): number {
  let bits = 0;
  for (let t = 0; t < parse.nTok; t++) {
    const L = parse.tokLen[t];
    if (L === 0) bits += llLen[parse.tokVal[t]];
    else {
      const s = LEN_SYM[L];
      bits += llLen[257 + s] + LEN_EXTRA[s];
      const ds = DIST_SYM[parse.tokVal[t]];
      bits += dLen[ds] + DIST_EXTRA[ds];
    }
  }
  bits += llLen[256];
  return bits;
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** RLE-encode the combined code lengths; returns the (symbol, extra, extraBits) triples. */
function rleLengths(combined: Int32Array): { sym: number; extra: number; ebits: number }[] {
  const out: { sym: number; extra: number; ebits: number }[] = [];
  let i = 0;
  const m = combined.length;
  while (i < m) {
    const v = combined[i];
    if (v === 0) {
      let run = 0;
      while (i + run < m && combined[i + run] === 0) run++;
      i += run;
      while (run >= 3) {
        if (run >= 11) {
          const take = Math.min(run, 138);
          out.push({ sym: 18, extra: take - 11, ebits: 7 });
          run -= take;
        } else {
          const take = Math.min(run, 10);
          out.push({ sym: 17, extra: take - 3, ebits: 3 });
          run -= take;
        }
      }
      while (run > 0) {
        out.push({ sym: 0, extra: 0, ebits: 0 });
        run--;
      }
    } else {
      let run = 0;
      while (i + run < m && combined[i + run] === v) run++;
      out.push({ sym: v, extra: 0, ebits: 0 });
      run--;
      i++;
      while (run >= 3) {
        const take = Math.min(run, 6);
        out.push({ sym: 16, extra: take - 3, ebits: 2 });
        run -= take;
        i += take;
      }
      while (run > 0) {
        out.push({ sym: v, extra: 0, ebits: 0 });
        run--;
        i++;
      }
    }
  }
  return out;
}

/** Make sure the distance alphabet carries at least two codes. */
function ensureDistCodes(dCount: Int32Array): void {
  let used = 0;
  let only = -1;
  for (let s = 0; s < 32; s++) {
    if (dCount[s] > 0) {
      used++;
      only = s;
    }
  }
  if (used === 0) {
    dCount[0] = 1;
    dCount[1] = 1;
  } else if (used === 1) {
    dCount[only === 0 ? 1 : 0] = 1;
  }
}

/** Fixed Huffman (literal/length) code for symbol b: [bit-reversed code, bits]. */
function fixedLitLen(b: number): [number, number] {
  if (b < 144) return [revBits(0x30 + b, 8), 8];
  if (b < 256) return [revBits(0x190 + (b - 144), 9), 9];
  if (b < 280) return [revBits(b - 256, 7), 7];
  return [revBits(0xc0 + (b - 280), 8), 8];
}

function emitFixed(bw: BitWriter, parse: Parse, isLast: boolean): void {
  bwBits(bw, isLast ? 1 : 0, 1);
  bwBits(bw, 1, 2); // BTYPE 01
  for (let t = 0; t < parse.nTok; t++) {
    const L = parse.tokLen[t];
    if (L === 0) {
      const [code, bits] = fixedLitLen(parse.tokVal[t]);
      bwBits(bw, code, bits);
    } else {
      const s = LEN_SYM[L];
      const [code, bits] = fixedLitLen(257 + s);
      bwBits(bw, code, bits);
      if (LEN_EXTRA[s]) bwBits(bw, L - LEN_BASE[s], LEN_EXTRA[s]);
      const ds = DIST_SYM[parse.tokVal[t]];
      bwBits(bw, revBits(ds, 5), 5);
      if (DIST_EXTRA[ds]) bwBits(bw, parse.tokVal[t] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bwBits(bw, 0, 7); // end of block (256)
}

function emitDynamic(
  bw: BitWriter,
  parse: Parse,
  isLast: boolean,
  llLen: Int32Array,
  dLen: Int32Array,
): void {
  let hlit = 257;
  for (let s = 286; s >= 257; s--) {
    if (llLen[s] > 0) {
      hlit = s + 1;
      break;
    }
  }
  let hdist = 1;
  for (let s = 31; s >= 0; s--) {
    if (dLen[s] > 0) {
      hdist = s + 1;
      break;
    }
  }
  const combined = new Int32Array(hlit + hdist);
  combined.set(llLen.subarray(0, hlit), 0);
  combined.set(dLen.subarray(0, hdist), hlit);
  const rle = rleLengths(combined);
  const clFreq = new Int32Array(19);
  for (const t of rle) clFreq[t.sym]++;
  let clUsed = 0;
  for (let s = 0; s < 19; s++) if (clFreq[s] > 0) clUsed++;
  if (clUsed < 2) clFreq[clFreq[0] > 0 ? 1 : 0] = 1;
  const clLen = huffmanLengths(clFreq, 19, 7);
  let hclen = 4;
  for (let k = 18; k >= 4; k--) {
    if (clLen[CL_ORDER[k]] > 0) {
      hclen = k + 1;
      break;
    }
  }
  const llCode = canonicalCodes(llLen, 288);
  const dCode = canonicalCodes(dLen, 32);
  const clCode = canonicalCodes(clLen, 19);
  bwBits(bw, isLast ? 1 : 0, 1);
  bwBits(bw, 2, 2); // BTYPE 10
  bwBits(bw, hlit - 257, 5);
  bwBits(bw, hdist - 1, 5);
  bwBits(bw, hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bwBits(bw, clLen[CL_ORDER[k]], 3);
  for (const t of rle) {
    bwBits(bw, clCode[t.sym], clLen[t.sym]);
    if (t.ebits) bwBits(bw, t.extra, t.ebits);
  }
  for (let t = 0; t < parse.nTok; t++) {
    const L = parse.tokLen[t];
    if (L === 0) {
      const b = parse.tokVal[t];
      bwBits(bw, llCode[b], llLen[b]);
    } else {
      const s = LEN_SYM[L];
      bwBits(bw, llCode[257 + s], llLen[257 + s]);
      if (LEN_EXTRA[s]) bwBits(bw, L - LEN_BASE[s], LEN_EXTRA[s]);
      const ds = DIST_SYM[parse.tokVal[t]];
      bwBits(bw, dCode[ds], dLen[ds]);
      if (DIST_EXTRA[ds]) bwBits(bw, parse.tokVal[t] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bwBits(bw, llCode[256], llLen[256]);
}

function emitStored(bw: BitWriter, block: Uint8Array, isLast: boolean): void {
  let off = 0;
  do {
    const chunk = Math.min(65535, block.length - off);
    const last = isLast && off + chunk >= block.length;
    bwBits(bw, last ? 1 : 0, 1);
    bwBits(bw, 0, 2);
    bwAlign(bw);
    bwEnsure(bw, 4 + chunk);
    bw.buf[bw.pos++] = chunk & 0xff;
    bw.buf[bw.pos++] = (chunk >>> 8) & 0xff;
    bw.buf[bw.pos++] = ~chunk & 0xff;
    bw.buf[bw.pos++] = (~chunk >>> 8) & 0xff;
    bw.buf.set(block.subarray(off, off + chunk), bw.pos);
    bw.pos += chunk;
    off += chunk;
  } while (off < block.length);
}

/** Huffman lengths for the DP cost model: every symbol gets a pseudocount of 1, so a symbol the greedy parse never used still costs a sane number of bits instead of looking free (which would make the parse emit literals instead of matches). */
function costLengths(count: Int32Array, nSyms: number, maxLen: number): Int32Array {
  const c = new Int32Array(nSyms);
  for (let s = 0; s < nSyms; s++) c[s] = count[s] + 1;
  return huffmanLengths(c, nSyms, maxLen);
}

/** Encode one block (data[lo, hi)) into the bit writer. */
function emitBlock(
  bw: BitWriter,
  data: Uint8Array,
  lo: number,
  hi: number,
  isLast: boolean,
  head: Int32Array,
  prev: Int32Array,
  lenArr: Int32Array,
  distArr: Int32Array,
  lenArr2?: Int32Array,
  distArr2?: Int32Array,
): void {
  const n = hi - lo;
  // One match-finding sweep; the greedy and optimal parses read its results.
  findMatches(data, lo, hi, head, prev, lenArr, distArr, lenArr2, distArr2);
  let parse = greedyParse(data, lo, hi, lenArr, distArr);
  let llLen = costLengths(parse.llCount, 288, 15);
  let dLen = costLengths(parse.dCount, 32, 15);
  for (let it = 0; it < OPT_ITERS; it++) {
    parse = optimalParse(data, lo, hi, llLen, dLen, lenArr, distArr, lenArr2, distArr2);
    llLen = costLengths(parse.llCount, 288, 15);
    dLen = costLengths(parse.dCount, 32, 15);
  }
  llLen = huffmanLengths(parse.llCount, 288, 15);
  ensureDistCodes(parse.dCount);
  dLen = huffmanLengths(parse.dCount, 32, 15);
  const dynOk = lengthsComplete(llLen, 288, 15) && lengthsComplete(dLen, 32, 15);
  const fixedBits = 3 + fixedCost(parse);
  let dynBits = Infinity;
  if (dynOk) {
    // Header cost estimate: 14 bits + code-length lengths + RLE symbols.
    let hlit = 257;
    for (let s = 286; s >= 257; s--) {
      if (llLen[s] > 0) {
        hlit = s + 1;
        break;
      }
    }
    let hdist = 1;
    for (let s = 31; s >= 0; s--) {
      if (dLen[s] > 0) {
        hdist = s + 1;
        break;
      }
    }
    const combined = new Int32Array(hlit + hdist);
    combined.set(llLen.subarray(0, hlit), 0);
    combined.set(dLen.subarray(0, hdist), hlit);
    const rle = rleLengths(combined);
    const clFreq = new Int32Array(19);
    for (const t of rle) clFreq[t.sym]++;
    let clUsed = 0;
    for (let s = 0; s < 19; s++) if (clFreq[s] > 0) clUsed++;
    if (clUsed < 2) clFreq[clFreq[0] > 0 ? 1 : 0] = 1;
    const clLen = huffmanLengths(clFreq, 19, 7);
    if (lengthsComplete(clLen, 19, 7)) {
      let hdr = 3 + 5 + 5 + 4;
      let hclen = 4;
      for (let k = 18; k >= 4; k--) {
        if (clLen[CL_ORDER[k]] > 0) {
          hclen = k + 1;
          break;
        }
      }
      hdr += hclen * 3;
      for (const t of rle) hdr += clLen[t.sym] + t.ebits;
      dynBits = hdr + dynamicCost(parse, llLen, dLen);
    }
  }
  const storedBits = (n + 5 * Math.ceil(n / 65535) + 1) * 8;
  if (storedBits <= fixedBits && storedBits <= dynBits) {
    emitStored(bw, data.subarray(lo, hi), isLast);
  } else if (dynBits < fixedBits) {
    emitDynamic(bw, parse, isLast, llLen, dLen);
  } else {
    emitFixed(bw, parse, isLast);
  }
}

/** Compress bytes into one zlib stream with the custom DEFLATE encoder. */
function deflateZlib(data: Uint8Array): Uint8Array {
  const bw: BitWriter = { buf: new Uint8Array(1 << 20), pos: 0, bitBuf: 0, bitCnt: 0 };
  bwEnsure(bw, 2);
  bw.buf[bw.pos++] = 0x78;
  bw.buf[bw.pos++] = 0x9c;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(WSIZE).fill(-1);
  const lenArr = new Int32Array(BLOCK_SIZE);
  const distArr = new Int32Array(BLOCK_SIZE);
  const lenArr2 = new Int32Array(BLOCK_SIZE);
  const distArr2 = new Int32Array(BLOCK_SIZE);
  let offset = 0;
  while (offset < data.length) {
    const n = Math.min(BLOCK_SIZE, data.length - offset);
    emitBlock(bw, data, offset, offset + n, offset + n >= data.length, head, prev, lenArr, distArr, lenArr2, distArr2);
    offset += n;
  }
  bwAlign(bw);
  const ad = adler32(data);
  bwEnsure(bw, 4);
  bw.buf[bw.pos++] = (ad >>> 24) & 0xff;
  bw.buf[bw.pos++] = (ad >>> 16) & 0xff;
  bw.buf[bw.pos++] = (ad >>> 8) & 0xff;
  bw.buf[bw.pos++] = ad & 0xff;
  return bw.buf.subarray(0, bw.pos);
}

// ---------------------------------------------------------------------------
// Per-image encoding: screen forms/filters with zlib, finish with the
// custom DEFLATE encoder, keep the smallest PNG.
// ---------------------------------------------------------------------------

interface Candidate {
  form: Form;
  data: Uint8Array;
  bytes: number;
}

function encodeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const forms = formsOf(rgba);
  let best: Candidate | null = null;
  const consider = (form: Form, data: Uint8Array): void => {
    const bytes = screenBytes(data, form);
    if (best === null || bytes < best.bytes) best = { form, data, bytes };
  };
  for (const form of forms) {
    for (const c of [0, 4, 'minsum', 'pairs'] as const) {
      consider(form, filtered(form.samples, width, height, form.bpp, c));
    }
  }
  // Entropy-cost filter choice for the winning form.
  const bf = (best as Candidate).form;
  const ms = filtered(bf.samples, width, height, bf.bpp, 'minsum');
  consider(bf, filtered(bf.samples, width, height, bf.bpp, 'entropy', byteCostTable(ms)));
  const finish = (cand: Candidate): Uint8Array => {
    const z = deflateZlib(cand.data);
    const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, cand.form.colourType)]];
    if (cand.form.plte !== null) chunks.push(['PLTE', cand.form.plte]);
    if (cand.form.trns !== null) chunks.push(['tRNS', cand.form.trns]);
    chunks.push(['IDAT', z]);
    chunks.push(['IEND', new Uint8Array(0)]);
    return pngOf(chunks);
  };
  let out = finish(best as Candidate);
  // Brute-force per-row filter choice for the winning form: it wins on
  // several images, so try it with the real encoder when its zlib screen
  // is anywhere near the best (a far worse screen means it cannot win).
  const bruteData = filtered(bf.samples, width, height, bf.bpp, 'brute');
  const bruteBytes = screenBytes(bruteData, bf);
  if (bruteBytes <= (best as Candidate).bytes * 1.02) {
    const alt = finish({ form: bf, data: bruteData, bytes: bruteBytes });
    if (alt.length < out.length) out = alt;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Main: /input/<id>/image.png -> /output/<id>/image.png for every id.
// ---------------------------------------------------------------------------

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT).sort()) {
  const img = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  if (img.width !== WIDTH || img.height !== HEIGHT) throw new Error(`${id}: ${img.width}x${img.height}, not ${WIDTH}x${HEIGHT}`);
  const png = encodeImage(img.rgba, img.width, img.height);
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), png);
}
