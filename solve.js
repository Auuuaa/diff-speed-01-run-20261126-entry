// A faster makefun-diff 1.0.0: run(input) returns exactly what makefun-diff 1.0.0's
// diffPatch returns for { old, new }, as one JSON string (the patch text itself).
//
// The algorithm is the same rule the house baseline states: lines are cut after every
// "\n" (a last line without one is a line too), the common prefix then the common suffix
// of the lines left are kept, and between them Myers's greedy search runs, keeping on
// each diagonal the path furthest into the old text, preferring a deletion when a
// deletion and an insertion reach the same point, never moving past either text's end,
// pruning no edge diagonal, and following every run of equal lines as far as it goes;
// the first path to reach both ends is the script. The patch is then built with up to
// 3 context lines per change run and runs at most 6 kept lines apart sharing a hunk.
//
// Speed comes from three things, none of which changes the script:
// 1. Lines are interned once to integer ids, so line equality is one integer compare.
// 2. The search is pruned to the diagonals that can still reach the end in time:
//    an upper bound B on the edit distance is computed first (a concrete script's
//    length, from patience anchors plus a greedy fill, so B is never below the true
//    distance), and at depth d only diagonals k with |k - (n - m)| <= B - d are
//    explored. The true path's diagonal at depth d always lies in that window,
//    because reaching the final diagonal from it needs |k - (n - m)| more edits
//    and only D - d <= B - d remain; every diagonal the search needs is therefore
//    kept, and the script it finds is the same one the unpruned search finds.
// 3. The Myers V-vectors live in a single flat Int32Array (row d at offset d*d,
//    one entry per diagonal, -1 for unreachable), the diagonal loop is unrolled by
//    two with pointer increments instead of index arithmetic, and the script is
//    recovered afterwards by backtracking through those rows, which reproduces the
//    baseline's path exactly, tie-breaks included. No dependencies.

/** Run kinds in the edit script, in the order the patch groups them. */
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** Kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** The bound only pays for itself on large middles; small ones run unpruned. */
const BOUND_MIN_SIZE = 4000;

/**
 * Split a text into its lines (each keeping its "\n", the last one without when the
 * text does not end in one) and intern every line to an integer id shared by both
 * texts, so equal lines get equal ids. Appends the line strings to `lines` and the
 * ids to `ids`, and returns the line count.
 */
function tokenize(text, intern, lines, ids) {
  let start = 0;
  const len = text.length;
  let count = 0;
  while (start < len) {
    const cut = text.indexOf('\n', start);
    let line;
    if (cut === -1) {
      line = text.slice(start);
      start = len;
    } else {
      line = text.slice(start, cut + 1);
      start = cut + 1;
    }
    lines.push(line);
    let id = intern.get(line);
    if (id === undefined) {
      id = intern.size;
      intern.set(line, id);
    }
    ids.push(id);
    count++;
  }
  return count;
}

/**
 * An upper bound on the edit distance of a (length n) into b (length m): the
 * length of one concrete edit script, so never below the true distance. It keeps
 * a common subsequence found by patience anchors (lines occurring exactly once in
 * each text, in increasing order via an LIS) plus a greedy in-order fill between
 * the anchors, and deletes/inserts the rest: B = (n - L) + (m - L) where L is
 * the subsequence's length.
 */
