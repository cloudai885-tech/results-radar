// Step 48: smart-ranker top-3 picks (research 44, NOBAND walk-forward) replayed on Upstox 1-MINUTE bars (data/research/min1p).
// Question: does waiting 5-15 minutes and buying only the picks that hold up ("confirmation") fix the ranker's weak 2026?
// Exits on minute bars: stop checked bar by bar (exact order), else sell at the 15:20 bar close. Costs 0.4%.
//   node research/48-ranker-1min.mjs
import fs from 'node:fs';
import zlib from 'node:zlib';

const DIR = new URL('../data/research/', import.meta.url);
const picks = JSON.parse(fs.readFileSync(new URL('ml-ranker-picks-noband.json', DIR), 'utf8')).filter((p) => p.d >= '2022-01-01');
const COST = 0.004;
// load each stock once, keep only the pick days (all 1-min bars of 1,400 stocks do not fit in memory)
const need = new Map(); for (const p of picks) { if (!need.has(p.s)) need.set(p.s, new Set()); need.get(p.s).add(+p.d.replaceAll('-', '')); }
const dayBars = new Map(); // 'SYM|yyyymmdd' -> [[hhmm,o,h,l,c,v]]
for (const [sym, ds] of need) {
  const f = new URL(`min1p/${sym}.bin.gz`, DIR); if (!fs.existsSync(f)) continue;
  const b = zlib.gunzipSync(fs.readFileSync(f)); const a = new Int32Array(b.buffer, b.byteOffset, b.length / 4);
  for (let i = 0; i < a.length; i += 7) { const d = a[i]; if (!ds.has(d)) continue; const k = sym + '|' + d; if (!dayBars.has(k)) dayBars.set(k, []); dayBars.get(k).push([a[i + 1], a[i + 2] / 100, a[i + 3] / 100, a[i + 4] / 100, a[i + 5] / 100, a[i + 6]]); }
}
const bars = (sym) => ({ get: (d) => dayBars.get(sym + '|' + d) });
// entry rule -> {t: entry bar index, px} or null ; exit: stop on minute lows after entry, else close of last bar <= 15:20
function run(day, entry, stop) {
  const e = entry(day); if (!e) return null;
  let i = e.i + 1;
  for (; i < day.length && day[i][0] <= 1520; i++) {
    if (stop && day[i][3] <= e.px * (1 - stop)) return Math.min(day[i][1], e.px * (1 - stop)) / e.px - 1 - COST; // gap through stop -> bar open
  }
  const last = day.filter((b) => b[0] <= 1520).at(-1);
  return last[4] / e.px - 1 - COST;
}
const at = (day, hhmm) => day.findIndex((b) => b[0] >= hhmm);
const ENTRIES = {
  'buy 9:15 open (as research 44)': (day) => ({ i: -1 + 1 - 1 + 0, px: day[0][1], first: true }),
  'buy 9:20 if above open': (day) => { const i = at(day, 919); if (i < 0) return null; return day[i][4] > day[0][1] ? { i, px: day[i][4] } : null; },
  'buy 9:30 if above open': (day) => { const i = at(day, 929); if (i < 0) return null; return day[i][4] > day[0][1] ? { i, px: day[i][4] } : null; },
  'buy 9:30 if above open AND never 1% below': (day) => { const i = at(day, 929); if (i < 0) return null; const lo = Math.min(...day.slice(0, i + 1).map((b) => b[3])); return day[i][4] > day[0][1] && lo > day[0][1] * 0.99 ? { i, px: day[i][4] } : null; },
  'buy 9:30 if 1%+ above open': (day) => { const i = at(day, 929); if (i < 0) return null; return day[i][4] >= day[0][1] * 1.01 ? { i, px: day[i][4] } : null; },
  'buy 9:45 if above open & above 9:30': (day) => { const i = at(day, 944), j = at(day, 929); if (i < 0 || j < 0) return null; return day[i][4] > day[0][1] && day[i][4] > day[j][4] ? { i, px: day[i][4] } : null; },
  'buy 9:30 if BELOW open (dip buy)': (day) => { const i = at(day, 929); if (i < 0) return null; return day[i][4] < day[0][1] * 0.99 ? { i, px: day[i][4] } : null; },
};
ENTRIES['buy 9:15 open (as research 44)'] = (day) => ({ i: -1, px: day[0][1] });
const PER = [['2022-24', (d) => d < '2025-01-01'], ['2025', (d) => d.startsWith('2025')], ['2026 Jan-May', (d) => d >= '2026-01-01' && d < '2026-06-01'], ['last 6m Jun-Nov', (d) => d >= '2026-06-01']];
const out = []; const P = (s) => { console.log(s); out.push(s); };
let missing = 0;
for (const p of picks) { const m = bars(p.s); if (!m?.get(+p.d.replaceAll('-', ''))) missing++; }
P(`Ranker top-3 picks ${picks.length} (2022+), with 1-min bars: ${picks.length - missing}. Costs 0.4%. Per trade avg / won / trades-per-day-with-pick.\n`);
for (const stop of [0, 0.02, 0.03]) {
  P(`--- stop ${stop ? stop * 100 + '%' : 'none'} (exit 15:20) ---`);
  for (const [name, ent] of Object.entries(ENTRIES)) {
    const cells = PER.map(([pn, pf]) => {
      const r = [], dset = new Set(); let cand = 0;
      for (const p of picks) {
        if (!pf(p.d)) continue; const day = bars(p.s)?.get(+p.d.replaceAll('-', '')); if (!day?.length || day[0][0] > 916) continue;
        cand++; const v = run(day, ent, stop); if (v == null) continue; r.push(v); dset.add(p.d);
      }
      const avg = r.reduce((a, b) => a + b, 0) / (r.length || 1);
      return `${pn} ${(avg * 100).toFixed(2).padStart(6)}% won ${(r.filter((x) => x > 0).length / (r.length || 1) * 100).toFixed(0).padStart(2)}% (${r.length}/${cand})`;
    });
    P(`  ${name.padEnd(42)} ${cells.join(' | ')}`);
  }
}
fs.writeFileSync(new URL('ranker-1min-report.txt', DIR), out.join('\n'));
