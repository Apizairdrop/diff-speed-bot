// Fast line diff: returns exactly what makefun-diff 1.0.0 returns for { old, new }.
// Written from scratch. Three ideas carry the speed:
//   1. Lines are interned to small integer ids (one Map per case), so the
//      search compares ints, never strings, and no per-line string is built.
//   2. Myers' greedy search runs over typed arrays with a full flat trace
//      (V_d at offset d*d, value x+1, 0 = no path), no object per step, and a
//      backtrack that replays the reference's own tie-break (deletion wins).
//   3. The patch is built as a few big chunks: each run of lines is one slice
//      of the source text with its op letter spliced after every newline.

const KEEP = 0;
const DEL = 1;
const INS = 2;
const CONTEXT = 3;
const FORMAT = 'makefun-diff/1';

/** Split a text into lines: ids (interned part << 1 | has-newline) and starts (n+1, starts[n] = length). */
function tokenize(text, intern) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const hasLast = parts[last] !== '';
  const n = last + (hasLast ? 1 : 0);
  const ids = new Int32Array(n);
  const starts = new Int32Array(n + 1);
  let pos = 0;
  for (let i = 0; i < last; i++) {
    const part = parts[i];
    let id = intern.get(part);
    if (id === undefined) {
      id = intern.size;
      intern.set(part, id);
    }
    ids[i] = (id << 1) | 1;
    starts[i] = pos;
    pos += part.length + 1;
  }
  if (hasLast) {
    const part = parts[last];
    let id = intern.get(part);
    if (id === undefined) {
      id = intern.size;
      intern.set(part, id);
    }
    ids[last] = id << 1;
    starts[last] = pos;
    pos += part.length;
  }
  starts[n] = pos;
  return { ids, starts, n };
}

