// Step 63 (Dec 9 2026): the 52-week-high BREAKOUT SWING (research/26) re-tested on 2021 - Dec 2026 before building it.
// The user wants buys on calm days too; intraday buys have no edge there, this swing did (research 26: +1.2..2.3%/trade).
// Signal at a day's close: close at/above the highest high of the last 250 sessions, turnover 2x its 20-day average, green
// day, close in the top 25% of the day's range, Rs 5 cr+/day, market health (share of Rs 5 cr+ stocks above their 50-day
// average) >= HEALTH. Buy the NEXT open. Exit: stop -8% on the low (a gap below fills at the open), else the first close
// below the 20-day average (sold at that close), max 40 sessions. Delivery: T2T is fine. No ETFs. 0.4% costs.
// Portfolio: SLOTS equal slots, most traded signal first, a signal is skipped if no slot is free.
//   node --max-old-space-size=8000 research/63-breakout-swing.mjs
import fs from 'node:fs';
import { etfList } from '../src/sources.mjs';

const mk = JSON.parse(fs.readFileSync(new URL('../data/research/market-2021.json', import.meta.url), 'utf8'));
const ETFS = await etfList();
const COST = 0.004, D = mk.days, START = '2021-11-01';
const pct = (v, d = 2) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${(v * 100).toFixed(d)}%` : '   -  ');
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);

const S = {};
for (const [s, rows] of Object.entries(mk.stocks)) {
  if (ETFS.has(s) || rows.length < 260) continue;
  const c = rows.map((r) => r[5]);
  const ind = rows.map((r) => ({ day: r[0], prev: r[1], o: r[2], h: r[3], l: r[4], c: r[5], cr: r[6] ?? 0 }));
  let s20 = 0, s50 = 0;
  for (let k = 0; k < ind.length; k++) {
    s20 += c[k] - (k >= 20 ? c[k - 20] : 0); s50 += c[k] - (k >= 50 ? c[k - 50] : 0);
    const x = ind[k];
    x.sma20 = k >= 19 ? s20 / 20 : NaN; x.sma50 = k >= 49 ? s50 / 50 : NaN;
    if (k >= 20) { let t = 0; for (let j = k - 20; j < k; j++) t += ind[j].cr; x.cr20 = t / 20; } else x.cr20 = NaN;
    if (k >= 250) { let m = 0; for (let j = k - 250; j < k; j++) m = Math.max(m, ind[j].h); x.hi250 = m; } else x.hi250 = NaN;
  }
  S[s] = ind;
}
const breadth = D.map(() => [0, 0]);
for (const ind of Object.values(S)) for (const x of ind) if (x.cr20 >= 5 && Number.isFinite(x.sma50)) { breadth[x.day][1]++; if (x.c > x.sma50) breadth[x.day][0]++; }
const health = breadth.map(([a, n]) => (n > 200 ? a / n : NaN));

function trade(ind, k, stopPct) {
  const e = ind[k + 1]; if (!e || e.day !== ind[k].day + 1) return null; // next session must exist
  const buy = e.o, stop = buy * (1 - stopPct);
  for (let j = k + 1; j < ind.length && j <= k + 40; j++) {
    const x = ind[j];
    if (x.l <= stop) return { ret: Math.min(x.o, stop) / buy - 1 - COST, exitDay: x.day, how: 'stop' };
    if (j > k + 1 && x.c < x.sma20) return { ret: x.c / buy - 1 - COST, exitDay: x.day, how: 'below 20d avg' };
    if (j === k + 40) return { ret: x.c / buy - 1 - COST, exitDay: x.day, how: '40 days' };
  }
  const last = ind.at(-1); return { ret: last.c / buy - 1 - COST, exitDay: last.day, how: 'still open', open: true };
}
const sig = (x, v) => x.cr20 >= v.minCr && x.c >= x.hi250 && x.cr >= v.vol * x.cr20 && x.c > x.o && (x.c - x.l) >= 0.75 * (x.h - x.l) && health[x.day] >= v.health;
const collect = (v) => { const tr = []; for (const [s, ind] of Object.entries(S)) for (let k = 250; k < ind.length; k++) { const x = ind[k]; if (D[x.day] < START || !sig(x, v)) continue; const t = k + 1 < ind.length ? trade(ind, k, v.stop) : null; tr.push({ s, d: D[x.day], day: x.day, cr: x.cr20, close: x.c, t }); } return tr; };

const YEARS = [['2022', (d) => d < '2023-01-01'], ['2023', (d) => d.startsWith('2023')], ['2024', (d) => d.startsWith('2024')], ['2025', (d) => d.startsWith('2025')], ['2026 H1', (d) => d >= '2026-01-01' && d < '2026-06-01'], ['Jun-Dec 26', (d) => d >= '2026-06-01']];
function portfolio(sigs, slots) {
  const bySig = new Map(); for (const x of sigs) if (x.t) (bySig.get(x.day + 1) ?? bySig.set(x.day + 1, []).get(x.day + 1)).push(x);
  let cash = 1, open = []; const curve = [], taken = [];
  const first = D.findIndex((d) => d >= START);
  for (let day = first; day < D.length; day++) {
    for (const p of open.filter((p) => p.x.t.exitDay === day && !p.x.t.open)) cash += p.money * (1 + p.x.t.ret);
    open = open.filter((p) => !(p.x.t.exitDay === day && !p.x.t.open));
    const val = () => cash + open.reduce((a, p) => a + p.money, 0);
    for (const x of (bySig.get(day) ?? []).sort((a, b) => b.cr - a.cr)) {
      if (open.length >= slots || open.some((p) => p.x.s === x.s)) continue;
      const money = Math.min(cash, val() / slots); if (money < val() / slots * 0.5) continue;
      cash -= money; open.push({ x, money }); taken.push(x);
    }
    curve.push({ d: D[day], v: cash + open.reduce((a, p) => a + p.money, 0) }); // cost basis (no mark-to-market inside a trade)
  }
  let peak = 0, dd = 0; for (const c of curve) { peak = Math.max(peak, c.v); dd = Math.min(dd, c.v / peak - 1); }
  return { curve, taken, dd };
}

const VARIANTS = [
  { name: 'research 26 rule, health 50%', minCr: 5, vol: 2, health: 0.5, stop: 0.08 },
  { name: 'health 40%', minCr: 5, vol: 2, health: 0.4, stop: 0.08 },
  { name: 'no health filter', minCr: 5, vol: 2, health: 0, stop: 0.08 },
  { name: 'health 50%, Rs 2 cr+', minCr: 2, vol: 2, health: 0.5, stop: 0.08 },
  { name: 'health 50%, vol 1.5x', minCr: 5, vol: 1.5, health: 0.5, stop: 0.08 },
];
for (const v of VARIANTS) {
  const sigs = collect(v), done = sigs.filter((x) => x.t && !x.t.open);
  console.log(`\n== ${v.name}: ${sigs.length} signals, avg hold-to-exit trades ${done.length}`);
  console.log('  every signal: ' + YEARS.map(([l, f]) => { const a = done.filter((x) => f(x.d)).map((x) => x.t.ret); return `${l} ${a.length} ${pct(mean(a), 1)} ${a.length ? Math.round(a.filter((r) => r > 0).length / a.length * 100) : 0}%w`; }).join(' | '));
  for (const slots of [3, 5]) {
    const p = portfolio(sigs, slots);
    console.log(`  ${slots} slots: ${p.taken.length} trades, worst drop ${pct(p.dd, 1)} | ` + YEARS.map(([l, f]) => { const c = p.curve.filter((x) => f(x.d)); return c.length ? `${l} ${pct(c.at(-1).v / c[0].v - 1, 1)}` : ''; }).join(' | '));
  }
  const last6 = sigs.filter((x) => x.d >= '2026-06-01');
  const months = [...new Set(last6.map((x) => x.d.slice(0, 7)))].sort();
  console.log('  signals by month (days with a signal / signals / avg of closed trades): ' + months.map((m) => { const a = last6.filter((x) => x.d.startsWith(m)); const r = a.filter((x) => x.t && !x.t.open).map((x) => x.t.ret); return `${m.slice(5)}: ${new Set(a.map((x) => x.d)).size}d/${a.length} ${pct(mean(r), 1)}`; }).join(', '));
  const recentDays = D.slice(-15);
  console.log(`  health last 15 sessions: ${recentDays.map((d, i) => `${d.slice(5)} ${Math.round(health[D.length - 15 + i] * 100)}%`).join(', ')}`);
  console.log('  signals last 15 sessions: ' + (sigs.filter((x) => x.d >= recentDays[0]).map((x) => `${x.d.slice(5)} ${x.s}${x.t ? ` ${pct(x.t.ret, 1)}${x.t.open ? ' (open)' : ''}` : ' (buy tomorrow)'}`).join(', ') || 'none'));
}
