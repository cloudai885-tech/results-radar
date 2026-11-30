// Replays the monthly ranker's picks (research 51) on real Upstox 1-minute bars (min1r, May 2026+).
// Entry variants: 9:15 first-bar open, 9:16 open, 9:20 open. Exit 15:20 close. Stops 3/5/7% (checked bar by bar, stop-first inside a bar).
import fs from 'node:fs'; import zlib from 'node:zlib';
const DIR = new URL('../data/research/', import.meta.url);
const picks = JSON.parse(fs.readFileSync(new URL('ranker-monthly-picks.json', DIR)));
const COST = 0.004;
const side = process.env.SIDE || 'short';
const FILE = process.env.FILE; // optional: replay another short trade list [{s,d,v,prof,gap}] instead of the ranker's picks
const P = FILE ? JSON.parse(fs.readFileSync(new URL(FILE, DIR))).map((t) => ({ s: t.s, d: t.d, ret: t.v, gap: t.gap, score: t.prof, rank: 0, side })) : picks.filter((p) => p.side === side && p.rank < (+process.env.TOPN || 3) && p.d >= '2026-05-01');
const bySym = new Map(); for (const p of P) (bySym.get(p.s) ?? bySym.set(p.s, []).get(p.s)).push(p);
const res = []; let missing = 0;
for (const [s, ps] of bySym) {
  const f = new URL(`min1r/${s}.bin.gz`, DIR);
  if (!fs.existsSync(f)) { missing += ps.length; continue; }
  const b = zlib.gunzipSync(fs.readFileSync(f)); const a = new Int32Array(b.buffer, b.byteOffset, b.length / 4);
  const days = new Map(); for (let j = 0; j < a.length; j += 7) { const d = a[j]; (days.get(d) ?? days.set(d, []).get(d)).push(j); }
  for (const p of ps) {
    const key = +p.d.replaceAll('-', ''); const rows = days.get(key); if (!rows) { missing++; continue; }
    const bars = rows.map((j) => ({ t: a[j + 1], o: a[j + 2] / 100, h: a[j + 3] / 100, l: a[j + 4] / 100, c: a[j + 5] / 100, v: a[j + 6] })).sort((x, y) => x.t - y.t);
    const out = { d: p.d, s, daily: p.ret, gap: p.gap, rank: p.rank, score: p.score };
    { // opening-minute turnover today, and its average over the previous 10 trading days (known before 9:15)
      const dk = [...days.keys()].sort((x, y) => x - y); const pos = dk.indexOf(key);
      const t915 = (d) => { const j = days.get(d).find((j) => a[j + 1] === 915); return j == null ? 0 : (a[j + 6] * a[j + 2]) / 100 / 1e5; };
      out.lakh915 = t915(key); const prev = dk.slice(Math.max(0, pos - 10), pos).map(t915); out.prev915 = prev.length >= 5 ? prev.reduce((x, y) => x + y, 0) / prev.length : NaN;
    }
    for (const [nm, t0] of [['e915', 915], ['e916', 916], ['e920', 920]]) {
      const k = bars.findIndex((x) => x.t >= t0); if (k < 0) continue; const e = bars[k].o;
      const ex = bars.filter((x) => x.t <= 1520).at(-1).c;
      const sgn = side === 'short' ? -1 : 1;
      out[nm] = sgn * (ex / e - 1) - COST;
      for (const st of [0.03, 0.05, 0.07, 0.1, 0.15]) {
        let r = sgn * (ex / e - 1) - COST;
        for (let q = k; q < bars.length && bars[q].t <= 1520; q++) {
          const adverse = side === 'short' ? bars[q].h / e - 1 : 1 - bars[q].l / e;
          if (adverse >= st) { r = -st - COST - 0.002; break; } // extra 0.2% slippage on stops
        }
        out[`${nm}_s${Math.round(st * 100)}`] = r;
      }
      if (nm === 'e915') { out.firstGap = bars[0].o; out.mfeAdv = side === 'short' ? Math.max(...bars.filter((x) => x.t <= 1520).map((x) => x.h)) / e - 1 : 0; }
    }
    res.push(out);
  }
}
const avg = (v) => v.reduce((x, y) => x + y, 0) / v.length;
const pc = (x) => (x * 100).toFixed(2) + '%';
const lines = [`${side.toUpperCase()} top-3 ranker picks May-Nov 2026 replayed on 1-minute bars: ${res.length} trades checked, ${missing} without minute data yet.`];
const keys = Object.keys(res[0] || {}).filter((k) => k.startsWith('e9') || k === 'daily');
for (const per of [['ALL', () => true], ['May-Aug', (r) => r.d < '2026-09-01'], ['Sep-Nov', (r) => r.d >= '2026-09-01']]) {
  const R = res.filter(per[1]); if (!R.length) continue;
  lines.push(`\n${per[0]} (${R.length} trades)`);
  for (const k of keys) { const v = R.map((r) => r[k]).filter(Number.isFinite); lines.push(`  ${k.padEnd(10)} avg ${pc(avg(v)).padStart(7)}  won ${(v.filter((x) => x > 0).length / v.length * 100).toFixed(0)}%`); }
}
const adv = res.map((r) => r.mfeAdv).filter(Number.isFinite);
if (side === 'short') lines.push(`\nWent 3%+ against us at some point: ${(adv.filter((x) => x >= 0.03).length / adv.length * 100).toFixed(0)}%, 5%+: ${(adv.filter((x) => x >= 0.05).length / adv.length * 100).toFixed(0)}%, 10%+: ${(adv.filter((x) => x >= 0.1).length / adv.length * 100).toFixed(0)}%`);
console.log(lines.join('\n'));
const tag = FILE ? FILE.replace('.json', '') : side;
fs.writeFileSync(new URL(`verify-${tag}-1min.txt`, DIR), lines.join('\n'));
fs.writeFileSync(new URL(`verify-${tag}-1min.json`, DIR), JSON.stringify(res));
