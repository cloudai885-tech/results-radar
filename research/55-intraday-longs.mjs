// Step 55: find 1-3 stocks a day that RISE, using what the first minutes of trading show (Upstox 1-minute data folded into
// 5-minute bars, min5r-cache from research 49; May-Nov 2026). Two ideas, both BUY only:
//  A. "Stocks in Play" opening-range breakout (Zarattini, Barbon & Aziz 2024, US stocks): stocks trading far more than
//     usual in the first 5 (or 15) minutes, first candle green -> buy when price breaks that range's high, stop at the
//     range low, else sell 15:20. First 3 triggers a day.
//  B. Intraday smart ranker: at 9:30 / 9:45 / 10:00 / 10:30, a boosted-tree model scores every stock on ~20 clues from the
//     morning so far (relative volume, move since open, VWAP distance, range position, market move, yesterday, trend) and
//     buys the top 3, sell 15:20. Walk-forward: for each check month it learns ONLY from earlier days.
// LEARN = May-Aug 2026, CHECK = Sep-Nov 2026. Costs 0.4% round trip. Buys need 1%+ room below the upper circuit.
//   node --max-old-space-size=7000 research/55-intraday-longs.mjs
import fs from 'node:fs';
import { etfList, fetchCached, mapPool, priceBands } from '../src/sources.mjs';