function upperBound(a, b, n, m, numIds) {
  if (n === 0 || m === 0) return n + m;
  const cntA = new Int32Array(numIds);
  const cntB = new Int32Array(numIds);
  for (let i = 0; i < n; i++) cntA[a[i]]++;
  for (let j = 0; j < m; j++) cntB[b[j]]++;
  // Positions of each id in b, counting-sort layout: posFlat holds the b
  // positions in order, start[id] the first slot of id.
  const start = new Int32Array(numIds + 1);
  for (let id = 0; id < numIds; id++) start[id + 1] = start[id] + cntB[id];
  const posFlat = new Int32Array(m);
  const wcur = start.slice(0, numIds);
  for (let j = 0; j < m; j++) posFlat[wcur[b[j]]++] = j;
  // Unique-line pairs (a position, b position), in a order.
  const pairsI = [];
  const pairsJ = [];
  for (let i = 0; i < n; i++) {
    const id = a[i];
    if (cntA[id] === 1 && cntB[id] === 1) {
      pairsI.push(i);
      pairsJ.push(posFlat[start[id]]);
    }
  }
  // LIS on the b positions (patience piles).
  const U = pairsI.length;
  const tails = new Int32Array(U);
  const pileOf = new Int32Array(U);
  let lis = 0;
  for (let p = 0; p < U; p++) {
    const j = pairsJ[p];
    let lo = 0;
    let hi = lis;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < j) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = j;
    pileOf[p] = lo;
    if (lo === lis) lis++;
  }
  // Recover one LIS, walking back and requiring increasing b positions, so
  // the anchors are a genuine common subsequence.
  const anchorsI = [];
  const anchorsJ = [];
  {
    let need = lis - 1;
    let maxJ = Infinity;
    for (let p = U - 1; p >= 0 && need >= 0; p--) {
      if (pileOf[p] === need && pairsJ[p] < maxJ) {
        anchorsI.push(pairsI[p]);
        anchorsJ.push(pairsJ[p]);
        maxJ = pairsJ[p];
        need--;
      }
    }
    anchorsI.reverse();
    anchorsJ.reverse();
  }
  // Greedy in-order fill between the anchors, staying inside each segment.
  const fcur = start.slice(0, numIds);
  let matched = anchorsI.length;
  let curJ = 0;
  let ai = 0;
  const nAnchors = anchorsI.length;
  for (let s = 0; s <= nAnchors; s++) {
    const aEnd = s < nAnchors ? anchorsI[s] : n;
    const bEnd = s < nAnchors ? anchorsJ[s] : m;
    for (; ai < aEnd; ai++) {
      const id = a[ai];
      const e0 = start[id] + cntB[id];
      let ci = fcur[id];
      while (ci < e0 && posFlat[ci] < curJ) ci++;
      if (ci < e0 && posFlat[ci] < bEnd) {
        matched++;
        curJ = posFlat[ci] + 1;
        fcur[id] = ci + 1;
      } else {
        fcur[id] = ci;
      }
    }
    if (s < nAnchors) {
      curJ = bEnd + 1;
      ai = aEnd + 1;
    }
  }
  return (n - matched) + (m - matched);
}

/**
 * The edit script of a (length n) into b (length m), as runs of [kind, count] in
 * order, following the baseline's search exactly, except that diagonals outside
 * the window |k - (n - m)| <= B - d at depth d are not explored (see the header:
 * the true path never leaves the window, so the script is unchanged). d = 0, 1,
 * 2, ... edits, diagonals k = x - y in steps of 2, the furthest point a path of
 * d edits reaches on k coming from diagonal k - 1 by a deletion or from k + 1
 * by an insertion, whichever lies further into the old text, the deletion on a
 * tie, and a move past the end of either text no candidate at all.
 */
