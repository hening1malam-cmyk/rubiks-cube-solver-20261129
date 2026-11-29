// Rubik's cube solver — classic Kociemba two-phase, written from scratch.
// Node 22 runs this file as-is (plain JavaScript, no TypeScript-only syntax).
//
// One run answers a whole set of 10 cubes: it reads /input/<id>/cube.txt
// (a 54-letter facelet string, Kociemba order U,R,F,D,L,B) and writes
// /output/<id>/solution.txt (moves separated by spaces, half-turn metric).
// Env overrides MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR stand in for
// /input and /output outside a container.
//
// Budgeting is by counted search nodes only — the program never reads the
// wall clock (no Date, performance, hrtime or setTimeout anywhere), so two
// runs on one set write the same bytes.
//
// Method (from knowledge of the two-phase algorithm):
//   cubie model (cp/co/ep/eo) + the 18 moves; phase-1 coordinates twist
//   (2187), flip (2048), slice (495); phase-2 coordinates corner perm
//   (40320), UD-edge perm (40320), middle perm (24). All move tables and
//   all five pruning tables are generated here at runtime by BFS, nothing
//   is shipped precomputed. Search is IDA*: phase 1, then phase 2 for each
//   phase-1 solution found, shortest total wins.
//
// Local-verification exports live at the bottom (TEST_EXPORTS); they do not
// affect the run.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- config
const TOTAL_NODES = 250_000_000; // node budget for the whole set, rolls over
const MAX_PHASE1_DEPTH = 13; // deepest phase-1 level tried
const MAX_SOLUTIONS = 50000; // phase-1 solutions tried per depth level
const DEPTH_RANGE = 5; // phase-1 levels: minimal depth .. minimal + 5
const PHASE2_MAX = 12; // deepest phase-2 search while best is unknown
const RESCUE_NODES = 10_000_000; // separate budget for the rescue fallback
const RESCUE_PHASE2_MAX = 16; // phase-2 cap inside the rescue fallback
const EARLY_BREAK = 17; // stop the whole search once a solution this short is found

const FACES = 'URFDLB';

// ------------------------------------------------------- the six face turns
// The subject's specification (generator/subject/cube.mjs): each entry is
// one clockwise quarter turn of a face, as cubie permutations and
// orientation changes. Corners URF, UFL, ULB, UBR, DFR, DLF, DBL, DRB are
// 0..7; edges UR, UF, UL, UB, DR, DF, DL, DB, FR, FL, BL, BR are 0..11.
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // U
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // R
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] }, // F
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // D
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // L
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] }, // B
];

// A move number is face * 3 + power: power 0 a quarter turn, 1 a half turn,
// 2 a counter-clockwise quarter turn. Phase-2 moves only (the ten that keep
// the slice edges in the slice and no edge flipped):
// U, U2, U', D, D2, D', R2, L2, F2, B2.
const P2MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];

// ------------------------------------------------------------- combinatorics
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320, 362880, 3628800, 39916800, 479001600];
const CNK = [];
for (let n = 0; n <= 12; n++) {
  CNK.push([]);
  for (let k = 0; k <= 12; k++) CNK[n].push(k < 0 || k > n ? 0 : FACT[n] / (FACT[k] * FACT[n - k]));
}

// Lehmer code of a permutation p[off..off+n) with values 0..n-1.
function permIndexOff(p, off, n) {
  let idx = 0;
  for (let i = 0; i < n; i++) {
    let c = 0;
    const pi = p[off + i];
    for (let j = i + 1; j < n; j++) if (p[off + j] < pi) c++;
    idx += c * FACT[n - 1 - i];
  }
  return idx;
}
function permIndexOffSub(p, off, n, sub) {
  let idx = 0;
  for (let i = 0; i < n; i++) {
    let c = 0;
    const pi = p[off + i] - sub;
    for (let j = i + 1; j < n; j++) if (p[off + j] - sub < pi) c++;
    idx += c * FACT[n - 1 - i];
  }
  return idx;
}
function permFromIndex(idx, n) {
  const avail = [];
  for (let i = 0; i < n; i++) avail.push(i);
  const p = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = (idx / f) | 0;
    p[i] = avail.splice(q, 1)[0];
    idx -= q * f;
  }
  return p;
}