const DIR = new URL('../data/research/', import.meta.url);
const COST = 0.004, NB = 75, F = 5;
const out = []; const P = (s = '') => { console.log(s); out.push(s); };
const pct = (v) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${(v * 100).toFixed(2)}%` : '   -  ');
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const median = (a) => { if (!a.length) return NaN; const s = Float64Array.from(a).sort(); return s[s.length >> 1]; };

const { syms, days } = JSON.parse(fs.readFileSync(new URL('min5r-cache.json', DIR), 'utf8'));
const buf = fs.readFileSync(new URL('min5r-cache.bin', DIR)); const data = new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
const ND = days.length, NS = syms.length;
const iso = (d) => `${String(d).slice(0, 4)}-${String(d).slice(4, 6)}-${String(d).slice(6, 8)}`;
const at = (si, di, s, f) => data[((si * ND + di) * NB + s) * F + f];
const O = (si, di, s) => at(si, di, s, 0), H = (si, di, s) => at(si, di, s, 1), L = (si, di, s) => at(si, di, s, 2), C = (si, di, s) => at(si, di, s, 3), V = (si, di, s) => at(si, di, s, 4);
const closeAt = (si, di, s) => { for (let k = s; k >= 0; k--) { const c = C(si, di, k); if (c === c) return c; } return NaN; };
const period = (di) => (days[di] < 20260901 ? 'learn' : 'check');
P(`Data: ${NS} stocks, ${ND} days ${iso(days[0])}..${iso(days[ND - 1])}. LEARN May-Aug, CHECK Sep-Nov. Costs ${COST * 100}%.`);

// ---------- universe: EQ yesterday, no ETF, Rs 5+, Rs 1 cr+/day (20-day average from minute bars) ----------
const ETFS = await etfList(), BANDS = await priceBands();
const series = new Map();
await mapPool([...Array(ND).keys()].slice(1), 6, async (di) => {
  const [Y, M, D] = iso(days[di - 1]).split('-');
  const csv = await fetchCached(`https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_${D}${M}${Y}.csv`, { ttlHours: 1e7, attempts: 2 }).catch(() => null);
  if (!csv?.startsWith('SYMBOL')) return;
  const m = new Map(); for (const line of csv.split('\n').slice(1)) { const p = line.split(','); if (p[0]) m.set(p[0].trim(), p[1]?.trim()); }
  series.set(di, m);
});
const crDay = new Float32Array(NS * ND), dayO = new Float32Array(NS * ND).fill(NaN), dayH = new Float32Array(NS * ND).fill(NaN), dayL = new Float32Array(NS * ND).fill(NaN), dayC = new Float32Array(NS * ND).fill(NaN);
for (let si = 0; si < NS; si++) for (let di = 0; di < ND; di++) {
  let t = 0, h = -Infinity, l = Infinity; const j = si * ND + di;
  for (let s = 0; s < NB; s++) { const v = V(si, di, s), c = C(si, di, s); if (c === c) { if (v === v) t += v * c; h = Math.max(h, H(si, di, s)); l = Math.min(l, L(si, di, s)); } }
  crDay[j] = t / 1e7; const o = O(si, di, 0); if (o === o && h > 0) { dayO[j] = o; dayH[j] = h; dayL[j] = l; dayC[j] = closeAt(si, di, NB - 1); }
}
const AVG = new Float32Array(NS * ND);
for (let si = 0; si < NS; si++) for (let di = 0; di < ND; di++) { let t = 0, n = 0; for (let k = Math.max(0, di - 20); k < di; k++) { const x = crDay[si * ND + k]; if (x > 0) { t += x; n++; } } AVG[si * ND + di] = n >= 10 ? t / n : 0; }
const ok = (si, di, minCr = 1) => !ETFS.has(syms[si]) && !/BEES|ETF|^NIFTY|^GOLD|^SILVER|^LIQUID/.test(syms[si]) && AVG[si * ND + di] >= minCr && series.get(di)?.get(syms[si]) === 'EQ' && O(si, di, 0) >= 5 && dayC[si * ND + di - 1] > 0;
const pcl = (si, di) => dayC[si * ND + di - 1];
const roomUp = (si, di, px) => { const b = BANDS.get(syms[si]); return b == null ? Infinity : pcl(si, di) * (1 + b) / px - 1; };
// volume of bars [0, e) averaged over the previous n days
const volWin = (si, di, e) => { let t = 0; for (let s = 0; s < e; s++) { const v = V(si, di, s); if (v === v) t += v; } return t; };
const relVol = (si, di, e, n = 14) => { let t = 0, k = 0; for (let d = Math.max(1, di - n); d < di; d++) { const v = volWin(si, d, e); if (v > 0) { t += v; k++; } } return k >= 7 ? volWin(si, di, e) / (t / k) : NaN; };
const EXIT = 72; // 15:15-15:20 bar: sell at its close (15:20)

// ---------- reporting ----------
function report(name, trades) {
  const cell = (p) => {
    const t = trades.filter((x) => period(x.di) === p); if (!t.length) return 'none'.padEnd(52);
    const byDay = new Map(); for (const x of t) (byDay.get(x.di) ?? byDay.set(x.di, []).get(x.di)).push(x.v);
    const dv = [...byDay.values()].map(mean); const nd = new Set(days.map((d, i) => i).filter((i) => i > 14 && period(i) === p)).size;
    return `${pct(mean(t.map((x) => x.v)))} won ${String(Math.round(t.filter((x) => x.v > 0).length / t.length * 100)).padStart(2)}% n=${String(t.length).padStart(4)} | day ${pct(mean(dv))} green ${String(Math.round(dv.filter((x) => x > 0).length / dv.length * 100)).padStart(2)}% (${dv.length}/${nd}d)`;
  };
  P(`  ${name.padEnd(58)} LEARN ${cell('learn')}   CHECK ${cell('check')}`);
  const byM = new Map(); for (const x of trades) { const m = String(days[x.di]).slice(4, 6); (byM.get(m) ?? byM.set(m, []).get(m)).push(x.v); }
  P(`      months: ${[...byM].map(([m, v]) => `${m} ${pct(mean(v))}`).join('  ')}`);
}
// walk a long from bar e (price px) with a stop; stop counted first inside a bar
function walkLong(si, di, e, px, stop) {
  for (let s = e; s <= EXIT; s++) {
    const l = L(si, di, s); if (!(l > 0)) continue;
    if (stop && l <= stop) { const o = O(si, di, s); return Math.min(o > 0 && s > e ? o : stop, stop) / px - 1 - COST; }
  }
  const c = closeAt(si, di, EXIT); return c / px - 1 - COST;
}

// ================= A. STOCKS IN PLAY: opening-range breakout =================
P('\nA) STOCKS IN PLAY opening-range breakout: first OR minutes green and volume far above usual -> buy the break of the OR high, stop OR low, else sell 15:20. First 3 triggers a day.');
for (const [orBars, minCr, minRv, topN] of process.env.SKIP_A ? [] : [[1, 1, 2, 20], [1, 5, 2, 20], [1, 5, 3, 10], [3, 1, 2, 20], [3, 5, 2, 20], [3, 5, 3, 10]]) {
  const tr = [], trNoStop = [];
  for (let di = 15; di < ND; di++) {
    const c = [];
    for (let si = 0; si < NS; si++) {
      if (!ok(si, di, minCr)) continue;
      let h = -Infinity, l = Infinity; for (let s = 0; s < orBars; s++) { h = Math.max(h, H(si, di, s)); l = Math.min(l, L(si, di, s)); }
      const o = O(si, di, 0), cl = closeAt(si, di, orBars - 1); if (!(cl > o) || !(h > l)) continue; // green opening range
      const rv = relVol(si, di, orBars); if (!(rv >= minRv)) continue;
      c.push({ si, h, l, rv });
    }
    c.sort((a, b) => b.rv - a.rv);
    const fills = [];
    for (const x of c.slice(0, topN)) {
      for (let s = orBars; s < EXIT; s++) {
        const hh = H(x.si, di, s); if (!(hh > 0)) continue;
        if (hh > x.h) { const o = O(x.si, di, s); const px = Math.max(x.h * 1.0005, o > 0 ? o : 0); if (roomUp(x.si, di, px) < 0.01) break; fills.push({ s, x, px }); break; }
      }
    }
    fills.sort((a, b) => a.s - b.s || b.x.rv - a.x.rv);
    for (const f of fills.slice(0, 3)) {
      // entry bar: price may have hit the stop before or after the break - count the stop if the bar's low reaches it (pessimistic)
      tr.push({ di, v: walkLong(f.x.si, di, f.s, f.px, f.x.l) });
      trNoStop.push({ di, v: walkLong(f.x.si, di, f.s + 1, f.px, 0) });
    }
  }
  report(`OR ${orBars * 5} min, Rs ${minCr} cr+, vol ${minRv}x+, top ${topN} by volume, stop OR low`, tr);
  report(`   same, no stop (sell 15:20)`, trNoStop);
}

// ================= B. INTRADAY SMART RANKER =================
P('\nB) INTRADAY SMART RANKER: at time T, score every stock on the morning so far, buy the top 3 at T, sell 15:20. Walk-forward by month.');
const FEAT = ['gap', 'retOpen', 'retPrev', 'relVol', 'rangePos', 'vwapDist', 'rangeSize', 'mktRet', 'relRet', 'yRet', 'ret5d', 'ret20d', 'atr10', 'logCr', 'lastBar', 'vsPrevHigh', 'vs20High', 'upBars', 'lastBarVol', 'firstBar', 'relVolY'];
const NF = FEAT.length;
function rowsAt(e) {
  const X = [], Y = [], M = [];
  for (let di = 21; di < ND; di++) {
    const cand = [];
    for (let si = 0; si < NS; si++) {
      if (!ok(si, di)) continue;
      const o = O(si, di, 0), c = closeAt(si, di, e - 1), px = O(si, di, e), ex = closeAt(si, di, EXIT);
      if (!(o > 0 && c > 0 && px > 0 && ex > 0)) continue;
      let h = -Infinity, l = Infinity, pv = 0, vv = 0, up = 0;
      for (let s = 0; s < e; s++) { const hh = H(si, di, s), ll = L(si, di, s), cc = C(si, di, s), v = V(si, di, s); if (cc === cc) { h = Math.max(h, hh); l = Math.min(l, ll); pv += ((hh + ll + cc) / 3) * v; vv += v; if (cc > O(si, di, s)) up++; } }
      const j = si * ND + di, p = dayC[j - 1];
      let atr = 0, na = 0; for (let k = di - 10; k < di; k++) { const x = dayH[si * ND + k] - dayL[si * ND + k], pc = dayC[si * ND + k - 1]; if (x === x && pc > 0) { atr += x / pc; na++; } }
      let h20 = 0; for (let k = di - 20; k < di; k++) h20 = Math.max(h20, dayC[si * ND + k] || 0);
      const lb = e - 1, lv = V(si, di, lb);
      cand.push({ si, px, ex, f: [o / p - 1, c / o - 1, c / p - 1, relVol(si, di, e), h > l ? (c - l) / (h - l) : 0.5, vv > 0 ? c / (pv / vv) - 1 : NaN, (h - l) / o, 0, 0,
        p / dayC[j - 2] - 1, p / dayC[j - 6] - 1, p / dayC[j - 21] - 1, na ? atr / na : NaN, Math.log(AVG[j]), C(si, di, lb) / O(si, di, lb) - 1, h / dayH[j - 1] - 1, c / h20 - 1, up / e, vv > 0 && lv === lv ? lv / (vv / e) : NaN,
        C(si, di, 0) / o - 1, crDay[j - 1] / (AVG[j] || NaN)] });
    }
    const mk = median(cand.map((x) => x.f[1]));
    for (const x of cand) { x.f[7] = mk; x.f[8] = x.f[1] - mk; if (roomUp(x.si, di, x.px) < 0.01) continue; X.push(x.f.map((v) => (Number.isFinite(v) ? v : NaN))); Y.push(Math.max(-0.1, Math.min(0.1, x.ex / x.px - 1)) - COST); M.push({ di, si: x.si, px: x.px }); }
  }
  return { X, Y, M };
}
// small boosted-tree model on 32 buckets per clue
function fitPredict(X, Y, trainIdx, testIdx, { trees = 150, depth = 3, lr = 0.05, minLeaf = 400 } = {}) {
  const th = []; for (let j = 0; j < NF; j++) { const v = trainIdx.map((r) => X[r][j]).filter((x) => !Number.isNaN(x)).sort((a, b) => a - b); const t = []; for (let q = 1; q < 32; q++) t.push(v[Math.floor((q / 32) * (v.length - 1))]); th.push(t); }
  const bin = (j, x) => { if (Number.isNaN(x)) return 0; let lo = 0, hi = 31; while (lo < hi) { const m = (lo + hi) >> 1; if (x > th[j][m]) lo = m + 1; else hi = m; } return lo + 1; };
  const B = X.map((row) => Uint8Array.from(row, (x, j) => bin(j, x)));
  const base = mean(trainIdx.map((r) => Y[r])); const pred = new Float64Array(X.length).fill(base); const out = new Float64Array(X.length).fill(base);
  const hs = new Float64Array(33), hc = new Float64Array(33);
  for (let t = 0; t < trees; t++) {
    const tree = [null]; let level = [{ id: 0, rows: trainIdx }];
    for (let d = 0; d <= depth; d++) {
      const next = [];
      for (const nd of level) {
        const rs = nd.rows; let S = 0; for (const r of rs) S += Y[r] - pred[r]; const n = rs.length; let best = null;
        if (d < depth && n >= 2 * minLeaf) for (let f = 0; f < NF; f++) {
          hs.fill(0); hc.fill(0); for (const r of rs) { const b = B[r][f]; hs[b] += Y[r] - pred[r]; hc[b]++; }
          let sl = 0, cl = 0; for (let b = 0; b < 32; b++) { sl += hs[b]; cl += hc[b]; if (cl < minLeaf || n - cl < minLeaf) continue; const g = sl * sl / cl + (S - sl) ** 2 / (n - cl) - S * S / n; if (!best || g > best.g) best = { g, f, b }; }
        }
        if (best && best.g > 0) { const Lr = [], Rr = []; for (const r of rs) (B[r][best.f] <= best.b ? Lr : Rr).push(r); const li = tree.push(null) - 1, ri = tree.push(null) - 1; tree[nd.id] = [best.f, best.b, li, ri]; next.push({ id: li, rows: Lr }, { id: ri, rows: Rr }); }
        else tree[nd.id] = [-1, lr * (n ? S / n : 0)];
      }
      level = next; if (!level.length) break;
    }
    const leaf = (r) => { let n = tree[0]; while (n[0] >= 0) n = tree[B[r][n[0]] <= n[1] ? n[2] : n[3]]; return n[1]; };
    for (const r of trainIdx) pred[r] += leaf(r);
    for (const r of testIdx) out[r] += leaf(r);
  }
  return out;
}
const checkMonths = ['07', '08', '09', '10', '11'];
for (const [e, label] of [[3, '9:30'], [6, '9:45'], [9, '10:00'], [15, '10:30']]) {
  const { X, Y, M } = rowsAt(e);
  const picks = { model: [], momentum: [], rvol: [] };
  for (const mon of checkMonths) {
    const trainIdx = [], testIdx = [];
    M.forEach((m, r) => { const mm = String(days[m.di]).slice(4, 6); if (mm < mon) trainIdx.push(r); else if (mm === mon) testIdx.push(r); });
    if (trainIdx.length < 20000) continue;
    const sc = fitPredict(X, Y, trainIdx, testIdx);
    const byDay = new Map(); for (const r of testIdx) (byDay.get(M[r].di) ?? byDay.set(M[r].di, []).get(M[r].di)).push(r);
    for (const [di, rs] of byDay) {
      for (const r of [...rs].sort((a, b) => sc[b] - sc[a]).slice(0, 3)) picks.model.push({ di, v: Y[r] });
      for (const r of [...rs].sort((a, b) => X[b][8] - X[a][8]).slice(0, 3)) picks.momentum.push({ di, v: Y[r] }); // simple: strongest vs market
      for (const r of [...rs].filter((r) => X[r][1] > 0).sort((a, b) => (X[b][3] || 0) - (X[a][3] || 0)).slice(0, 3)) picks.rvol.push({ di, v: Y[r] }); // simple: up + most unusual volume
    }
  }
  report(`${label} MODEL top 3 (learns from earlier months only)`, picks.model);
  report(`${label} simple: top 3 strongest vs market`, picks.momentum);
  report(`${label} simple: top 3 unusual volume, up since open`, picks.rvol);
}
fs.writeFileSync(new URL('intraday-longs-report.txt', DIR), out.join('\n'));
