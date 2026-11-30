// Trains the smart SHORT ranker (research 51-53) on the last 24 months and saves data/short-ranker-model.json, which the
// live morning pick (best-pick.mjs) reads. Retrain once a month (research 51 retrained monthly):
//   OUT=market-2021.json node research/1-market.mjs 2020-11-02     (refresh daily NSE data; cached files make it quick)
//   node --max-old-space-size=7000 train-short-ranker.mjs
// Check mode, to prove the shared code (src/ranker.mjs) matches research 51 before trusting the live model:
//   VALIDATE=2026-11 node --max-old-space-size=7000 train-short-ranker.mjs   (train on the 24 months before, pick each day of that month)
import fs from 'node:fs';
import { etfList, fetchCached, mapPool, priceBands, dailyBars } from './src/sources.mjs';
import { NF, NOT_STOCK, marketContext, niftyContext, featureRow, binEdges, binOf, predict, shortAllowed } from './src/ranker.mjs';

const DIR = new URL('./data/research/', import.meta.url);
const read = (f) => JSON.parse(fs.readFileSync(new URL(f, DIR), 'utf8'));
const COST = 0.004, MONTHS = 24;
const VALIDATE = process.env.VALIDATE; // 'YYYY-MM'
const addM = (m, k) => { const [y, mo] = m.split('-').map(Number); return new Date(Date.UTC(y, mo - 1 + k, 1)).toISOString().slice(0, 7); };
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
const pct = (v) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(2)}%`;

const mk = read('market-2021.json');
const ND = mk.days.length;
const endMonth = VALIDATE ?? process.env.END_MONTH ?? addM(mk.days.at(-1).slice(0, 7), 1); // train on months [endMonth-24, endMonth)
const fromMonth = addM(endMonth, -MONTHS);
console.log(`Data ${mk.days[0]}..${mk.days.at(-1)}. Training on ${fromMonth}..${addM(endMonth, -1)}${VALIDATE ? `, checking ${VALIDATE}` : ''}.`);

const ETFS = await etfList(), BANDS = await priceBands();
const [nb, vb] = await Promise.all([dailyBars('^NSEI', '10y', 12), dailyBars('^INDIAVIX', '10y', 12)]);
const NI = niftyContext(mk.days, nb.map((b) => [b.date, b.close]), vb.map((b) => [b.date, b.close]));
const ctxM = marketContext(mk);

// results filed after yesterday 15:30 and before today 09:00 (NSE announcements history); NaN where not covered
const newsDays = new Set(), resultsOn = mk.days.map(() => new Set());
for (const f of ['news-2021.json', 'news.json']) {
  const n = read(f); Object.keys(n.days).forEach((d) => newsDays.add(d));
  for (const e of n.items) {
    if (e.cat !== 'result') continue;
    const [d, t = '00:00'] = e.time.split(' ');
    const i = mk.days.findIndex((x) => x > d || (x === d && t < '09:00'));
    if (i < 1 || (mk.days[i] === d && t >= '09:00')) continue;
    const pd = mk.days[i - 1]; if (d < pd || (d === pd && t < '15:30')) continue;
    resultsOn[i].add(e.symbol);
  }
}
const covered = mk.days.map((d, i) => i > 0 && newsDays.has(d) && newsDays.has(mk.days[i - 1]));

// yesterday's series from the NSE file: BE = T2T (skip), EQ = can be shorted
const be = new Map(), eq = new Map();
const firstI = mk.days.findIndex((d) => d >= fromMonth);
await mapPool([...Array(ND).keys()].filter((i) => i >= firstI && i > 0), 6, async (i) => {
  const [Y, M, D] = mk.days[i - 1].split('-');
  const csv = await fetchCached(`https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_${D}${M}${Y}.csv`, { ttlHours: 1e7, attempts: 2 }).catch(() => null);
  if (!csv?.startsWith('SYMBOL')) return;
  const b = new Set(), e = new Set();
  for (const line of csv.split('\n').slice(1)) { const p = line.split(','); const s = p[1]?.trim(); if (s === 'BE') b.add(p[0].trim()); else if (s === 'EQ') e.add(p[0].trim()); }
  be.set(i, b); eq.set(i, e);
});
const ctx = { days: mk.days, ...ctxM, NI, bands: BANDS, t2t: (i, s) => !!be.get(i)?.has(s), results: (i, s) => (covered[i] ? (resultsOn[i].has(s) ? 1 : 0) : NaN) };

// ---- rows: training months, and (VALIDATE) the check month ----
const cols = Array.from({ length: NF }, () => []), Y = [], meta = [];
for (const [s, R] of Object.entries(mk.stocks)) {
  if (ETFS.has(s) || NOT_STOCK.test(s)) continue;
  for (let k = 61; k < R.length; k++) {
    const i = R[k][0], m = mk.days[i].slice(0, 7);
    if (m < fromMonth || m > endMonth || (m === endMonth && !VALIDATE)) continue;
    const row = featureRow(s, R, k, ctx); if (!row) continue;
    for (let j = 0; j < NF; j++) cols[j].push(row.f[j]);
    const r = R[k];
    Y.push(-Math.max(-0.1, Math.min(0.1, r[5] / row.o - 1)) - COST); // short label: -(clipped open->close) - cost
    meta.push({ i, s, m, ...row, h: r[3], c: r[5], nx: R[k + 1]?.[0] === i + 1 ? R[k + 1][2] : NaN });
  }
}
const train = meta.map((x, r) => r).filter((r) => meta[r].m < endMonth);
console.log(`${meta.length.toLocaleString()} stock-mornings, ${train.length.toLocaleString()} for training.`);

// ---- bins from the training rows only ----
const th = cols.map((c) => binEdges(train.map((r) => c[r])));
const X = cols.map((c, j) => Uint8Array.from(c, (x) => binOf(th[j], x)));
cols.length = 0;

// ---- gradient boosting, same settings as research 51 (200 trees, depth 4, lr 0.05, min leaf 1500) ----
function fit(rows, { trees = 200, depth = 4, lr = 0.05, minLeaf = 1500, sample = 200000, seed = 1 } = {}) {
  let rnd = seed; const rand = () => ((rnd = (rnd * 1103515245 + 12345) % 2147483648) / 2147483648);
  const base = mean(rows.map((r) => Y[r]));
  const pred = new Float64Array(Y.length).fill(base); const out = { base, trees: [] };
  const hs = new Float64Array(65), hc = new Float64Array(65);
  const leaf = (tree, r) => { let n = tree[0]; while (n[0] >= 0) n = tree[X[n[0]][r] <= n[1] ? n[2] : n[3]]; return n[1]; };
  for (let t = 0; t < trees; t++) {
    const frac = Math.min(1, sample / rows.length);
    const root = []; for (const r of rows) if (rand() < frac) root.push(r);
    const tree = [null]; let level = [{ id: 0, rows: root }];
    for (let dpt = 0; dpt <= depth; dpt++) {
      const next = [];
      for (const nd of level) {
        const rs = nd.rows; let S = 0; for (const r of rs) S += Y[r] - pred[r]; const n = rs.length;
        let best = null;
        if (dpt < depth && n >= 2 * minLeaf) {
          const parent = (S * S) / n;
          for (let f = 0; f < NF; f++) {
            hs.fill(0); hc.fill(0); const xb = X[f];
            for (const r of rs) { const b = xb[r]; hs[b] += Y[r] - pred[r]; hc[b]++; }
            let sl = 0, cl = 0;
            for (let b = 0; b < 64; b++) {
              sl += hs[b]; cl += hc[b]; const cr2 = n - cl;
              if (cl < minLeaf || cr2 < minLeaf) continue;
              const g = (sl * sl) / cl + ((S - sl) * (S - sl)) / cr2 - parent;
              if (!best || g > best.g) best = { g, f, b };
            }
          }
        }
        if (best && best.g > 0) {
          const L = [], Rr = []; const xb = X[best.f]; for (const r of rs) (xb[r] <= best.b ? L : Rr).push(r);
          const li = tree.push(null) - 1, ri = tree.push(null) - 1;
          tree[nd.id] = [best.f, best.b, li, ri];
          next.push({ id: li, rows: L }, { id: ri, rows: Rr });
        } else tree[nd.id] = [-1, lr * (n ? S / n : 0)];
      }
      level = next;
      if (!level.length) break;
    }
    out.trees.push(tree);
    for (const r of rows) pred[r] += leaf(tree, r);
  }
  return out;
}
const t0 = Date.now();
const fitted = fit(train);
const model = { kind: 'short-ranker', trainedOn: `${fromMonth}..${mk.days.findLast((d) => d < endMonth)}`, trainedAt: new Date().toISOString(), rows: train.length, th, ...fitted };
console.log(`Trained in ${((Date.now() - t0) / 1000).toFixed(0)} s.`);

if (!VALIDATE) {
  const file = process.env.END_MONTH ? `./data/research/short-model-${process.env.END_MONTH}.json` : './data/short-ranker-model.json'; // END_MONTH: an older model for tests
  fs.writeFileSync(new URL(file, import.meta.url), JSON.stringify(model));
  console.log(`Saved ${file} (${model.trees.length} trees, trained on ${model.trainedOn}).`);
} else {
  // ---- check month: top 3 shorts a day, compared with research 51's picks ----
  const byDay = new Map();
  for (const x of meta) {
    if (x.m !== VALIDATE || !shortAllowed({ pc: x.pc, o: x.o, band: x.band, eq: eq.get(x.i)?.has(x.s) })) continue;
    // score through the SAVED model format (thresholds + predict), exactly as the live script will
    (byDay.get(x.i) ?? byDay.set(x.i, []).get(x.i)).push({ ...x, score: predict(model, x.f) });
  }
  const old = fs.existsSync(new URL('ranker-monthly-picks.json', DIR)) ? read('ranker-monthly-picks.json').filter((p) => p.side === 'short' && p.rank < 3 && p.d.startsWith(VALIDATE)) : [];
  const rets = [], dayAvg = []; let same = 0, n = 0;
  for (const [i, l] of [...byDay].sort((a, b) => a[0] - b[0])) {
    const top = l.sort((a, b) => b.score - a.score).slice(0, 3);
    const rs = top.map((x) => { const up = x.band ? x.pc * (1 + x.band) : Infinity; const ex = x.band && x.c >= up * 0.999 && x.h >= up * 0.999 && Number.isFinite(x.nx) ? x.nx : x.c; return -(ex / x.o - 1) - COST; });
    rets.push(...rs); dayAvg.push(mean(rs));
    const o3 = new Set(old.filter((p) => p.d === mk.days[i]).map((p) => p.s));
    same += top.filter((x) => o3.has(x.s)).length; n += top.length;
    console.log(`${mk.days[i]}  ${top.map((x, j) => `${x.s} ${pct(rs[j])}`).join('  ')}   | research 51: ${[...o3].join(' ')}`);
  }
  console.log(`\n${VALIDATE}: ${rets.length} trades, ${pct(mean(rets))} a trade, ${(rets.filter((v) => v > 0).length / rets.length * 100).toFixed(0)}% won, ${pct(mean(dayAvg))} a day. Same stock as research 51: ${same} of ${n}.`);
}