// ---------------------------------------------------------------- coordinates
function twistOfArr(co) {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + co[i];
  return t;
}
function flipOfArr(eo) {
  let f = 0;
  for (let i = 0; i < 11; i++) f = f * 2 + eo[i];
  return f;
}
// Colex rank of the eight positions holding a UD edge (ep value < 8).
// Solved cube: UD edges at positions 0..7, rank 0. (Ranking the middle
// edges instead would put 0 at the wrong end: the solved state would rank
// 494 and the search would drive the slice edges onto the U/D faces.)
function sliceOfArr(ep) {
  let idx = 0;
  let k = 0;
  for (let i = 0; i < 12; i++) {
    if (ep[i] < 8) {
      k++;
      idx += CNK[i][k];
    }
  }
  return idx;
}
function cornerPermOfArr(cp) {
  return permIndexOff(cp, 0, 8);
}
function udEdgePermOfArr(ep) {
  return permIndexOff(ep, 0, 8);
}
function middlePermOfArr(ep) {
  return permIndexOffSub(ep, 8, 4, 8);
}

// ------------------------------------------------- facelet string <-> cubie cube
const fidx = (face, n) => 9 * FACES.indexOf(face) + n - 1;
const CORNER_FACELET = [
  [fidx('U', 9), fidx('R', 1), fidx('F', 3)], [fidx('U', 7), fidx('F', 1), fidx('L', 3)],
  [fidx('U', 1), fidx('L', 1), fidx('B', 3)], [fidx('U', 3), fidx('B', 1), fidx('R', 3)],
  [fidx('D', 3), fidx('F', 9), fidx('R', 7)], [fidx('D', 1), fidx('L', 9), fidx('F', 7)],
  [fidx('D', 7), fidx('B', 9), fidx('L', 7)], [fidx('D', 9), fidx('R', 9), fidx('B', 7)],
];
const EDGE_FACELET = [
  [fidx('U', 6), fidx('R', 2)], [fidx('U', 8), fidx('F', 2)], [fidx('U', 4), fidx('L', 2)], [fidx('U', 2), fidx('B', 2)],
  [fidx('D', 6), fidx('R', 8)], [fidx('D', 2), fidx('F', 8)], [fidx('D', 4), fidx('L', 8)], [fidx('D', 8), fidx('B', 8)],
  [fidx('F', 6), fidx('R', 4)], [fidx('F', 4), fidx('L', 6)], [fidx('B', 6), fidx('L', 4)], [fidx('B', 4), fidx('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

function toFacelets(c) {
  const out = new Array(54);
  for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
  for (let i = 0; i < 8; i++) {
    for (let n = 0; n < 3; n++) out[CORNER_FACELET[i][(n + c.co[i]) % 3]] = CORNER_COLOR[c.cp[i]][n];
  }
  for (let i = 0; i < 12; i++) {
    for (let n = 0; n < 2; n++) out[EDGE_FACELET[i][(n + c.eo[i]) % 2]] = EDGE_COLOR[c.ep[i]][n];
  }
  return out.join('');
}

function fromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const c = { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
  const seenC = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    c.cp[i] = j;
    c.co[i] = ori;
  }
  const seenE = new Set();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    c.ep[i] = j;
    c.eo[i] = o;
  }
  if (toFacelets(c) !== s) return null; // round-trip check
  return c;
}

// ------------------------------------------------------------ applying a move
// Returns a fresh cube: this cube times one basic turn, applied (power + 1)
// times, following the subject's convention (new piece at position `to`
// comes from position `m.cp[to]`, orientation added mod 3 / mod 2).
function applyBasic(c, face) {
  const b = BASIC[face];
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    const from = b.cp[i];
    cp[i] = c.cp[from];
    co[i] = (c.co[from] + b.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    const from = b.ep[i];
    ep[i] = c.ep[from];
    eo[i] = (c.eo[from] + b.eo[i]) % 2;
  }
  return { cp, co, ep, eo };
}
function applyMove(c, m) {
  let r = c;
  const times = (m % 3) + 1;
  const face = (m / 3) | 0;
  for (let k = 0; k < times; k++) r = applyBasic(r, face);
  return r;
}
function isSolvedCube(c) {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

// ------------------------------------------------------- move tables (built)
// twistMove[twist * 18 + m], flipMove, sliceMove: Int16 (values < 2187).
// cornerMove / edgeMove: Int32 (values up to 40319); edgeMove and
// middleMove hold entries only for the ten phase-2 moves.
let twistMove;
let flipMove;
let sliceMove;
let cornerMove;
let edgeMove;
let middleMove;

function buildMoveTables() {
  twistMove = new Int16Array(2187 * 18);
  flipMove = new Int16Array(2048 * 18);
  sliceMove = new Int16Array(495 * 18);
  cornerMove = new Int32Array(40320 * 18);
  edgeMove = new Int32Array(40320 * 18);
  middleMove = new Int32Array(24 * 18);

  // Twist: only corner orientations matter. Representative: identity
  // permutation, orientation digits of the index (base 3), last corner set
  // so the orientation sum is 0 mod 3.
  for (let t = 0; t < 2187; t++) {
    const co = [0, 0, 0, 0, 0, 0, 0, 0];
    let rest = t;
    let sum = 0;
    for (let i = 6; i >= 0; i--) {
      co[i] = rest % 3;
      sum += co[i];
      rest = (rest / 3) | 0;
    }
    co[7] = (3 - (sum % 3)) % 3;
    for (let m = 0; m < 18; m++) {
      const b = BASIC[(m / 3) | 0];
      const times = (m % 3) + 1;
      let cur = co;
      for (let k = 0; k < times; k++) {
        const nxt = new Array(8);
        for (let i = 0; i < 8; i++) nxt[i] = (cur[b.cp[i]] + b.co[i]) % 3;
        cur = nxt;
      }
      twistMove[t * 18 + m] = twistOfArr(cur);
    }
  }

  // Flip: only edge orientations matter. Representative: identity
  // permutation, orientation bits of the index, last edge set for even parity.
  for (let f = 0; f < 2048; f++) {
    const eo = new Array(12).fill(0);
    let rest = f;
    let sum = 0;
    for (let i = 10; i >= 0; i--) {
      eo[i] = rest % 2;
      sum += eo[i];
      rest = (rest / 2) | 0;
    }
    eo[11] = sum % 2;
    for (let m = 0; m < 18; m++) {
      const b = BASIC[(m / 3) | 0];
      const times = (m % 3) + 1;
      let cur = eo;
      for (let k = 0; k < times; k++) {
        const nxt = new Array(12);
        for (let i = 0; i < 12; i++) nxt[i] = (cur[b.ep[i]] + b.eo[i]) % 2;
        cur = nxt;
      }
      flipMove[f * 18 + m] = flipOfArr(cur);
    }
  }

  // Slice: only the edge permutation matters (orientations 0).
  // Representative: the eight UD edges sit at the positions whose colex
  // rank is the index, in order; the middle edges fill the rest in order.
  for (let s = 0; s < 495; s++) {
    const pos = [];
    let r = s;
    for (let k = 8; k >= 1; k--) {
      let p = k - 1;
      while (p + 1 <= 11 && CNK[p + 1][k] <= r) p++;
      pos.push(p);
      r -= CNK[p][k];
    }
    pos.sort((a, b) => a - b);
    const ep = new Array(12);
    let ud = 0;
    let mid = 0;
    for (let i = 0; i < 12; i++) {
      if (ud < 8 && pos[ud] === i) {
        ep[i] = ud;
        ud++;
      } else {
        ep[i] = 8 + mid;
        mid++;
      }
    }
    for (let m = 0; m < 18; m++) {
      const b = BASIC[(m / 3) | 0];
      const times = (m % 3) + 1;
      let cur = ep;
      for (let k = 0; k < times; k++) {
        const nxt = new Array(12);
        for (let i = 0; i < 12; i++) nxt[i] = cur[b.ep[i]];
        cur = nxt;
      }
      sliceMove[s * 18 + m] = sliceOfArr(cur);
    }
  }

  // Corner permutation: only cp matters (orientations 0).
  for (let p = 0; p < 40320; p++) {
    const cp = permFromIndex(p, 8);
    for (let m = 0; m < 18; m++) {
      const b = BASIC[(m / 3) | 0];
      const times = (m % 3) + 1;
      let cur = cp;
      for (let k = 0; k < times; k++) {
        const nxt = new Array(8);
        for (let i = 0; i < 8; i++) nxt[i] = cur[b.cp[i]];
        cur = nxt;
      }
      cornerMove[p * 18 + m] = permIndexOff(cur, 0, 8);
    }
  }

  // UD-edge permutation and middle permutation: only ep matters. Both are
  // only meaningful for phase-2 moves (the other moves mix UD and middle
  // edges), so only the ten phase-2 columns are filled.
  for (let p = 0; p < 40320; p++) {
    const ep = permFromIndex(p, 8).concat([8, 9, 10, 11]);
    for (const m of P2MOVES) {
      const b = BASIC[(m / 3) | 0];
      const times = (m % 3) + 1;
      let cur = ep;
      for (let k = 0; k < times; k++) {
        const nxt = new Array(12);
        for (let i = 0; i < 12; i++) nxt[i] = cur[b.ep[i]];
        cur = nxt;
      }
      edgeMove[p * 18 + m] = permIndexOff(cur, 0, 8);
    }
  }
  for (let p = 0; p < 24; p++) {
    const ep = [0, 1, 2, 3, 4, 5, 6, 7].concat(permFromIndex(p, 4).map((x) => x + 8));
    for (const m of P2MOVES) {
      const b = BASIC[(m / 3) | 0];
      const times = (m % 3) + 1;
      let cur = ep;
      for (let k = 0; k < times; k++) {
        const nxt = new Array(12);
        for (let i = 0; i < 12; i++) nxt[i] = cur[b.ep[i]];
        cur = nxt;
      }
      middleMove[p * 18 + m] = permIndexOffSub(cur, 8, 4, 8);
    }
  }
}

// ----------------------------------------------------- pruning tables (BFS)
// bfsPrune(n1, n2, move1, move2, moves): BFS over the product of two
// coordinates; entry [c1 * n2 + c2] is the fewest moves taking that pair to
// (0, 0). Tables are Int8 (-1 = unreachable; every table here is fully
// reachable).
function bfsPrune(n1, n2, move1, move2, moves) {
  const size = n1 * n2;
  const table = new Int8Array(size).fill(-1);
  const queue = new Int32Array(size);
  table[0] = 0;
  queue[0] = 0;
  let head = 0;
  let tail = 1;
  while (head < tail) {
    const cur = queue[head++];
    const d = table[cur];
    const c1 = (cur / n2) | 0;
    const c2 = cur - c1 * n2;
    const base1 = c1 * 18;
    const base2 = c2 * 18;
    for (let k = 0; k < moves.length; k++) {
      const m = moves[k];
      const n = move1[base1 + m] * n2 + move2[base2 + m];
      if (table[n] < 0) {
        table[n] = d + 1;
        queue[tail++] = n;
      }
    }
  }
  return table;
}

let sliceTwist;
let sliceFlip;
let twistFlip;
let middleCorner;
let middleEdge;

function buildPruneTables() {
  const ALL18 = [];
  for (let m = 0; m < 18; m++) ALL18.push(m);
  sliceTwist = bfsPrune(495, 2187, sliceMove, twistMove, ALL18);
  sliceFlip = bfsPrune(495, 2048, sliceMove, flipMove, ALL18);
  twistFlip = bfsPrune(2187, 2048, twistMove, flipMove, ALL18);
  middleCorner = bfsPrune(24, 40320, middleMove, cornerMove, P2MOVES);
  middleEdge = bfsPrune(24, 40320, middleMove, edgeMove, P2MOVES);
}

// Phase-1 heuristic: the most any of the three pair tables demands.
function h1(tw, fl, sl) {
  const a = sliceTwist[sl * 2187 + tw];
  const b = sliceFlip[sl * 2048 + fl];
  const c = twistFlip[tw * 2048 + fl];
  return a > b ? (a > c ? a : c) : b > c ? b : c;
}
// Phase-2 heuristic.
function h2(cp, ep, mp) {
  const a = middleCorner[mp * 40320 + cp];
  const b = middleEdge[mp * 40320 + ep];
  return a > b ? a : b;
}

// ---------------------------------------------------------------- simplify
// Merge same-face neighbours (quarter turns added mod 4) and collapse the
// pattern f, opposite(f), f into opposite(f), f+f (opposite faces commute),
// to a fixpoint. The cube state is unchanged, the move count never grows.
function simplify(moves) {
  const arr = moves.map((m) => ({ f: (m / 3) | 0, q: (m % 3) + 1 }));
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i + 1 < arr.length; i++) {
      if (arr[i].f === arr[i + 1].f) {
        const f = arr[i].f;
        const q = (arr[i].q + arr[i + 1].q) % 4;
        arr.splice(i, 2, ...(q === 0 ? [] : [{ f, q }]));
        changed = true;
        break;
      }
    }
    if (changed) continue;
    for (let i = 0; i + 2 < arr.length; i++) {
      if (arr[i].f === arr[i + 2].f && arr[i + 1].f === (arr[i].f + 3) % 6) {
        const f = arr[i].f;
        const opp = arr[i + 1];
        const q = (arr[i].q + arr[i + 2].q) % 4;
        arr.splice(i, 3, { f: opp.f, q: opp.q }, ...(q === 0 ? [] : [{ f, q }]));
        changed = true;
        break;
      }
    }
  }
  return arr.map((e) => e.f * 3 + (e.q - 1));
}

