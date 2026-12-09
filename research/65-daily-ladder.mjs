// Step 65 (Dec 9 2026): a pick EVERY day (user's demand). Ladder = take the strongest tier that has a stock today:
// tier 1 gap-down 3-5% after an earlier big fall, tier 2 gap-down 2-5% after an earlier fall, then FILLER candidates
// tested only on the days tiers 1-2 are empty. Same engine as research/62 (daily bars, stop first, circuit locks,
// no T2T/ETF, 0.4% costs, top 3 by turnover).
//   node --max-old-space-size=8000 research/65-daily-ladder.mjs
import fs from 'node:fs';
import { etfList, fetchCached, mapPool, priceBands } from '../src/sources.mjs';

const mk = JSON.parse(fs.readFileSync(new URL('../data/research/market-2021.json', import.meta.url), 'utf8'));
const ETFS = await etfList(), BANDS = await priceBands(1e7);
const COST = 0.004;
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const pct = (v, d = 2) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${(v * 100).toFixed(d)}%` : '   -  ');
const D = mk.days, N = D.length;
const START = D.findIndex((d) => d >= '2021-06-01');

// per day: symbol -> row index;  r = [day, prevClose, open, high, low, close, turnoverCr, deliv]
const byDay = D.map(() => new Map());
for (const [s, rows] of Object.entries(mk.stocks)) rows.forEach((r, k) => byDay[r[0]].set(s, k));
const row = (s, i) => { const k = byDay[i]?.get(s); return k == null ? null : mk.stocks[s][k]; };
const mGap = [];
for (let i = 1; i < N; i++) { const g = []; for (const [s, k] of byDay[i]) { const r = mk.stocks[s][k]; if (r[1] > 0 && (r[6] ?? 0) >= 2 && r[2] !== r[1]) g.push(r[2] / r[1] - 1); } mGap[i] = g.length > 200 ? median(g) : null; }
// 20-day median turnover (known before the day)
const crOf = (s, i) => { const a = []; for (let j = i - 1; j >= Math.max(0, i - 20); j--) { const r = row(s, j); if (r) a.push(r[6] ?? 0); } return a.length >= 5 ? median(a) : 0; };

const series = new Map();
await mapPool([...Array(N).keys()].filter((i) => i >= START), 6, async (i) => {
  const [Y, M, Dd] = D[i - 1].split('-');
  const csv = await fetchCached(`https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_${Dd}${M}${Y}.csv`, { ttlHours: 1e7, attempts: 1 }).catch(() => null);
  if (!csv?.startsWith('SYMBOL')) return;
  const m = new Set(); for (const line of csv.split('\n').slice(1)) { const p = line.split(','); if (p[1]?.trim() === 'BE') m.add(p[0].trim()); }
  series.set(i, m);
});

function trade(s, i, stop, tgt) {
  const r = row(s, i), o = r[2], band = BANDS.get(s);
  if (r[4] <= o * (1 - stop)) {
    const lc = band != null ? r[1] * (1 - band) : -1;
    if (band != null && r[5] <= lc * 1.001 && r[4] >= lc * 0.999) { const n = row(s, i + 1); return (n ? n[2] : r[5]) / o - 1 - COST; } // locked: out next open
    return Math.min(-stop, r[2] / o - 1) - COST;
  }
  if (tgt && r[3] >= o * (1 + tgt)) return tgt - COST;
  return r[5] / o - 1 - COST;
}
const room = (s, r) => { const b = BANDS.get(s); return b == null ? Infinity : 1 - r[1] * (1 - b) / r[2]; };

// candidate generators: (s, i, r, ctx) -> boolean. ctx: y = yesterday's return, fb = big fall in 5 sessions before yday
const RULES = {
  'T1 gap-down 3-5% + fb': { stop: 0.03, tgt: 0.07, minCr: 1, f: (c) => c.y > -0.08 && c.g <= -0.03 && c.g > -0.0495 && c.fb },
  'T2 gap-down 2-3% + fb': { stop: 0.03, tgt: 0.07, minCr: 1, f: (c) => c.y > -0.08 && c.g <= -0.02 && c.g > -0.03 && c.fb },
  'F-a gap -1..-2% + fb': { stop: 0.03, tgt: 0.05, minCr: 1, f: (c) => c.y > -0.08 && c.g <= -0.01 && c.g > -0.02 && c.fb },
  'F-b 2+ big falls, opens 0..-2%': { stop: 0.03, tgt: 0.05, minCr: 1, f: (c) => c.g <= 0 && c.g > -0.02 && c.nfb >= 2 },
  'F-c yday -3%+, gap -1..-3 no fb': { stop: 0.03, tgt: 0.05, minCr: 1, f: (c) => c.y <= -0.03 && c.y > -0.08 && c.g <= -0.01 && c.g > -0.03 && !c.fb },
  'F-d big stock gap -1..-3%': { stop: 0.03, tgt: 0.05, minCr: 50, f: (c) => c.y > -0.08 && c.g <= -0.01 && c.g > -0.03 },
  'F-e momentum 60d high, flat open': { stop: 0.03, tgt: 0.05, minCr: 5, f: (c) => c.hi60 && c.y > 0.02 && c.g >= 0 && c.g <= 0.01 && c.vol2 },
  'F-f any gap -1..-2% Rs5cr+': { stop: 0.03, tgt: 0.05, minCr: 5, f: (c) => c.y > -0.08 && c.g <= -0.01 && c.g > -0.02 },
};
const res = Object.fromEntries(Object.keys(RULES).map((k) => [k, []])); // [{ i, rets }]
for (let i = START; i < N; i++) {
  if (mGap[i] == null) continue;
  const be = series.get(i) ?? new Set();
  const cands = Object.fromEntries(Object.keys(RULES).map((k) => [k, []]));
  for (const [s, k] of byDay[i]) {
    const r = mk.stocks[s][k];
    if (!(r[1] >= 1) || !(r[2] > 0) || be.has(s) || ETFS.has(s)) continue;
    const y1 = row(s, i - 1); if (!y1 || !(y1[1] > 0)) continue;
    const g = r[2] / r[1] - 1; if (g > 0.01) continue;
    if (room(s, r) < 0.03) continue; // live room rule
    let fb = false, nfb = 0, hi = 0; for (let j = i - 2; j >= i - 6; j--) { const x = row(s, j); if (x && x[1] > 0 && x[5] / x[1] - 1 <= -0.045) { fb = true; nfb++; } }
    if (y1[5] / y1[1] - 1 <= -0.045) nfb++;
    for (let j = i - 1; j >= i - 60; j--) { const x = row(s, j); if (x) hi = Math.max(hi, x[3]); }
    const c = { g, y: y1[5] / y1[1] - 1, fb, nfb, mg: mGap[i], hi60: y1[5] >= hi * 0.97, vol2: (y1[6] ?? 0) >= 2 * crOf(s, i - 1) };
    let cr = null;
    for (const [name, R] of Object.entries(RULES)) {
      if (!R.f(c)) continue;
      cr ??= crOf(s, i); if (cr < R.minCr) continue;
      cands[name].push({ s, cr });
    }
  }
  for (const [name, R] of Object.entries(RULES)) {
    const top = cands[name].sort((a, b) => b.cr - a.cr).slice(0, 3);
    if (top.length) res[name].push({ i, rets: top.map((x) => trade(x.s, i, R.stop, R.tgt)), syms: top.map((x) => x.s) });
  }
}

const L6 = D.findIndex((d) => d >= '2026-06-01');
const P = [['2021-22', (d) => d < '2023-01-01'], ['2023', (d) => d.startsWith('2023')], ['2024', (d) => d.startsWith('2024')], ['2025', (d) => d.startsWith('2025')], ['2026 Jan-May', (d) => d >= '2026-01-01' && d < '2026-06-01'], ['Jun-Dec 2026', (d) => d >= '2026-06-01']];
const byI = Object.fromEntries(Object.entries(res).map(([k, a]) => [k, new Map(a.map((x) => [x.i, x]))]));
const mean = (a) => (a.length ? a.reduce((p, v) => p + v, 0) / a.length : NaN);
const fmtA = (a) => (a.length ? `${String(a.length).padStart(4)}d ${pct(mean(a))}` : '   -        ');
const days = []; for (let i = START; i < N; i++) if (mGap[i] != null) days.push(i);
const T = ['T1 gap-down 3-5% + fb', 'T2 gap-down 2-3% + fb'];
console.log('Each tier ALONE (avg per trade-day, days it trades):');
for (const k of Object.keys(RULES)) console.log(k.padEnd(34), P.map(([, f]) => fmtA(res[k].filter((x) => f(D[x.i])).map((x) => mean(x.rets)))).join('  '));
console.log('\nFILLERS only on days with NO tier 1-2 pick:');
for (const k of Object.keys(RULES).filter((k) => !T.includes(k))) console.log(k.padEnd(34), P.map(([, f]) => fmtA(days.filter((i) => f(D[i]) && !T.some((t) => byI[t].has(i)) && byI[k].has(i)).map((i) => mean(byI[k].get(i).rets)))).join('  '));
console.log('\nLADDER T1 -> T2 -> filler (first that has a stock):');
for (const fl of Object.keys(RULES).filter((k) => !T.includes(k))) {
  const order = [...T, fl];
  const out = P.map(([, f]) => { const ds = days.filter((i) => f(D[i])); const r = ds.map((i) => { const k = order.find((t) => byI[t].has(i)); return k ? mean(byI[k].get(i).rets) : null; }).filter((v) => v != null); return `${Math.round(r.length / ds.length * 100)}% days ${pct(mean(r))}`; });
  console.log(('T1>T2>' + fl).padEnd(44), out.join(' | '));
}
