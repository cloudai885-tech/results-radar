// Step 46: OVERNIGHT effect. Buy near the close (3:20 pm, ~closing price), sell at the NEXT open (or next close).
// Do stocks with a given end-of-day footprint gap UP the next morning more than costs?
// Data: market-2021.json rows [dayIdx, prev, open, high, low, close, turnoverCr, delivery%]. Delivery% is published
// after the close -> NOT used as a 3:20 clue. Stocks locked at the upper circuit (close==high, up 1.9%+) skipped (can't buy).
// Costs 0.4% round trip (delivery: STT 0.1% x2, stamp, DP charge). ETFs excluded with etfList().
// Train 2021-2024, test 2025-2026, plus the last 6 months.
//   node research/46-overnight.mjs
import fs from 'node:fs';
import { etfList } from '../src/sources.mjs';

const ETFS = await etfList();
const isEtf = (s) => (ETFS.has ? ETFS.has(s) : ETFS.includes(s));
const { days, stocks } = JSON.parse(fs.readFileSync(new URL('../data/research/market-2021.json', import.meta.url), 'utf8'));
const COST = 0.004, LAST6 = '2026-05-20';
const period = (d) => (d >= LAST6 ? ['test', 'last6'] : d >= '2025-01-01' ? ['test'] : ['train']);

// per stock: index rows by day, compute features known at the close of day i
const rowsByDay = new Map(); // dayIdx -> [{s, f...}]
const mret = new Map(); // dayIdx -> [returns] for market breadth
for (const [s, rows] of Object.entries(stocks)) {
  if (isEtf(s)) continue;
  for (let k = 20; k < rows.length - 1; k++) {
    const [i, prev, o, h, l, c, cr] = rows[k], nx = rows[k + 1];
    if (nx[0] !== i + 1 || !prev || !c || !nx[2]) continue; // need the very next session
    const avgCr = rows.slice(k - 20, k).reduce((a, r) => a + r[6], 0) / 20;
    if (avgCr < 5) continue; // Rs 5 cr+/day (fills, from research 28)
    const ret = c / prev - 1, rng = h > l ? (c - l) / (h - l) : 0.5;
    if (h === c && ret >= 0.019) continue; // likely locked at upper circuit
    const r5 = c / rows[k - 5][5] - 1, r20 = c / rows[k - 20][5] - 1;
    const hi20 = Math.max(...rows.slice(k - 20, k).map((r) => r[3]));
    const x = { s, ret, rng, vol: cr / avgCr, r5, r20, brk: c > hi20, on: nx[2] / c - 1, nd: nx[5] / c - 1 };
    if (!rowsByDay.has(i)) rowsByDay.set(i, []);
    rowsByDay.get(i).push(x);
    if (!mret.has(i)) mret.set(i, []); mret.get(i).push(ret);
  }
}
const med = (a) => { const b = [...a].sort((x, y) => x - y); return b[b.length >> 1]; };
const mkt = new Map([...mret].map(([i, a]) => [i, med(a)]));

const rules = {
  'ALL stocks (baseline)': () => true,
  'Up 3%+ today': (x) => x.ret >= 0.03,
  'Up 3%+, close in top 10% of range': (x) => x.ret >= 0.03 && x.rng >= 0.9,
  'Up 3%+, top 10% range, volume 2x+': (x) => x.ret >= 0.03 && x.rng >= 0.9 && x.vol >= 2,
  'Up 5%+, top 10% range, volume 2x+': (x) => x.ret >= 0.05 && x.rng >= 0.9 && x.vol >= 2,
  'Close at 20-day high, top 10% range, vol 2x': (x) => x.brk && x.rng >= 0.9 && x.vol >= 2,
  'Up 2%+ on a RED market day (strong hands)': (x, m) => x.ret >= 0.02 && m <= -0.005 && x.rng >= 0.8,
  'Down 3%+, close in bottom 10% (panic close)': (x) => x.ret <= -0.03 && x.rng <= 0.1,
  'Down 5%+, close in bottom 10%': (x) => x.ret <= -0.05 && x.rng <= 0.1,
  'Down 3%+ but closed in top 30% (bought back)': (x) => x.ret <= -0.03 && x.rng >= 0.7,
};
const out = [];
const P = (s) => { console.log(s); out.push(s); };
P(`OVERNIGHT test: buy at close of day d, sell at d+1 OPEN ("ON") or d+1 CLOSE ("1D"). Rs 5 cr+/day companies, costs ${COST * 100}% round trip.`);
P(`Days ${days[21]}..${days.at(-2)}. "top3" = each day only the 3 with the biggest volume jump among matches (a real 1-3 picks/day list).\n`);
for (const [name, f] of Object.entries(rules)) {
  const acc = {};
  for (const [i, xs] of rowsByDay) {
    const d = days[i], m = mkt.get(i);
    const hit = xs.filter((x) => f(x, m));
    if (!hit.length) continue;
    const top3 = [...hit].sort((a, b) => b.vol - a.vol).slice(0, 3);
    for (const p of period(d)) for (const [tag, set] of [['all', hit], ['top3', top3]]) {
      const a = (acc[p + tag] ??= { n: 0, on: 0, nd: 0, win: 0, days: 0, dayOn: [] });
      a.days++; a.n += set.length;
      const dOn = set.reduce((z, x) => z + x.on, 0) / set.length - COST;
      a.dayOn.push(dOn);
      for (const x of set) { a.on += x.on - COST; a.nd += x.nd - COST; a.win += x.on > COST ? 1 : 0; }
    }
  }
  P(name);
  for (const tag of ['all', 'top3']) {
    const cell = (p) => { const a = acc[p + tag]; if (!a) return 'none'.padEnd(44); return `n=${String(a.n).padStart(6)} ON ${(a.on / a.n * 100).toFixed(2).padStart(6)}% 1D ${(a.nd / a.n * 100).toFixed(2).padStart(6)}% win ${(a.win / a.n * 100).toFixed(0)}%`; };
    P(`  ${tag.padEnd(4)} TRAIN ${cell('train')} | TEST ${cell('test')} | LAST6 ${cell('last6')}`);
  }
}
fs.writeFileSync(new URL('../data/research/overnight-report.txt', import.meta.url), out.join('\n'));