function moveName(m) {
  return FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];
}

// ------------------------------------------------------------- search state
// One node budget for the whole set; the rescue fallback gets its own
// separate 10M-node budget per cube. stopFlag means the active budget ran
// out; it unwinds the search without touching the best solution found.
let nodesLeft = TOTAL_NODES;
let stopFlag = false;
let best = null;
let bestLen = Infinity;
let curD1 = 0;
let solCount = 0;
let stopDepth = false;
let curD2 = 0;
let p2found = null;
let rescueMode = false;
let rescueFound = null;
let startCube = null;

const path1 = new Int8Array(32);
const path2 = new Int8Array(32);

// Scratch cubie arrays, used to rebuild the cube after a phase-1 sequence
// without allocating (tryPhase2 runs once per phase-1 solution found).
const SCP = new Array(8);
const SCO = new Array(8);
const SEP = new Array(12);
const SEO = new Array(12);
const TCP = new Array(8);
const TCO = new Array(8);
const TEP = new Array(12);
const TEO = new Array(12);

function scratchFromCube(c) {
  for (let i = 0; i < 8; i++) {
    SCP[i] = c.cp[i];
    SCO[i] = c.co[i];
  }
  for (let i = 0; i < 12; i++) {
    SEP[i] = c.ep[i];
    SEO[i] = c.eo[i];
  }
}
function scratchApplyBasic(face) {
  const b = BASIC[face];
  for (let i = 0; i < 8; i++) {
    const from = b.cp[i];
    TCP[i] = SCP[from];
    TCO[i] = (SCO[from] + b.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    const from = b.ep[i];
    TEP[i] = SEP[from];
    TEO[i] = (SEO[from] + b.eo[i]) % 2;
  }
  for (let i = 0; i < 8; i++) {
    SCP[i] = TCP[i];
    SCO[i] = TCO[i];
  }
  for (let i = 0; i < 12; i++) {
    SEP[i] = TEP[i];
    SEO[i] = TEO[i];
  }
}
function scratchApplyMove(m) {
  const face = (m / 3) | 0;
  const times = (m % 3) + 1;
  for (let k = 0; k < times; k++) scratchApplyBasic(face);
}

// -------------------------------------------------------------- phase 2 DFS
function dfs2(depth, lastFace, cp, ep, mp) {
  nodesLeft--;
  if (nodesLeft <= 0) {
    stopFlag = true;
    return;
  }
  if (stopFlag || p2found !== null) return;
  if (depth === curD2) {
    if (cp === 0 && ep === 0 && mp === 0) {
      p2found = [];
      for (let i = 0; i < curD2; i++) p2found.push(path2[i]);
    }
    return;
  }
  for (let k = 0; k < P2MOVES.length; k++) {
    const m = P2MOVES[k];
    const face = (m / 3) | 0;
    if (face === lastFace) continue;
    if (lastFace >= 0 && lastFace < 3 && face === lastFace + 3) continue;
    const ncp = cornerMove[cp * 18 + m];
    const nep = edgeMove[ep * 18 + m];
    const nmp = middleMove[mp * 18 + m];
    const a = middleCorner[nmp * 40320 + ncp];
    if (depth + 1 + a > curD2) continue;
    const b = middleEdge[nmp * 40320 + nep];
    if (depth + 1 + b > curD2) continue;
    path2[depth] = m;
    dfs2(depth + 1, face, ncp, nep, nmp);
    if (stopFlag || p2found !== null) return;
  }
}

// Try to complete a phase-1 solution (path1[0..d1)) with phase 2, keeping
// the shortest total found. In rescue mode the first completion found ends
// the whole search.
function tryPhase2(d1) {
  scratchFromCube(startCube);
  for (let i = 0; i < d1; i++) scratchApplyMove(path1[i]);
  const cp = permIndexOff(SCP, 0, 8);
  const ep = permIndexOff(SEP, 0, 8);
  const mp = permIndexOffSub(SEP, 8, 4, 8);
  const cap = rescueMode ? RESCUE_PHASE2_MAX : bestLen === Infinity ? PHASE2_MAX : Math.min(PHASE2_MAX, bestLen - d1 - 1);
  const h = h2(cp, ep, mp);
  if (h > cap) return;
  const p1 = [];
  for (let i = 0; i < d1; i++) p1.push(path1[i]);
  for (let d2 = h; d2 <= cap; d2++) {
    if (stopFlag) return;
    curD2 = d2;
    p2found = null;
    dfs2(0, -1, cp, ep, mp);
    if (p2found !== null) {
      const total = simplify(p1.concat(p2found));
      if (rescueMode) {
        rescueFound = total;
        stopFlag = true;
        return;
      }
      if (total.length < bestLen) {
        best = total;
        bestLen = total.length;
      }
      return; // minimal phase-2 length for this phase-1 state
    }
  }
}

// -------------------------------------------------------------- phase 1 DFS
function dfs1(depth, lastFace, tw, fl, sl) {
  nodesLeft--;
  if (nodesLeft <= 0) {
    stopFlag = true;
    return;
  }
  if (stopFlag || stopDepth) return;
  if (depth === curD1) {
    if (tw === 0 && fl === 0 && sl === 0) {
      solCount++;
      tryPhase2(depth);
      if (solCount >= MAX_SOLUTIONS || bestLen <= EARLY_BREAK) stopDepth = true;
    }
    return;
  }
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (face === lastFace) continue;
    if (lastFace >= 0 && lastFace < 3 && face === lastFace + 3) continue;
    const ntw = twistMove[tw * 18 + m];
    const nfl = flipMove[fl * 18 + m];
    const nsl = sliceMove[sl * 18 + m];
    const a = sliceTwist[nsl * 2187 + ntw];
    if (depth + 1 + a > curD1) continue;
    const b = sliceFlip[nsl * 2048 + nfl];
    if (depth + 1 + b > curD1) continue;
    const c = twistFlip[ntw * 2048 + nfl];
    if (depth + 1 + c > curD1) continue;
    path1[depth] = m;
    dfs1(depth + 1, face, ntw, nfl, nsl);
    if (stopFlag || stopDepth) return;
  }
}

