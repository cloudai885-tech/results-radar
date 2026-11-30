// Step 49: four "institution footprint" ideas on Upstox 1-minute data for ALL liquid stocks (data/research/min1r, May-Nov 2026).
// Bars are folded into 5-minute bars (75 a day, 9:15..15:30) and cached in min5r-cache.bin (rebuild: REBUILD=1).
// LEARN = May-Aug 2026, CHECK = Sep-Nov 2026. Costs 0.4% round trip. Companies only (no ETFs), EQ series (no T2T), Rs 5 cr+/day.
//  1 SAME SLOT: funds' VWAP algos buy at the same time every day -> a stock's return in a half hour predicts the same half hour next days.
//  2 LEADER -> FOLLOWER: industry leader jumps 1.5%+ in 15 min, followers have not moved yet -> buy followers.
//  3 LAST-HOUR BUYING: up 1%+ in the last hour on 1.5x+ last-hour volume, 2-3 days in a row -> buy next morning.
//  4 IPO FADE SHORT (research 47, C and E) with real minute stops and upper-circuit room.
//   node --max-old-space-size=6000 research/49-minute-ideas.mjs
import fs from 'node:fs';
import zlib from 'node:zlib';
import { etfList, fetchCached, mapPool, priceBands } from '../src/sources.mjs';

