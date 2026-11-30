// Step 50: GAP-UP FADE SHORT (mirror of Bounce-back). Stock opens UP, short at the open (pre-open sell), cover 3:20 pm or stop.
// Daily bars 2021-26 (market-2021.json), STOP COUNTED FIRST (if the high reached the stop, it is a loss even if it fell later).
// EQ series only (yesterday's sec_bhavdata), companies only, upper-circuit room 3%+ (current bands), locked at upper circuit = cover next open.
// Costs 0.4%. Top 3 a day (most traded). Periods: 2021-23, 2024, 2025, 2026 H1, last 6 months.
//   node --max-old-space-size=6000 research/50-gapup-fade.mjs
import fs from 'node:fs';
import { etfList, fetchCached, mapPool, priceBands } from '../src/sources.mjs';

const DIR = new URL('../data/research/', import.meta.url);
const { days, stocks } = JSON.parse(fs.readFileSync(new URL('market-2021.json', DIR), 'utf8'));
const ETFS = await etfList(), BANDS = await priceBands(), COST = 0.004;
const out = []; const P = (s = '') => { console.log(s); out.push(s); };
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const pct = (v) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${(v * 100).toFixed(2)}%` : '-');
const series = new Map();
const START = days.findIndex((d) => d >= '2021-03-01');
await mapPool([...Array(days.length).keys()].filter((i) => i > START), 6, async (i) => {
  const [Y, M, D] = days[i - 1].split('-');
  const csv = await fetchCached(`https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_${D}${M}${Y}.csv`, { ttlHours: 1e7, attempts: 1 }).catch(() => null);
  if (!csv?.startsWith('SYMBOL')) return;
  const m = new Map(); for (const line of csv.split('\n').slice(1)) { const p = line.split(','); if (p[0]) m.set(p[0].trim(), p[1]?.trim()); }
  series.set(i, m);
});
// market opening gap (median of liquid stocks) per day
const gaps = days.map(() => []);
for (const rows of Object.values(stocks)) for (const r of rows) if (r[6] >= 2 && r[1] > 0 && r[2] > 0 && r[2] !== r[1]) gaps[r[0]].push(r[2] / r[1] - 1);
const mGap = gaps.map((g) => { if (g.length < 100) return NaN; const s = g.sort((a, b) => a - b); return s[s.length >> 1]; });

const cand = new Map(); // dayIdx -> [x]
for (const [s, rows] of Object.entries(stocks)) {
  if (ETFS.has(s)) continue;
  for (let k = 20; k < rows.length; k++) {
    const [i, prev, o, h, l, c] = rows[k]; if (i <= START || !(prev > 0 && o >= 5)) continue;
    if (series.get(i)?.get(s) !== 'EQ') continue;
    const avgCr = rows.slice(k - 20, k).reduce((a, r) => a + r[6], 0) / 20; if (avgCr < 5) continue;
    const gap = o / prev - 1; if (gap < 0.01) continue;
    const band = BANDS.get(s); const uc = band ? prev * (1 + band) : Infinity;
    if (uc / o - 1 < 0.03) continue;
    const yRet = rows[k - 1][5] / rows[k - 1][1] - 1, r5 = rows[k - 1][5] / rows[k - 6][5] - 1;
    const nxO = rows[k + 1]?.[0] === i + 1 ? rows[k + 1][2] : c;
    if (!cand.has(i)) cand.set(i, []);
    cand.get(i).push({ s, gap, avgCr, o, h, l, c, uc, nxO, yRet, r5, rel: gap - (mGap[i] || 0) });
  }
}
function shortRet(x, stop) {
  if (x.h >= x.uc * 0.999 && x.c >= x.uc * 0.999) return -(x.nxO / x.o - 1) - COST; // locked at upper circuit: cover next open
  if (stop && x.h >= x.o * (1 + stop)) return -stop - COST; // stop first (conservative)
  return -(x.c / x.o - 1) - COST;
}
const PER = [['2021-23', (d) => d < '2024-01-01'], ['2024', (d) => d.startsWith('2024')], ['2025', (d) => d.startsWith('2025')], ['2026H1', (d) => d >= '2026-01-01' && d < '2026-06-01'], ['last6m', (d) => d >= '2026-06-01']];
const RULES = {
  'opens +1..+2%': (x) => x.gap < 0.02,
  'opens +2..+4%': (x) => x.gap >= 0.02 && x.gap < 0.04,
  'opens +4..+7%': (x) => x.gap >= 0.04 && x.gap < 0.07,
  'opens +7%+': (x) => x.gap >= 0.07,
  'opens +2..+7%, 2%+ above market': (x) => x.gap >= 0.02 && x.gap < 0.07 && x.rel >= 0.02,
  'opens +2..+7% after UP 3%+ yesterday': (x) => x.gap >= 0.02 && x.gap < 0.07 && x.yRet >= 0.03,
  'opens +2..+7% after 10%+ in 5 days': (x) => x.gap >= 0.02 && x.gap < 0.07 && x.r5 >= 0.10,
  'opens +2..+7% after DOWN yesterday': (x) => x.gap >= 0.02 && x.gap < 0.07 && x.yRet < 0,
};
P(`GAP-UP FADE SHORT, daily bars ${days[START]}..${days.at(-1)}, Rs 5 cr+, EQ only, UC room 3%+, costs 0.4%, stop counted first.`);
P('Top 3 per day by turnover. Cell = avg per trade | won | green days | days with a trade.\n');
for (const stop of [0.02, 0.03, 0.05]) {
  P(`--- stop ${stop * 100}% ---`);
  for (const [name, f] of Object.entries(RULES)) {
    const cells = PER.map(([pn, pf]) => {
      const tr = [], dv = [];
      for (const [i, xs] of cand) { if (!pf(days[i])) continue; const pick = xs.filter(f).sort((a, b) => b.avgCr - a.avgCr).slice(0, 3); if (!pick.length) continue; const r = pick.map((x) => shortRet(x, stop)); tr.push(...r); dv.push(mean(r)); }
      return `${pn} ${pct(mean(tr)).padStart(6)} w${Math.round(tr.filter((v) => v > 0).length / (tr.length || 1) * 100)}% g${Math.round(dv.filter((v) => v > 0).length / (dv.length || 1) * 100)}% ${dv.length}d`;
    });
    P(`  ${name.padEnd(38)} ${cells.join(' | ')}`);
  }
}
fs.writeFileSync(new URL('gapup-fade-report.txt', DIR), out.join('\n'));

// ---- 2026 regime check: BUY the big gap-ups instead (momentum), month by month 2025-26 ----
P('\nLONG gap-up momentum (buy at open, stop counted first, sell 3:20), top 3 by turnover, need 3%+ room to the upper circuit. Month by month:');
function longRet(x, stop) {
  if (stop && x.l <= x.o * (1 - stop)) return -stop - COST;
  return Math.min(x.c, x.uc) / x.o - 1 - COST;
}
for (const [name, f] of [['opens +5%+', (x) => x.gap >= 0.05], ['opens +7%+', (x) => x.gap >= 0.07], ['opens +4..+10%, 2%+ above market', (x) => x.gap >= 0.04 && x.gap < 0.10 && x.rel >= 0.02]]) for (const stop of [0.03, 0.05]) {
  const byM = new Map();
  for (const [i, xs] of cand) {
    const d = days[i]; if (d < '2025-01-01') continue;
    const pick = xs.filter(f).sort((a, b) => b.avgCr - a.avgCr).slice(0, 3); if (!pick.length) continue;
    const m = d.slice(0, 7); if (!byM.has(m)) byM.set(m, []); byM.get(m).push(...pick.map((x) => longRet(x, stop)));
  }
  const ms = [...byM.keys()].sort();
  P(`  ${name}, stop ${stop * 100}%: ` + ms.map((m) => `${m.slice(2)} ${pct(mean(byM.get(m)))}(${byM.get(m).length})`).join(' '));
}
fs.writeFileSync(new URL('gapup-fade-report.txt', DIR), out.join('\n'));