// ------------------------------------------------------------------- solver
function solveCube(cube) {
  startCube = cube;
  const tw0 = twistOfArr(cube.co);
  const fl0 = flipOfArr(cube.eo);
  const sl0 = sliceOfArr(cube.ep);
  if (tw0 === 0 && fl0 === 0 && sl0 === 0 && cornerPermOfArr(cube.cp) === 0 && udEdgePermOfArr(cube.ep) === 0 && middlePermOfArr(cube.ep) === 0) {
    return [];
  }
  best = null;
  bestLen = Infinity;
  rescueMode = false;
  rescueFound = null;
  if (nodesLeft > 0) stopFlag = false;
  const hmin = h1(tw0, fl0, sl0);
  const d1max = Math.min(hmin + DEPTH_RANGE, MAX_PHASE1_DEPTH);
  for (let d1 = hmin; d1 <= d1max; d1++) {
    if (stopFlag) break;
    curD1 = d1;
    solCount = 0;
    stopDepth = false;
    dfs1(0, -1, tw0, fl0, sl0);
    if (bestLen <= EARLY_BREAK) break;
  }
  if (best !== null) return best;
  return rescueSolve(cube, tw0, fl0, sl0);
}

// Rescue fallback: search for the first complete solution, with its own
// node budget, trying the next phase-1 endpoint when one fails phase 2.
function rescueSolve(cube, tw0, fl0, sl0) {
  const savedNodes = nodesLeft;
  nodesLeft = RESCUE_NODES;
  stopFlag = false;
  rescueMode = true;
  rescueFound = null;
  startCube = cube;
  const hmin = h1(tw0, fl0, sl0);
  for (let d1 = hmin; d1 <= MAX_PHASE1_DEPTH; d1++) {
    if (stopFlag || rescueFound !== null) break;
    curD1 = d1;
    solCount = 0;
    stopDepth = false;
    // In rescue mode stopFlag doubles as "solution found": tryPhase2 sets
    // it when rescueFound is set, which unwinds the search at once.
    dfs1(0, -1, tw0, fl0, sl0);
    if (rescueFound !== null) break;
    // The budget ran out mid-level: do not loop further levels on an
    // exhausted rescue budget.
    if (nodesLeft <= 0) break;
    stopFlag = false;
  }
  rescueMode = false;
  nodesLeft = savedNodes;
  stopFlag = nodesLeft <= 0;
  return rescueFound;
}