const DIR = new URL('../data/research/', import.meta.url);
const COST = 0.004, NB = 75, F = 5; // fields o h l c v
const out = []; const P = (s = '') => { console.log(s); out.push(s); };
const pct = (v) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${(v * 100).toFixed(2)}%` : '   -  ');
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);

// ---------- load (or build) the 5-minute cube ----------
const CBIN = new URL('min5r-cache.bin', DIR), CIDX = new URL('min5r-cache.json', DIR);
let syms, days, data;
if (!fs.existsSync(CIDX) || process.env.REBUILD) {
  const files = fs.readdirSync(new URL('min1r/', DIR)).filter((f) => f.endsWith('.bin.gz'));
  const unz = (f) => { const b = zlib.gunzipSync(fs.readFileSync(new URL('min1r/' + f, DIR))); return new Int32Array(b.buffer, b.byteOffset, b.length / 4); };
  { const s = new Set(); for (const f of files.slice(0, 40)) { const a = unz(f); for (let i = 0; i < a.length; i += 7) s.add(a[i]); } days = [...s].sort((x, y) => x - y); } // union of 40 stocks' days
  syms = files.map((f) => f.replace('.bin.gz', ''));
  const dIdx = new Map(days.map((d, i) => [d, i]));
  data = new Float32Array(syms.length * days.length * NB * F).fill(NaN);
  syms.forEach((s, si) => {
    const a = unz(s + '.bin.gz');
    for (let i = 0; i < a.length; i += 7) {
      const di = dIdx.get(a[i]); if (di == null) continue;
      const hh = a[i + 1], m = Math.floor(hh / 100) * 60 + (hh % 100) - 555; if (m < 0 || m >= 375) continue;
      const b = ((si * days.length + di) * NB + Math.floor(m / 5)) * F;
      const o = a[i + 2] / 100, h = a[i + 3] / 100, l = a[i + 4] / 100, c = a[i + 5] / 100, v = a[i + 6];
      if (Number.isNaN(data[b])) { data[b] = o; data[b + 1] = h; data[b + 2] = l; data[b + 4] = 0; }
      else { if (h > data[b + 1]) data[b + 1] = h; if (l < data[b + 2]) data[b + 2] = l; }
      data[b + 3] = c; data[b + 4] += v;
    }
    if (si % 200 === 0) console.log(`  cache ${si}/${syms.length}`);
  });
  fs.writeFileSync(CBIN, Buffer.from(data.buffer));
  fs.writeFileSync(CIDX, JSON.stringify({ syms, days }));
} else {
  ({ syms, days } = JSON.parse(fs.readFileSync(CIDX, 'utf8')));
  const b = fs.readFileSync(CBIN); data = new Float32Array(b.buffer, b.byteOffset, b.length / 4);
}
const ND = days.length, NS = syms.length;
const iso = (d) => `${String(d).slice(0, 4)}-${String(d).slice(4, 6)}-${String(d).slice(6, 8)}`;
const at = (si, di, s, f) => data[((si * ND + di) * NB + s) * F + f];
const O = (si, di, s) => at(si, di, s, 0), H = (si, di, s) => at(si, di, s, 1), L = (si, di, s) => at(si, di, s, 2), C = (si, di, s) => at(si, di, s, 3), V = (si, di, s) => at(si, di, s, 4);
const period = (di) => (days[di] < 20260901 ? 'learn' : 'check');
P(`Data: ${NS} stocks, ${ND} days ${iso(days[0])}..${iso(days[ND - 1])}. LEARN May-Aug, CHECK Sep-Nov. Costs ${COST * 100}%.`);

// last valid close of a day (<= slot)
const closeAt = (si, di, s) => { for (let k = s; k >= 0; k--) { const c = C(si, di, k); if (c === c) return c; } return NaN; };
const firstOpen = (si, di) => { const o = O(si, di, 0); return o === o ? o : NaN; };

// ---------- universe: Rs 5 cr+/day (20-day avg before today), EQ series, no ETFs ----------
const ETFS = await etfList(), BANDS = await priceBands();
const series = new Map();
await mapPool([...Array(ND).keys()].slice(1), 6, async (di) => {
  const [Y, M, D] = iso(days[di - 1]).split('-');
  const csv = await fetchCached(`https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_${D}${M}${Y}.csv`, { ttlHours: 1e7, attempts: 2 }).catch(() => null);
  if (!csv?.startsWith('SYMBOL')) return;
  const m = new Map(); for (const line of csv.split('\n').slice(1)) { const p = line.split(','); if (p[0]) m.set(p[0].trim(), p[1]?.trim()); }
  series.set(di, m);
});
const crDay = new Float32Array(NS * ND);
for (let si = 0; si < NS; si++) for (let di = 0; di < ND; di++) { let t = 0; for (let s = 0; s < NB; s++) { const v = V(si, di, s), c = C(si, di, s); if (v === v && c === c) t += v * c; } crDay[si * ND + di] = t / 1e7; }
const avgCr = (si, di) => { let t = 0, n = 0; for (let k = Math.max(0, di - 20); k < di; k++) { const x = crDay[si * ND + k]; if (x > 0) { t += x; n++; } } return n >= 10 ? t / n : 0; };
const AVG = new Float32Array(NS * ND); for (let si = 0; si < NS; si++) for (let di = 0; di < ND; di++) AVG[si * ND + di] = avgCr(si, di);
const ok = (si, di, minCr = 5) => !ETFS.has(syms[si]) && AVG[si * ND + di] >= minCr && (series.get(di)?.get(syms[si]) ?? 'EQ') === 'EQ' && firstOpen(si, di) >= 1;
P(`Series known on ${series.size}/${ND - 1} days.\n`);

// ---------- reporting ----------
function report(name, trades) { // trades: [{di, v}] v = net return
  const cell = (p) => {
    const t = trades.filter((x) => period(x.di) === p); if (!t.length) return 'none'.padEnd(40);
    const byDay = new Map(); for (const x of t) { if (!byDay.has(x.di)) byDay.set(x.di, []); byDay.get(x.di).push(x.v); }
    const dv = [...byDay.values()].map(mean);
    return `${pct(mean(t.map((x) => x.v)))} won ${String(Math.round(t.filter((x) => x.v > 0).length / t.length * 100)).padStart(2)}% n=${String(t.length).padStart(5)} | day ${pct(mean(dv))} green ${Math.round(dv.filter((x) => x > 0).length / dv.length * 100)}% (${dv.length}d)`;
  };
  P(`  ${name.padEnd(50)} LEARN ${cell('learn')}   CHECK ${cell('check')}`);
}

// ================= 1 SAME HALF-HOUR SLOT =================
P('1) SAME HALF-HOUR SLOT persistence: buy the top 3 by average return in this half hour over the last 10 days, sell at the half-hour end.');
{
  const NH = 12; // 9:15-9:45 ... 14:45-15:15
  const hr = new Float32Array(NS * ND * NH).fill(NaN);
  for (let si = 0; si < NS; si++) for (let di = 0; di < ND; di++) for (let h = 0; h < NH; h++) { const o = O(si, di, h * 6), c = closeAt(si, di, h * 6 + 5); if (o > 0 && c > 0) hr[(si * ND + di) * NH + h] = c / o - 1; }
  const res = { top: [], bottom: [], all: [] }; const bySlot = Array.from({ length: NH }, () => []);
  for (let di = 11; di < ND; di++) for (let h = 0; h < NH; h++) {
    const c = [];
    for (let si = 0; si < NS; si++) {
      if (!ok(si, di)) continue; const r = hr[(si * ND + di) * NH + h]; if (r !== r) continue;
      let t = 0, n = 0; for (let k = di - 10; k < di; k++) { const x = hr[(si * ND + k) * NH + h]; if (x === x) { t += x; n++; } }
      if (n >= 7) c.push({ sig: t / n, r });
    }
    if (c.length < 50) continue;
    c.sort((a, b) => b.sig - a.sig);
    for (const x of c.slice(0, 3)) { res.top.push({ di, v: x.r - COST }); bySlot[h].push({ di, v: x.r - COST }); }
    for (const x of c.slice(-3)) res.bottom.push({ di, v: x.r - COST });
    res.all.push({ di, v: mean(c.map((x) => x.r)) - COST });
  }
  report('top 3 by same-slot history', res.top);
  report('bottom 3 by same-slot history', res.bottom);
  report('baseline: average stock (per slot)', res.all);
  for (let h = 0; h < NH; h++) { const m = 555 + h * 30; report(`  slot ${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')} top 3`, bySlot[h]); }
}

