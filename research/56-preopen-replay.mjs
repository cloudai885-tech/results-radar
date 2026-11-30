// Step 56: the live smart short replayed EXACTLY as it runs: decide on the ~9:04 pre-open prices (saved pre-open books,
// preopen-data branch), sell limit from the model, filled only if the real open >= limit, stop min(+10%, 1% below the
// upper circuit), buy back 15:20. Model trained only up to Oct 30 (short-model-2026-11.json). Also: how big is the auction?
//   node --max-old-space-size=6000 research/56-preopen-replay.mjs <folder with preopen/YYYY-MM-DD.json files>
import fs from 'node:fs';
import zlib from 'node:zlib';
import { etfList, priceBands, announcements } from '../src/sources.mjs';
import { loadHistory, rankShorts } from '../src/short-ranker-live.mjs';
import { categorise } from './categories.mjs';

const DIR = new URL('../data/research/', import.meta.url);
const folder = process.argv[2];
const model = JSON.parse(fs.readFileSync(new URL('short-model-2026-11.json', DIR), 'utf8'));
const [etfs, bands] = await Promise.all([etfList(), priceBands()]);
const pc = (v) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(2)}%`;
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
function bars(s, d) {
  const f = new URL(`min1r/${s}.bin.gz`, DIR); if (!fs.existsSync(f)) return null;
  const b = zlib.gunzipSync(fs.readFileSync(f)); const a = new Int32Array(b.buffer, b.byteOffset, b.length / 4); const key = +d.replaceAll('-', '');
  const out = []; for (let j = 0; j < a.length; j += 7) if (a[j] === key) out.push({ t: a[j + 1], o: a[j + 2] / 100, h: a[j + 3] / 100, c: a[j + 5] / 100, v: a[j + 6] });
  return out.sort((x, y) => x.t - y.t);
}
const all = { early: [], final: [] }; const sizes = [];
for (const f of fs.readdirSync(folder).filter((x) => x.endsWith('.json')).sort()) {
  const D = f.slice(0, 10); const snap = JSON.parse(fs.readFileSync(`${folder}/${f}`, 'utf8'));
  const hist = await loadHistory(D);
  if (hist.days.at(-1) >= D) continue;
  const filings = await announcements(hist.days.at(-1), D, 24).catch(() => []);
  for (const when of ['early', 'final']) {
    const pre = new Map(Object.entries(snap[when].book).filter(([, x]) => x.iep > 0 && x.prevClose > 0).map(([s, x]) => [s, { iep: x.iep, prevClose: x.prevClose, q: x.finalQuantity }]));
    const r = rankShorts({ hist, model, today: D, pre, bands, etfs, filings, categorise });
    const line = [];
    for (const c of r.ranked.slice(0, 3)) {
      const b = bars(c.symbol, D); if (!b?.length || b[0].t !== 915) { line.push(`${c.symbol} no data`); continue; }
      const open = b[0].o, filled = open >= c.limit;
      if (!filled) { all[when].push({ D, s: c.symbol, filled: false }); line.push(`${c.symbol} NOT filled (open ${open} < limit ${c.limit})`); continue; }
      const uc = c.band != null ? c.prevClose * (1 + c.band) : Infinity, stop = Math.min(open * 1.1, uc * 0.99);
      let ret = null; for (const x of b) { if (x.t > 1520) break; if (x.h >= stop) { ret = -(stop / open - 1) - 0.006; break; } }
      if (ret == null) ret = -(b.filter((x) => x.t <= 1520).at(-1).c / open - 1) - 0.004;
      all[when].push({ D, s: c.symbol, filled: true, ret });
      const fin = snap.final.book[c.symbol];
      if (when === 'early') sizes.push({ s: c.symbol, D, early: (pre.get(c.symbol).q ?? 0) * c.iep, final: (fin?.finalQuantity ?? 0) * (fin?.iep ?? 0), min915: b[0].v * b[0].o });
      line.push(`${c.symbol} ${pc(ret)}`);
    }
    console.log(`${D} ${when.padEnd(5)} (${snap[when].at.slice(11, 19)} UTC): ${line.join(' | ')}`);
  }
}
for (const when of ['early', 'final']) {
  const t = all[when], f = t.filter((x) => x.filled);
  console.log(`\nDecided on the ${when} pre-open prices: ${t.length} picks, ${f.length} filled (${Math.round(f.length / t.length * 100)}%), filled ones ${pc(mean(f.map((x) => x.ret)))} a trade, ${f.filter((x) => x.ret > 0).length} won.`);
}
console.log('\nAuction size for the early picks (Rs lakh): matched value in the pre-open book at ~9:04 | at the end | traded in the 9:15 minute');
for (const x of sizes) console.log(`  ${x.D} ${x.s.padEnd(12)} ${(x.early / 1e5).toFixed(1).padStart(6)} | ${(x.final / 1e5).toFixed(1).padStart(6)} | ${(x.min915 / 1e5).toFixed(1).padStart(6)}`);