// ---------------------------------------------------------------------- main
function initTables() {
  buildMoveTables();
  buildPruneTables();
}

function main() {
  initTables();
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(I).sort()) {
    const outDir = join(O, id);
    try {
      const s = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
      const cube = fromFacelets(s);
      let moves = [];
      if (cube !== null) {
        const sol = solveCube(cube);
        if (sol !== null) moves = simplify(sol);
      }
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, 'solution.txt'), moves.length === 0 ? '\n' : moves.map(moveName).join(' ') + '\n');
    } catch {
      try {
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, 'solution.txt'), '\n');
      } catch {
        // Nothing more can be done for this instance; move on.
      }
    }
  }
}

main();

// ------------------------------------------------- exports for local checks
// These are inert when the file runs as the entry point; the verification
// script imports them to check the tables against the subject cube model.
export const TEST_EXPORTS = {
  BASIC,
  P2MOVES,
  twistMove: () => twistMove,
  flipMove: () => flipMove,
  sliceMove: () => sliceMove,
  cornerMove: () => cornerMove,
  edgeMove: () => edgeMove,
  middleMove: () => middleMove,
  sliceTwist: () => sliceTwist,
  sliceFlip: () => sliceFlip,
  twistFlip: () => twistFlip,
  middleCorner: () => middleCorner,
  middleEdge: () => middleEdge,
  twistOfArr,
  flipOfArr,
  sliceOfArr,
  cornerPermOfArr,
  udEdgePermOfArr,
  middlePermOfArr,
  fromFacelets,
  toFacelets,
  applyMove,
  applyBasic,
  isSolvedCube,
  simplify,
  moveName,
  solveCube,
  h1,
  h2,
  nodesLeft: () => nodesLeft,
};