/** The middle's edit runs, [{ kind, count }] in order, by Myers' greedy search. */
function myersRuns(aIn, bIn, base, n0, m0) {
  // Slice to the middle segment so the hot loop indexes the arrays directly.
  const a = aIn.subarray(base, base + n0);
  const b = bIn.subarray(base, base + m0);
  // Start big enough for the expected D (~4,000 -> ~16M entries) so the
  // trace never grows or copies mid-search on generator-shaped cases;
  // it still doubles if a case needs more.
  let cap = 1 << 24;
  let trace = new Int32Array(cap);
  const ensure = (need) => {
    if (need <= cap) return;
    let nc = cap;
    while (nc < need) nc *= 2;
    const nt = new Int32Array(nc);
    nt.set(trace);
    trace = nt;
    cap = nc;
  };
  // d = 0: the snake from the start.
  let x = 0;
  let y = 0;
  while (x < n0 && y < m0 && a[x] === b[y]) {
    x++;
    y++;
  }
  trace[0] = x + 1;
  let D = -1;
  let kF = 0;
  if (x === n0 && y === m0) D = 0;
  for (let d = 1; D < 0 && d <= n0 + m0; d++) {
    ensure((d + 1) * (d + 1));
    const off = d * d;
    const offPrev = (d - 1) * (d - 1);
    // Running trace indices: each steps by 2 as k steps by 2.
    // sDel index = offPrev + k + d - 2, sIns = offPrev + k + d, write = off + k + d.
    let iDel = offPrev - 2;
    let iIns = offPrev;
    let iWr = off;
    for (let k = -d; k <= d; k += 2, iDel += 2, iIns += 2, iWr += 2) {
      const sDel = k > -d ? trace[iDel] : 0;
      const sIns = k < d ? trace[iIns] : 0;
      const canRemove = sDel !== 0 && sDel - 1 < n0;
      const canAdd = sIns !== 0 && sIns - 2 - k < m0;
      if (!canRemove && !canAdd) {
        trace[iWr] = 0;
        continue;
      }
      const byDel = canRemove ? sDel - 1 : -2;
      const byIns = canAdd ? sIns - 2 : -2;
      let xx;
      if (byDel >= byIns) xx = sDel;
      else xx = sIns - 1;
      let yy = xx - k;
      while (xx < n0 && yy < m0 && a[xx] === b[yy]) {
        xx++;
        yy++;
      }
      trace[iWr] = xx + 1;
      if (xx === n0 && yy === m0) {
        D = d;
        kF = k;
        break;
      }
    }
  }
  if (D < 0) throw new Error('diff: the search ended without reaching both ends');
  // Backtrack from (D, kF). The snake must end exactly where the forward
  // search's edit landed: walking it back by matching lines alone over-extends
  // it past a deleted or inserted line that happens to equal its neighbour
  // (repeated lines), so the pre-snake point is recomputed from the
  // predecessor's V value instead, replaying the forward tie-break.
  const rev = [];
  x = n0;
  y = m0;
  let d = D;
  let k = kF;
  while (d > 0) {
    const offPrev = (d - 1) * (d - 1);
    const sDel = k > -d ? trace[offPrev + (k - 1 + (d - 1))] : 0;
    const sIns = k < d ? trace[offPrev + (k + 1 + (d - 1))] : 0;
    const canRemove = sDel !== 0 && sDel - 1 < n0;
    const canAdd = sIns !== 0 && sIns - 2 - k < m0;
    const byDel = canRemove ? sDel - 1 : -2;
    const byIns = canAdd ? sIns - 2 : -2;
    let xs;
    let ys;
    if (byDel >= byIns) {
      xs = sDel;
      ys = xs - k;
      if (x - xs > 0) rev.push([KEEP, x - xs]);
      rev.push([DEL, 1]);
      x = xs - 1;
      y = ys;
      k--;
    } else {
      xs = sIns - 1;
      ys = xs - k;
      if (x - xs > 0) rev.push([KEEP, x - xs]);
      rev.push([INS, 1]);
      x = xs;
      y = ys - 1;
      k++;
    }
    d--;
  }
  if (x > 0) rev.push([KEEP, x]);
  // Reverse and merge neighbours of one kind.
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const [kind, count] = rev[i];
    const lastRun = runs[runs.length - 1];
    if (lastRun !== undefined && lastRun[0] === kind) lastRun[1] += count;
    else runs.push([kind, count]);
  }
  return runs;
}

/** One run of lines as the patch writes it: op before every line, '%' after a last line with no newline. */
function chunk(text, starts, lineCount, i, j, op) {
  if (i >= j) return '';
  const raw = text.slice(starts[i], starts[j]);
  let out = op + raw.replace(/\n(?!$)/g, `\n${op}`);
  if (j === lineCount && lineCount > 0 && !text.endsWith('\n')) out += '\n%\n';
  return out;
}

/** make.fun's own patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;
  if (oldText === newText) {
    const n = oldText === '' ? 0 : oldText.split('\n').length - (oldText.endsWith('\n') ? 1 : 0);
    return `${FORMAT} old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }
  const intern = new Map();
  const A = tokenize(oldText, intern);
  const B = tokenize(newText, intern);
  const a = A.ids;
  const b = B.ids;
  const n = A.n;
  const m = B.n;
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const n0 = n - prefix - suffix;
  const m0 = m - prefix - suffix;
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  if (n0 > 0 || m0 > 0) runs.push(...myersRuns(a, b, prefix, n0, m0));
  if (suffix > 0) runs.push([KEEP, suffix]);

  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const [kind, count] of runs) {
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DEL) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      out.push(chunk(oldText, A.starts, n, at, c.o, '='));
      out.push(chunk(oldText, A.starts, n, c.o, c.o + c.dels, '-'));
      out.push(chunk(newText, B.starts, m, c.p, c.p + c.ins, '+'));
      at = c.o + c.dels;
    }
    out.push(chunk(oldText, A.starts, n, at, oldEnd, '='));
  }
  return out.join('');
}