// ================= 2 LEADER -> FOLLOWER =================
P('\n2) LEADER -> FOLLOWER: industry leader (biggest turnover) up 1.5%+ in 15 min and green on the day; buy up to 3 followers that moved -1%..+0.3% in that window, at the next bar open.');
{
  const funda = JSON.parse(fs.readFileSync(new URL('fundamentals.json', DIR), 'utf8'));
  const ind = syms.map((s) => funda[s]?.industry ?? null);
  const R = { 30: [], 60: [], close: [] }, CTRL = { 30: [], 60: [], close: [] };
  for (let di = 11; di < ND; di++) {
    const groups = new Map();
    for (let si = 0; si < NS; si++) { if (!ind[si] || !ok(si, di)) continue; if (!groups.has(ind[si])) groups.set(ind[si], []); groups.get(ind[si]).push(si); }
    for (const [, g] of groups) {
      if (g.length < 4) continue;
      g.sort((a, b) => AVG[b * ND + di] - AVG[a * ND + di]);
      const lead = g[0];
      for (let b = 2; b <= 57; b++) {
        const lo = O(lead, di, b - 2), lc = C(lead, di, b); if (!(lo > 0 && lc > 0)) continue;
        if (lc / lo - 1 < 0.015 || lc / firstOpen(lead, di) - 1 <= 0) continue;
        const fol = g.slice(1).filter((si) => { const o = O(si, di, b - 2), c = C(si, di, b); if (!(o > 0 && c > 0)) return false; const r = c / o - 1; return r <= 0.003 && r >= -0.01; }).slice(0, 3);
        for (const si of fol) {
          const e = O(si, di, b + 1); if (!(e > 0)) continue;
          for (const [k, x] of [[30, closeAt(si, di, Math.min(b + 6, 72))], [60, closeAt(si, di, Math.min(b + 12, 72))], ['close', closeAt(si, di, 72)]]) if (x > 0) R[k].push({ di, v: x / e - 1 - COST });
        }
        // control: same followers, same day, same horizon, but 1 hour later with no trigger (or earlier if late)
        const cb = b + 12 <= 60 ? b + 12 : b - 12;
        if (cb >= 2) for (const si of fol) { const e = O(si, di, cb + 1); if (!(e > 0)) continue; for (const [k, x] of [[30, closeAt(si, di, Math.min(cb + 6, 72))], [60, closeAt(si, di, Math.min(cb + 12, 72))], ['close', closeAt(si, di, 72)]]) if (x > 0) CTRL[k].push({ di, v: x / e - 1 - COST }); }
        break; // first trigger per industry per day
      }
    }
  }
  for (const k of [30, 60, 'close']) { report(`followers, sell after ${k === 'close' ? '15:20' : k + ' min'}`, R[k]); report(`  control (same stocks, no trigger) ${k}`, CTRL[k]); }
}

