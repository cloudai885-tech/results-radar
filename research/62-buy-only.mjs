// Step 62 (Dec 9 2026): BUY-ONLY daily signals. Why did TODAY'S BUY send no buy since Nov 23, and which looser buy rule
// still makes money? Daily bars (market-2021.json), buy at the official open, stop checked first (conservative),
// +target else close, 0.4% costs. Circuit locks modelled with today's NSE bands: a buy that closes locked at the lower
// circuit with the stop hit is sold at the NEXT open. No T2T (series from the previous day's bhavcopy), no ETFs.
// Every rule: top 3 a day by turnover, money split equally. Reports per period, the last 6 months by month, and the
// last 15 sessions day by day.
//   node --max-old-space-size=8000 research/62-buy-only.mjs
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
  'Panic HIGH (live)': { stop: 0.03, tgt: null, minCr: 20, f: (c) => c.mg <= -0.012 && c.g <= -0.03 && c.g > -0.0495 },
  'Bounce NOW (live)': { stop: 0.03, tgt: 0.07, minCr: 1, f: (c) => c.y <= -0.03 && c.y > -0.08 && c.g <= -0.02 && c.g > -0.0495 && c.fb },
  'Bounce no-fellBefore': { stop: 0.03, tgt: 0.07, minCr: 1, f: (c) => c.y <= -0.03 && c.y > -0.08 && c.g <= -0.02 && c.g > -0.0495 },
  'Bounce yday -2%+, fb': { stop: 0.03, tgt: 0.07, minCr: 1, f: (c) => c.y <= -0.02 && c.y > -0.08 && c.g <= -0.02 && c.g > -0.0495 && c.fb },
  'Bounce fb, any yday': { stop: 0.03, tgt: 0.07, minCr: 1, f: (c) => c.y > -0.08 && c.g <= -0.02 && c.g > -0.0495 && c.fb },
  'Gap-down 3-5%, fb only': { stop: 0.03, tgt: 0.07, minCr: 1, f: (c) => c.y > -0.08 && c.g <= -0.03 && c.g > -0.0495 && c.fb },
  'Gap-down 2-5%, Rs5cr+': { stop: 0.03, tgt: 0.07, minCr: 5, f: (c) => c.y > -0.08 && c.g <= -0.02 && c.g > -0.0495 },
  'Gap-down 2-5% any': { stop: 0.03, tgt: 0.07, minCr: 1, f: (c) => c.y > -0.08 && c.g <= -0.02 && c.g > -0.0495 },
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
    const g = r[2] / r[1] - 1; if (g > -0.02 && !(mGap[i] <= -0.012)) continue; // all rules need a gap down
    if (room(s, r) < 0.03) continue; // live room rule
    let fb = false; for (let j = i - 2; j >= i - 6; j--) { const x = row(s, j); if (x && x[1] > 0 && x[5] / x[1] - 1 <= -0.045) fb = true; }
    const c = { g, y: y1[5] / y1[1] - 1, fb, mg: mGap[i] };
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
const periods = [['2021-22', (d) => d < '2023-01-01'], ['2023', (d) => d.startsWith('2023')], ['2024', (d) => d.startsWith('2024')], ['2025', (d) => d.startsWith('2025')], ['2026 Jan-May', (d) => d >= '2026-01-01' && d < '2026-06-01'], ['Jun-Dec 2026', (d) => d >= '2026-06-01']];
const sum = (a) => { const t = a.flatMap((x) => x.rets), days = a.map((x) => x.rets.reduce((p, v) => p + v, 0) / x.rets.length);
  return { n: t.length, d: a.length, avg: t.reduce((p, v) => p + v, 0) / t.length, won: t.filter((v) => v > 0).length / t.length, day: days.reduce((p, v) => p + v, 0) / days.length }; };
const fmt = (x) => (x.n ? `${String(x.n).padStart(4)} tr ${String(x.d).padStart(3)} d ${pct(x.avg)} ${String(Math.round(x.won * 100)).padStart(2)}%w` : '      none                ');
console.log(`Data ${D[START]} .. ${D[N - 1]} (${N - START} sessions). Last 6 months = ${N - L6} sessions.\n`);
console.log('rule'.padEnd(24), periods.map(([p]) => p.padEnd(27)).join(''));
for (const [name, a] of Object.entries(res)) console.log(name.padEnd(24), periods.map(([, f]) => fmt(sum(a.filter((x) => f(D[x.i])))).padEnd(27)).join(''));

console.log('\nLast 6 months by month (trades, days with a trade, avg/trade):');
const months = [...new Set(D.slice(L6).map((d) => d.slice(0, 7)))];
console.log(''.padEnd(24), months.map((m) => m.padEnd(22)).join(''));
for (const [name, a] of Object.entries(res)) console.log(name.padEnd(24), months.map((m) => { const x = sum(a.filter((y) => D[y.i].startsWith(m))); return (x.n ? `${x.d}d ${pct(x.avg)}` : '-').padEnd(22); }).join(''));

console.log('\nLast 15 sessions (market gap, then picks per rule):');
for (let i = N - 15; i < N; i++) {
  const parts = Object.entries(res).map(([name, a]) => { const x = a.find((y) => y.i === i); return x ? `${name.split(' ')[0]}${name.includes('no-') ? '-nofb' : ''}: ${x.syms.map((s, k) => `${s} ${pct(x.rets[k], 1)}`).join(', ')}` : null; }).filter(Boolean);
  console.log(D[i], `mkt ${pct(mGap[i], 1)}`, parts.slice(0, 3).join(' | ') || 'nothing');
}

if (process.env.DETAIL) for (const name of process.env.DETAIL.split(';')) {
  console.log(`\n${name}, last 25 sessions:`);
  for (const x of res[name].filter((y) => y.i >= N - 25)) console.log(' ', D[x.i], x.syms.map((s, k) => { const r = row(s, x.i); return `${s} (open ${pct(r[2] / r[1] - 1, 1)}, ${pct(x.rets[k], 1)})`; }).join(', '));
}
