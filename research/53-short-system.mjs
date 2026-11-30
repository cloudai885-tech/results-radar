// Daily system built from the 1-minute replay of the ranker's short picks (research 52, TOPN=5).
// Every rule here is knowable before 9:08 (score rank, gap, previous 10 days' opening-minute turnover).
import fs from 'node:fs';
const DIR = new URL('../data/research/', import.meta.url);
const RK = JSON.parse(fs.readFileSync(new URL('verify-short-1min.json', DIR))).map((t) => ({ ...t, src: 'R' }));
const IE = JSON.parse(fs.readFileSync(new URL('verify-ipo-fade-E-trades-1min.json', DIR))).map((t) => ({ ...t, src: 'E' }));
{ const k = new Map(); for (const t of IE) { const n = k.get(t.d) ?? 0; t.rank = n; k.set(t.d, n + 1); } } // keep the anchor-profit order
let T = RK;
const allDays = [...new Set(JSON.parse(fs.readFileSync(new URL('ranker-monthly-picks.json', DIR))).map((p) => p.d))].filter((d) => d >= '2026-05-01').sort();
const avg = (v) => (v.length ? v.reduce((x, y) => x + y, 0) / v.length : NaN);
const pc = (x, n = 2) => (x >= 0 ? '+' : '') + (x * 100).toFixed(n) + '%';
const out = [];
const P = (s) => { out.push(s); console.log(s); };
function run(name, filt, field, maxN = 3) {
  P(`\n${name}  [exit field: ${field}]`);
  for (const [per, lo, hi] of [['ALL    ', '2026-05', '2026-12'], ['May-Aug', '2026-05', '2026-09'], ['Sep-Nov', '2026-09', '2026-12']]) {
    const days = allDays.filter((d) => d >= lo && d < hi); const dv = []; const tr = []; let streak = 0, worst = 0, eq = 1, pk = 1, dd = 0;
    for (const d of days) {
      const ps = T.filter((t) => t.d === d && filt(t)).sort((a, b) => a.rank - b.rank).slice(0, maxN);
      if (!ps.length) continue;
      const r = ps.map((t) => t[field]).filter(Number.isFinite); if (!r.length) continue;
      const v = avg(r); dv.push(v); tr.push(...r);
      streak = v < 0 ? streak + 1 : 0; worst = Math.max(worst, streak);
      eq *= 1 + v; pk = Math.max(pk, eq); dd = Math.min(dd, eq / pk - 1);
    }
    P(`  ${per} trade days ${String(dv.length).padStart(3)}/${days.length} | per trade ${pc(avg(tr))} won ${(tr.filter((x) => x > 0).length / tr.length * 100).toFixed(0)}% (${tr.length}) | per day ${pc(avg(dv))} green ${(dv.filter((x) => x > 0).length / dv.length * 100).toFixed(0)}% | worst drop ${pc(dd, 0)} | worst losing streak ${worst} days`);
  }
  // per month line
  const byM = {}; for (const d of allDays) { const ps = T.filter((t) => t.d === d && filt(t)).sort((a, b) => a.rank - b.rank).slice(0, maxN); const r = ps.map((t) => t[field]).filter(Number.isFinite); if (r.length) (byM[d.slice(0, 7)] ??= []).push(avg(r)); }
  P('  months: ' + Object.entries(byM).map(([m, v]) => `${m.slice(5)} ${pc(avg(v))}`).join('  '));
}
const cov = T.length; P(`Short picks replayed on 1-minute bars: ${cov} (top 5 per day). Costs 0.4% round trip; stops add 0.2% slippage.`);
const top3 = (t) => t.rank < 3;
run('A. Ranker short top 3, sell at 9:15 auction price, hold to 15:20', top3, 'e915');
run('A2. same, 5% stop', top3, 'e915_s5');
run('A3. same, sold 1 minute late (9:16)', top3, 'e916');
for (const X of [5, 10, 20]) {
  run(`B${X}. top 3 of the top 5 whose opening minute averaged < Rs ${X} lakh over the last 10 days`, (t) => t.prev915 < X, 'e915');
  run(`B${X}s. same, 5% stop`, (t) => t.prev915 < X, 'e915_s5');
}
run('C. bigger openings only (prev 10-day avg >= Rs 20 lakh), top 3', (t) => t.prev915 >= 20, 'e915');
// ---- combined: IPO fade E + ranker shorts, one stock once, max 3 a day ----
const merge = (first, second) => { const m = []; for (const d of allDays) { const a = first.filter((t) => t.d === d).sort((x, y) => x.rank - y.rank); const b = second.filter((t) => t.d === d).sort((x, y) => x.rank - y.rank); const seen = new Set(); let k = 0; for (const t of [...a, ...b]) { if (seen.has(t.s) || k >= 3) continue; seen.add(t.s); m.push({ ...t, rank: k++ }); } } return m; };
T = IE; run('E. IPO fade E alone (top 3 by anchor profit)', () => true, 'e915'); run('E5. IPO fade E alone, 5% stop', () => true, 'e915_s5');
T = merge(IE, RK.filter((t) => t.rank < 3)); run('X1. COMBINED: IPO fade E first, fill up to 3 with ranker shorts', () => true, 'e915'); run('X1s. same, 5% stop', () => true, 'e915_s5'); run('X1L. same, sold 1 minute late', () => true, 'e916');
T = merge(RK.filter((t) => t.rank < 3), IE); run('X2. COMBINED: ranker shorts first, fill up to 3 with IPO fade E', () => true, 'e915'); run('X2s. same, 5% stop', () => true, 'e915_s5');
fs.writeFileSync(new URL('short-system-trades.json', DIR), JSON.stringify(merge(IE, RK.filter((t) => t.rank < 3))));
fs.writeFileSync(new URL('short-system-report.txt', DIR), out.join('\n'));