// ================= 3 LAST-HOUR BUYING =================
P('\n3) LAST-HOUR BUYING: last hour (14:30-15:30) up 1%+ on 1.5x+ its usual last-hour volume, N days in a row -> buy next 9:15 open (top 3 by volume ratio).');
{
  const lh = new Float32Array(NS * ND).fill(NaN), lv = new Float32Array(NS * ND).fill(NaN);
  for (let si = 0; si < NS; si++) for (let di = 0; di < ND; di++) {
    const o = O(si, di, 63), c = closeAt(si, di, 74); if (o > 0 && c > 0) lh[si * ND + di] = c / o - 1;
    let v = 0; for (let s = 63; s < NB; s++) { const x = V(si, di, s); if (x === x) v += x; } lv[si * ND + di] = v;
  }
  const ratio = (si, di) => { let t = 0, n = 0; for (let k = Math.max(0, di - 20); k < di; k++) { const x = lv[si * ND + k]; if (x > 0) { t += x; n++; } } return n >= 10 ? lv[si * ND + di] / (t / n) : NaN; };
  for (const [N, minR, rq] of [[1, 0.01, 3], [2, 0.01, 1.5], [3, 0.01, 1.5], [3, 0.005, 1.2]]) {
    const t1 = [], t3 = [];
    for (let di = 12; di < ND - 1; di++) {
      const c = [];
      for (let si = 0; si < NS; si++) {
        if (!ok(si, di + 1)) continue; let good = true, rs = 0;
        for (let k = 0; k < N; k++) { const r = lh[si * ND + di - k], q = ratio(si, di - k); if (!(r >= minR && q >= rq)) { good = false; break; } rs += q; }
        if (good) c.push({ si, rs });
      }
      c.sort((a, b) => b.rs - a.rs);
      for (const { si } of c.slice(0, 3)) {
        const e = firstOpen(si, di + 1), x = closeAt(si, di + 1, 72); if (e > 0 && x > 0) t1.push({ di: di + 1, v: x / e - 1 - COST });
        if (di + 3 < ND) { const x3 = closeAt(si, di + 3, 74); if (e > 0 && x3 > 0) t3.push({ di: di + 1, v: x3 / e - 1 - COST }); }
      }
    }
    report(`${N} day(s), last hour +${minR * 100}%, vol ${rq}x -> sell 15:20`, t1);
    report(`  same, hold 3 days`, t3);
  }
}