function editRuns(a, b, n, m, B) {
  // One flat Int32Array holding every V row: row d starts at d*d and holds 2d+1
  // entries, diagonal k at d*d + (k + d), the value the old lines consumed (x)
  // after following the equal run, or -1 when the diagonal is unreachable at
  // that d.
  let cap = 1 << 20;
  let v = new Int32Array(cap);

  // d = 0: from (0, 0) follow the equal lines as far as they go.
  let x = 0;
  let y = 0;
  while (x < n && y < m && a[x] === b[y]) {
    x++;
    y++;
  }
  v[0] = x;
  if (x === n && y === m) return [];

  const maxEdit = n + m;
  const kStar = n - m;
  const m1 = m + 1;
  let doneD = -1;
  let doneK = 0;

  outer: for (let d = 1; d <= maxEdit; d++) {
    const need = (d + 1) * (d + 1);
    if (need > cap) {
      let next = cap;
      while (next < need) next *= 2;
      const grown = new Int32Array(next);
      grown.set(v.subarray(0, d * d));
      v = grown;
      cap = next;
    }
    const prevOff = (d - 1) * (d - 1);
    const curOff = d * d;
    // Window at depth d: diagonals k with |k - kStar| <= B - d and |k| <= d,
    // parity d. The true path's diagonal at depth d always lies in it, since
    // reaching kStar from k needs |k - kStar| more edits and B >= D.
    const rem = B - d;
    let lo = kStar - rem;
    if (lo < -d) lo = -d;
    if (((lo - d) & 1) !== 0) lo++;
    let hi = kStar + rem;
    if (hi > d) hi = d;
    if (((hi - d) & 1) !== 0) hi--;
    // Window at depth d-1, for the edge diagonals' predecessor checks.
    const remPrev = B - (d - 1);
    let loPrev = kStar - remPrev;
    if (loPrev < -(d - 1)) loPrev = -(d - 1);
    if (((loPrev - (d - 1)) & 1) !== 0) loPrev++;
    let hiPrev = kStar + remPrev;
    if (hiPrev > d - 1) hiPrev = d - 1;
    if (((hiPrev - (d - 1)) & 1) !== 0) hiPrev--;
    // Interior range: both predecessors kept, so the fast loop applies.
    let K0 = Math.max(lo + 2, loPrev + 1);
    if (((K0 - d) & 1) !== 0) K0++;
    let K1 = Math.min(hi - 2, hiPrev - 1);
    if (((K1 - d) & 1) !== 0) K1--;

    if (K0 <= K1) {
      for (let k = lo; k < K0; k += 2) {
        const xr = k - 1 >= loPrev && k - 1 <= hiPrev ? v[prevOff + k + d - 2] : -1;
        const xa = k + 1 >= loPrev && k + 1 <= hiPrev ? v[prevOff + k + d] : -1;
        const canRemove = (xr >>> 0) < n;
        const canAdd = (xa >>> 0) < m + k + 1;
        if (canRemove || canAdd) {
          let xx;
          if (canRemove && (!canAdd || xr + 1 >= xa)) xx = xr + 1;
          else xx = xa;
          let yy = xx - k;
          while (xx < n && a[xx] === b[yy]) {
            xx++;
            yy++;
          }
          v[curOff + k + d] = xx;
          if (k === kStar && xx === n) {
            doneD = d;
            doneK = k;
            break outer;
          }
        } else {
          v[curOff + k + d] = -1;
        }
      }
      // Diagonals K0 .. K1: both neighbours exist, so the V reads need no
      // bounds checks, and the three V pointers advance by 2 per diagonal.
      // Unrolled by two diagonals: the two bodies are independent (both read
      // only the previous row), so the CPU can overlap them.
      let p1 = prevOff + K0 + d - 4;
      let p2 = prevOff + K0 + d - 2;
      let pc = curOff + K0 + d - 2;
      for (let k = K0; k <= K1; k += 4) {
        p1 += 2;
        p2 += 2;
        pc += 2;
        {
          const xr = v[p1];
          const xa = v[p2];
          // xr (or xa) is -1 when unreachable, and a deletion (insertion) is
          // no candidate past the end of its text; >>> 0 folds both tests
          // into one.
          const canRemove = (xr >>> 0) < n;
          const canAdd = (xa >>> 0) < m1 + k;
          if (!canRemove && !canAdd) {
            v[pc] = -1;
          } else {
            // The deletion reaches oldPos+1 = xr, the insertion oldPos = xa-1;
            // the deletion wins the tie, so it is taken when xr + 1 >= xa.
            let xx;
            if (canRemove && (!canAdd || xr + 1 >= xa)) xx = xr + 1;
            else xx = xa;
            let yy = xx - k;
            // One bounds check is enough here: while xx < n, b[yy] past its
            // end reads undefined, which no line id equals, so the run stops
            // there too.
            while (xx < n && a[xx] === b[yy]) {
              xx++;
              yy++;
            }
            v[pc] = xx;
            // Only diagonal kStar = n - m can reach (n, m): there yy = m
            // exactly when xx = n, so this one check is the whole end test.
            if (k === kStar && xx === n) {
              doneD = d;
              doneK = k;
              break outer;
            }
          }
        }
        if (k + 2 > K1) break;
        p1 += 2;
        p2 += 2;
        pc += 2;
        {
          const k2 = k + 2;
          const xr = v[p1];
          const xa = v[p2];
          const canRemove = (xr >>> 0) < n;
          const canAdd = (xa >>> 0) < m1 + k2;
          if (!canRemove && !canAdd) {
            v[pc] = -1;
          } else {
            let xx;
            if (canRemove && (!canAdd || xr + 1 >= xa)) xx = xr + 1;
            else xx = xa;
            let yy = xx - k2;
            while (xx < n && a[xx] === b[yy]) {
              xx++;
              yy++;
            }
            v[pc] = xx;
            if (k2 === kStar && xx === n) {
              doneD = d;
              doneK = k2;
              break outer;
            }
          }
        }
      }
      for (let k = K1 + 2; k <= hi; k += 2) {
        const xr = k - 1 >= loPrev && k - 1 <= hiPrev ? v[prevOff + k + d - 2] : -1;
        const xa = k + 1 >= loPrev && k + 1 <= hiPrev ? v[prevOff + k + d] : -1;
        const canRemove = (xr >>> 0) < n;
        const canAdd = (xa >>> 0) < m + k + 1;
        if (canRemove || canAdd) {
          let xx;
          if (canRemove && (!canAdd || xr + 1 >= xa)) xx = xr + 1;
          else xx = xa;
          let yy = xx - k;
          while (xx < n && a[xx] === b[yy]) {
            xx++;
            yy++;
          }
          v[curOff + k + d] = xx;
          if (k === kStar && xx === n) {
            doneD = d;
            doneK = k;
            break outer;
          }
        } else {
          v[curOff + k + d] = -1;
        }
      }
    } else {
      for (let k = lo; k <= hi; k += 2) {
        const xr = k - 1 >= loPrev && k - 1 <= hiPrev ? v[prevOff + k + d - 2] : -1;
        const xa = k + 1 >= loPrev && k + 1 <= hiPrev ? v[prevOff + k + d] : -1;
        const canRemove = (xr >>> 0) < n;
        const canAdd = (xa >>> 0) < m + k + 1;
        if (canRemove || canAdd) {
          let xx;
          if (canRemove && (!canAdd || xr + 1 >= xa)) xx = xr + 1;
          else xx = xa;
          let yy = xx - k;
          while (xx < n && a[xx] === b[yy]) {
            xx++;
            yy++;
          }
          v[curOff + k + d] = xx;
          if (k === kStar && xx === n) {
            doneD = d;
            doneK = k;
            break outer;
          }
        } else {
          v[curOff + k + d] = -1;
        }
      }
    }
  }
  if (doneD === -1) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Backtrack from (n, m) at (doneD, doneK) through the stored rows. At each step
  // the predecessor is recomputed with the same rule the forward pass used, and
  // the equal run is walked back only as far as the predecessor's point, so the
  // walk can never overshoot the step that started it.
  const ops = [];
  let xx = n;
  let yy = m;
  let k = doneK;
  for (let d = doneD; d >= 1; d--) {
    const prevOff = (d - 1) * (d - 1);
    const prevLen = 2 * d - 1;
    const j1 = k + d - 2;
    const j2 = k + d;
    const xr = j1 >= 0 ? v[prevOff + j1] : -1;
    const xa = j2 < prevLen ? v[prevOff + j2] : -1;
    const canRemove = xr >= 0 && xr < n;
    const canAdd = xa >= 0 && xa - k - 1 < m;
    if (canRemove && (!canAdd || xr + 1 >= xa)) {
      const py = xr - (k - 1);
      while (xx > xr + 1 && yy > py) {
        xx--;
        yy--;
        ops.push(KEEP);
      }
      ops.push(DELETE);
      xx = xr;
      yy = py;
      k = k - 1;
    } else {
      const py = xa - (k + 1);
      while (xx > xa && yy > py + 1) {
        xx--;
        yy--;
        ops.push(KEEP);
      }
      ops.push(INSERT);
      xx = xa;
      yy = py;
      k = k + 1;
    }
  }
  while (xx > 0 && yy > 0) {
    xx--;
    yy--;
    ops.push(KEEP);
  }
  // The ops were collected from the end backwards; reverse and merge equal kinds.
  const runs = [];
  for (let i = ops.length - 1; i >= 0; i--) {
    const kind = ops[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1]++;
    else runs.push([kind, 1]);
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.charCodeAt(line.length - 1) === 10 ? op + line : op + line + '\n%\n';
}

/** makefun-diff 1.0.0's answer for one case's input: its patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const intern = new Map();
  const aLines = [];
  const bLines = [];
  const aIds = [];
  const bIds = [];
  const n = tokenize(input.old, intern, aLines, aIds);
  const m = tokenize(input.new, intern, bLines, bIds);
  const a = Int32Array.from(aIds);
  const b = Int32Array.from(bIds);

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const N = n - prefix - suffix;
  const M = m - prefix - suffix;
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  // editRuns returns [] on its own when both middle slices are empty.
  const aMid = a.subarray(prefix, n - suffix);
  const bMid = b.subarray(prefix, m - suffix);
  const B = N + M >= BOUND_MIN_SIZE ? upperBound(aMid, bMid, N, M, intern.size) : N + M;
  const mid = editRuns(aMid, bMid, N, M, B);
  for (let i = 0; i < mid.length; i++) runs.push(mid[i]);
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let r = 0; r < runs.length; r++) {
    const kind = runs[r][0];
    const count = runs[r][1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c[0] + c[2] !== o || c[1] + c[3] !== p) {
      c = [o, p, 0, 0];
      changes.push(c);
    }
    if (kind === DELETE) {
      c[2] += count;
      o += count;
      deleted += count;
    } else {
      c[3] += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (let c = 0; c < changes.length; c++) {
    const change = changes[c];
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && change[0] - (prev[0] + prev[2]) <= 2 * CONTEXT) h.push(change);
    else hunks.push([change]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (let h = 0; h < hunks.length; h++) {
    const hunk = hunks[h];
    const first = hunk[0];
    const last = hunk[hunk.length - 1];
    const oldStart = Math.max(0, first[0] - CONTEXT);
    const newStart = first[1] - (first[0] - oldStart);
    const after = Math.min(CONTEXT, n - (last[0] + last[2]));
    const oldEnd = last[0] + last[2] + after;
    const newEnd = last[1] + last[3] + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let c = 0; c < hunk.length; c++) {
      const change = hunk[c];
      for (; at < change[0]; at++) out.push(written('=', aLines[at]));
      for (let i = 0; i < change[2]; i++) out.push(written('-', aLines[change[0] + i]));
      for (let i = 0; i < change[3]; i++) out.push(written('+', bLines[change[1] + i]));
      at = change[0] + change[2];
    }
    for (; at < oldEnd; at++) out.push(written('=', aLines[at]));
  }
  return out.join('');
}