// ================= 4 IPO FADE SHORT with minute stops =================
P('\n4) IPO FADE SHORT (research 47) on minute bars: short at the 9:15 open, stop checked on 5-min highs, else cover 15:20. Upper-circuit room 3%+. Top 3/day by anchor profit.');
{
  const mk = JSON.parse(fs.readFileSync(new URL('market-2021.json', DIR), 'utf8'));
  const dayIdx = (s) => { let lo = 0, hi = mk.days.length; while (lo < hi) { const m = (lo + hi) >> 1; if (mk.days[m] < s) lo = m + 1; else hi = m; } return lo; };
  const addDays = (s, n) => new Date(Date.parse(s + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
  const mkI = new Map(mk.days.map((d, i) => [d, i]));
  const siOf = new Map(syms.map((s, i) => [s, i]));
  const cand = new Map(); // di -> [{si, prof, gap, win, prev}]
  for (const [s, rows] of Object.entries(mk.stocks)) {
    const si = siOf.get(s); if (si == null || ETFS.has(s) || rows.length < 20) continue;
    const first = mk.days[rows[0][0]]; if (first < '2021-03-01' || rows[0][0] !== dayIdx(first)) continue;
    const issue = rows[0][1]; if (!issue) continue;
    const byI = new Map(rows.map((r, k) => [r[0], k])); const win = new Set();
    for (const n of [30, 90]) { const k0 = byI.get(dayIdx(addDays(first, n))); if (k0 != null) for (let k = k0 - 5; k < k0; k++) win.add(k); }
    for (let di = 0; di < ND; di++) {
      const i = mkI.get(iso(days[di])); if (i == null) continue; const k = byI.get(i); if (k == null || k < 15 || k >= 200) continue;
      if (!ok(si, di, 1)) continue;
      const prev = rows[k][1], o = firstOpen(si, di); if (!(prev > 0 && o > 0)) continue;
      const band = BANDS.get(s); if (band && prev * (1 + band) / o - 1 < 0.03) continue; // upper-circuit room
      if (!cand.has(di)) cand.set(di, []);
      cand.get(di).push({ si, prof: prev / issue - 1, gap: o / prev - 1, win: win.has(k), band });
    }
  }
  const RULES = { 'E any IPO 15-200 sessions, opens 2%+ up': (x) => x.gap >= 0.02, 'C unlock window, profit 50%+, opens flat/up': (x) => x.win && x.prof >= 0.5 && x.gap >= 0 };
  for (const [rn, f] of Object.entries(RULES)) for (const stop of [0, 0.02, 0.03, 0.05]) {
    const tr = [];
    for (const [di, xs] of cand) for (const x of xs.filter(f).sort((a, b) => b.prof - a.prof).slice(0, 3)) {
      const e = firstOpen(x.si, di); let exit = NaN;
      for (let s = 0; s <= 72; s++) {
        const h = H(x.si, di, s); if (!(h > 0)) continue;
        if (stop && h >= e * (1 + stop)) { const o = O(x.si, di, s); exit = Math.max(o > 0 ? o : 0, e * (1 + stop)); break; }
      }
      if (!(exit > 0)) exit = closeAt(x.si, di, 72);
      if (exit > 0) tr.push({ di, v: -(exit / e - 1) - COST, s: syms[x.si], d: iso(days[di]), prof: x.prof, gap: x.gap });
    }
    report(`${rn}, stop ${stop ? stop * 100 + '%' : 'none'}`, tr);
    if (!stop) fs.writeFileSync(new URL(`ipo-fade-${rn[0]}-trades.json`, DIR), JSON.stringify(tr));
  }
}

// ================= 5 OPENING GAPS with the EXACT stop order (daily bars could only assume "stop first") =================
P('\n5) OPENING GAPS, exact minute order: enter at the 9:15 open, stop checked on 5-min bars, else exit 15:20. Top 3/day by turnover, 3%+ circuit room.');
{
  const gapT = (side, lo, hi) => (di) => {
    const c = [];
    for (let si = 0; si < NS; si++) {
      if (!ok(si, di)) continue; const prev = closeAt(si, di - 1, 74), o = firstOpen(si, di); if (!(prev > 0 && o > 0)) continue;
      const g = o / prev - 1; if (g < lo || g >= hi) continue;
      const band = BANDS.get(syms[si]); if (band) { if (side === 'long' && g < 0 && o / (prev * (1 - band)) - 1 < 0.03) continue; if (prev * (1 + band) / o - 1 < 0.03) continue; }
      c.push(si);
    }
    return c.sort((a, b) => AVG[b * ND + di] - AVG[a * ND + di]).slice(0, 3);
  };
  const tradeOf = (si, di, side, stop) => {
    const e = firstOpen(si, di); let exit = NaN;
    for (let s = 0; s <= 72 && stop; s++) {
      const h = H(si, di, s), l = L(si, di, s), o = O(si, di, s); if (!(h > 0)) continue;
      if (side === 'long' && l <= e * (1 - stop)) { exit = Math.min(o > 0 ? o : Infinity, e * (1 - stop)); break; }
      if (side === 'short' && h >= e * (1 + stop)) { exit = Math.max(o > 0 ? o : 0, e * (1 + stop)); break; }
    }
    if (!(exit > 0)) exit = closeAt(si, di, 72);
    return side === 'long' ? exit / e - 1 - COST : -(exit / e - 1) - COST;
  };
  for (const [name, side, lo, hi] of [['LONG opens +5%+', 'long', 0.05, 1], ['SHORT opens +5%+', 'short', 0.05, 1], ['LONG opens +2..+5%', 'long', 0.02, 0.05], ['SHORT opens +2..+5%', 'short', 0.02, 0.05], ['LONG opens -2..-5% (bounce)', 'long', -0.05, -0.02]]) {
    const pick = gapT(side, lo, hi);
    const picks = []; for (let di = 12; di < ND; di++) picks.push([di, pick(di)]);
    for (const stop of [0, 0.03, 0.05]) {
      const tr = []; for (const [di, ps] of picks) for (const si of ps) { const v = tradeOf(si, di, side, stop); if (Number.isFinite(v)) tr.push({ di, v }); }
      report(`${name}, stop ${stop ? stop * 100 + '%' : 'none'}`, tr);
    }
  }
}
fs.writeFileSync(new URL('minute-ideas-report.txt', DIR), out.join('\n'));
