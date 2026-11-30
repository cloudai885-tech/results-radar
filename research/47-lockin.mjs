// Step 47: FORCED SELLING at IPO lock-in expiry. Anchor investors: 50% locked 30 days, rest 90 days; pre-IPO holders 6 months;
// promoters (part) 18 months. Listing date = first day the stock appears in the bhavcopy after Mar 2021 (approximation: also
// catches demergers/relistings). Expiry day = first session on/after listing + N calendar days.
// Measures per event (no costs): drift into the expiry (5 sessions before), expiry-day open->close (intraday SHORT if negative),
// prevClose->close, and 5 sessions after. Companies only, Rs 1 cr+/day around the event.
//   node research/47-lockin.mjs
import fs from 'node:fs';
import { etfList } from '../src/sources.mjs';

const ETFS = await etfList();
const isEtf = (s) => (ETFS.has ? ETFS.has(s) : ETFS.includes(s));
const { days, stocks } = JSON.parse(fs.readFileSync(new URL('../data/research/market-2021.json', import.meta.url), 'utf8'));
const dayIdx = (iso) => { let lo = 0, hi = days.length; while (lo < hi) { const m = (lo + hi) >> 1; if (days[m] < iso) lo = m + 1; else hi = m; } return lo; };
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const LOCKS = [[30, 'Anchor 50% (30 days)'], [90, 'Anchor rest (90 days)'], [180, 'Pre-IPO (6 months)'], [545, 'Promoter part (18 months)']];
const out = []; const P = (s) => { console.log(s); out.push(s); };
const mean = (a) => a.reduce((x, y) => x + y, 0) / (a.length || 1);
const pct = (x) => (x * 100).toFixed(2).padStart(6) + '%';

let listings = 0; const ev = Object.fromEntries(LOCKS.map(([n]) => [n, []]));
for (const [s, rows] of Object.entries(stocks)) {
  if (isEtf(s) || rows.length < 40) continue;
  const first = days[rows[0][0]]; if (first < '2021-03-01') continue;
  if (rows[0][0] !== dayIdx(first)) continue;
  listings++;
  const byI = new Map(rows.map((r, k) => [r[0], k]));
  for (const [n] of LOCKS) {
    const ei = dayIdx(addDays(first, n)); const k = byI.get(ei);
    if (k == null || k < 6 || k + 5 >= rows.length) continue;
    const [, prev, o, , , c, cr] = rows[k];
    if (!o || cr < 1) continue;
    ev[n].push({ s, d: days[ei], pre5: rows[k - 1][5] / rows[k - 6][5] - 1, oc: c / o - 1, pc: c / prev - 1, gap: o / prev - 1, post5: rows[k + 5][5] / c - 1,
      win5: rows[k + 5][5] / rows[k - 6][5] - 1 });
  }
}
P(`IPO lock-in expiry study: ${listings} listings since Mar 2021 (daily bhavcopy, no costs). SHORT wins when the number is negative.\n`);
for (const [n, name] of LOCKS) {
  const e = ev[n]; if (!e.length) continue;
  const half = (f) => [e.filter((x) => x.d < '2025-01-01'), e.filter((x) => x.d >= '2025-01-01'), e.filter((x) => x.d >= '2026-05-20')].map((a) => `${pct(mean(a.map(f)))} (n=${a.length})`).join('  ');
  P(`${name}: ${e.length} events          [2021-24 | 2025-26 | last 6m]`);
  P(`  5 sessions BEFORE expiry   ${half((x) => x.pre5)}`);
  P(`  expiry day gap at open     ${half((x) => x.gap)}`);
  P(`  expiry day OPEN->CLOSE     ${half((x) => x.oc)}   <- intraday short at open`);
  P(`  expiry day prevClose->close${half((x) => x.pc)}`);
  P(`  5 sessions AFTER           ${half((x) => x.post5)}`);
  P(`  share of expiry days red (open->close): ${(e.filter((x) => x.oc < 0).length / e.length * 100).toFixed(0)}%\n`);
}
fs.writeFileSync(new URL('../data/research/lockin-report.txt', import.meta.url), out.join('\n'));

// BASELINE: same stocks, every 5-session window at age 20-200 sessions (is the pre-expiry fall special, or do new IPOs just drift down?)
const base = { a: [], b: [], c: [] };
for (const [s, rows] of Object.entries(stocks)) {
  if (isEtf(s) || rows.length < 40) continue;
  const first = days[rows[0][0]]; if (first < '2021-03-01' || rows[0][0] !== dayIdx(first)) continue;
  for (let k = 20; k < Math.min(200, rows.length - 5); k += 5) {
    const d = days[rows[k][0]], r = rows[k + 5][5] / rows[k][5] - 1;
    if (rows[k][6] < 1) continue;
    (d < '2025-01-01' ? base.a : base.b).push(r); if (d >= '2026-05-20') base.c.push(r);
  }
}
P(`BASELINE any 5 sessions, IPO age 20-200 sessions: ${pct(mean(base.a))} (n=${base.a.length})  ${pct(mean(base.b))} (n=${base.b.length})  ${pct(mean(base.c))} (n=${base.c.length})`);
// Buy the close of the 30-day expiry day, hold 5 sessions, 0.4% costs, per half
for (const [n, name] of [[30, 'BUY after 30-day expiry, hold 5'], [90, 'BUY after 90-day expiry, hold 5']]) {
  const e = ev[n]; const g = (a) => `${pct(mean(a.map((x) => x.post5 - 0.004)))} win ${(a.filter((x) => x.post5 > 0.004).length / (a.length || 1) * 100).toFixed(0)}% (n=${a.length})`;
  P(`${name} (after 0.4% costs): 2021-24 ${g(e.filter((x) => x.d < '2025-01-01'))} | 2025-26 ${g(e.filter((x) => x.d >= '2025-01-01'))} | last 6m ${g(e.filter((x) => x.d >= '2026-05-20'))}`);
  const fell = e.filter((x) => x.pre5 <= -0.05);
  P(`  ...only if it fell 5%+ in the 5 sessions before: 2021-24 ${g(fell.filter((x) => x.d < '2025-01-01'))} | 2025-26 ${g(fell.filter((x) => x.d >= '2025-01-01'))}`);
}
fs.writeFileSync(new URL('../data/research/lockin-report.txt', import.meta.url), out.join('\n'));

// Can the PRE-expiry selling be caught with intraday shorts (cash market allows same-day short only)?
// Each of the 5 sessions before the expiry: open->close (short at open, cover at close), cost 0.1% (intraday).
P('\nINTRADAY SHORT on each of the 5 sessions BEFORE expiry (open->close, minus 0.1% cost; negative open->close = short profit):');
for (const [n, name] of LOCKS.slice(0, 2)) {
  const acc = { a: [], b: [], c: [] }, gaps = { a: [], b: [] };
  for (const [s, rows] of Object.entries(stocks)) {
    if (isEtf(s) || rows.length < 40) continue;
    const first = days[rows[0][0]]; if (first < '2021-03-01' || rows[0][0] !== dayIdx(first)) continue;
    const byI = new Map(rows.map((r, k) => [r[0], k]));
    const k0 = byI.get(dayIdx(addDays(first, n))); if (k0 == null || k0 < 6) continue;
    for (let k = k0 - 5; k < k0; k++) {
      const [, prev, o, , , c, cr] = rows[k]; if (!o || cr < 1) continue;
      const d = days[rows[k][0]], shortPnl = -(c / o - 1) - 0.001;
      (d < '2025-01-01' ? acc.a : acc.b).push(shortPnl); if (d >= '2026-05-20') acc.c.push(shortPnl);
      (d < '2025-01-01' ? gaps.a : gaps.b).push(o / prev - 1);
    }
  }
  const g = (a) => `${pct(mean(a))} won ${(a.filter((x) => x > 0).length / (a.length || 1) * 100).toFixed(0)}% (n=${a.length})`;
  P(`  ${name}: short P&L 2021-24 ${g(acc.a)} | 2025-26 ${g(acc.b)} | last 6m ${g(acc.c)}   (avg opening gap ${pct(mean(gaps.a))} / ${pct(mean(gaps.b))})`);
}
fs.writeFileSync(new URL('../data/research/lockin-report.txt', import.meta.url), out.join('\n'));

// CHECKS: (1) only EQ series (BE = T2T, SM/ST = SME: cannot be shorted intraday), series from the PREVIOUS day's bhavcopy;
//         (2) BASELINE = same short on every other day at IPO age 15-200 sessions (do new IPOs simply fade every day?)
const { fetchCached, mapPool } = await import('../src/sources.mjs');
const series = new Map();
const START = days.findIndex((d) => d >= '2021-03-01');
await mapPool([...Array(days.length).keys()].filter((i) => i > START), 6, async (i) => {
  const [Y, M, D] = days[i - 1].split('-');
  const csv = await fetchCached(`https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_${D}${M}${Y}.csv`, { ttlHours: 1e7, attempts: 1 }).catch(() => null);
  if (!csv?.startsWith('SYMBOL')) return;
  const m = new Map(); for (const line of csv.split('\n').slice(1)) { const p = line.split(','); if (p[0]) m.set(p[0].trim(), p[1]?.trim()); }
  series.set(i, m);
});
P(`\nSeries known on ${series.size} days. EQ-only intraday SHORT, open->close, 0.1% cost:`);
const buckets = {};
const put = (key, d, v) => { const b = (buckets[key] ??= { a: [], b: [], c: [] }); (d < '2025-01-01' ? b.a : b.b).push(v); if (d >= '2026-05-20') b.c.push(v); };
for (const [s, rows] of Object.entries(stocks)) {
  if (isEtf(s) || rows.length < 40) continue;
  const first = days[rows[0][0]]; if (first < '2021-03-01' || rows[0][0] !== dayIdx(first)) continue;
  const byI = new Map(rows.map((r, k) => [r[0], k]));
  const pre = new Map(); // k -> which window
  for (const [n] of LOCKS.slice(0, 2)) { const k0 = byI.get(dayIdx(addDays(first, n))); if (k0 == null) continue; for (let k = k0 - 5; k < k0; k++) pre.set(k, n); }
  for (let k = 15; k < Math.min(200, rows.length); k++) {
    const [i, , o, , , c, cr] = rows[k]; if (!o || cr < 1) continue;
    const ser = series.get(i)?.get(s); if (ser !== 'EQ') continue;
    const d = days[i], v = -(c / o - 1) - 0.001;
    put(pre.has(k) ? `5 days before ${pre.get(k)}-day unlock` : 'BASELINE other days (age 15-200)', d, v);
  }
}
const g = (a) => `${pct(mean(a))} won ${(a.filter((x) => x > 0).length / (a.length || 1) * 100).toFixed(0)}% (n=${a.length})`;
for (const [k, b] of Object.entries(buckets).sort()) P(`  ${k.padEnd(36)} 2021-24 ${g(b.a)} | 2025-26 ${g(b.b)} | last 6m ${g(b.c)}`);
fs.writeFileSync(new URL('../data/research/lockin-report.txt', import.meta.url), out.join('\n'));

// ANCHOR PROFIT filter: issue price = PREV_CLOSE on listing day (NSE bhavcopy). Anchors sell when in profit.
P('\nPRE-UNLOCK short (30 & 90 day windows), EQ only, by anchor profit (yesterday close vs issue price) and today\'s opening gap:');
const fb = {};
const put2 = (key, d, v) => { const b = (fb[key] ??= { a: [], b: [], c: [] }); (d < '2025-01-01' ? b.a : b.b).push(v); if (d >= '2026-05-20') b.c.push(v); };
for (const [s, rows] of Object.entries(stocks)) {
  if (isEtf(s) || rows.length < 40) continue;
  const first = days[rows[0][0]]; if (first < '2021-03-01' || rows[0][0] !== dayIdx(first)) continue;
  const issue = rows[0][1]; if (!issue) continue;
  const byI = new Map(rows.map((r, k) => [r[0], k]));
  for (const [n] of LOCKS.slice(0, 2)) {
    const k0 = byI.get(dayIdx(addDays(first, n))); if (k0 == null || k0 < 6) continue;
    for (let k = k0 - 5; k < k0; k++) {
      const [i, prev, o, , , c, cr] = rows[k]; if (!o || cr < 1 || series.get(i)?.get(s) !== 'EQ') continue;
      const d = days[i], v = -(c / o - 1) - 0.001, prof = prev / issue - 1, gap = o / prev - 1;
      put2(prof >= 0.5 ? 'anchors +50%+ in profit' : prof >= 0.2 ? 'anchors +20..50% profit' : prof >= 0 ? 'anchors 0..20% profit' : 'anchors at a LOSS', d, v);
      put2(gap >= 0.01 ? 'opens 1%+ UP' : gap <= -0.01 ? 'opens 1%+ down' : 'opens flat', d, v);
      if (prof >= 0.2 && gap >= 0) put2('COMBO: profit 20%+ AND opens flat/up', d, v);
    }
  }
}
for (const [k, b] of Object.entries(fb)) P(`  ${k.padEnd(36)} 2021-24 ${g(b.a)} | 2025-26 ${g(b.b)} | last 6m ${g(b.c)}`);
fs.writeFileSync(new URL('../data/research/lockin-report.txt', import.meta.url), out.join('\n'));

// SAME FILTERS on NON-unlock days (IPO age 15-200, EQ): is the edge the unlock, or just "IPO stock gaps up and fades"?
P('\nSame filters, PRE-UNLOCK days vs ALL OTHER days (IPO age 15-200, EQ):');
const cb = {};
const put3 = (key, d, v) => { const b = (cb[key] ??= { a: [], b: [], c: [] }); (d < '2025-01-01' ? b.a : b.b).push(v); if (d >= '2026-05-20') b.c.push(v); };
for (const [s, rows] of Object.entries(stocks)) {
  if (isEtf(s) || rows.length < 40) continue;
  const first = days[rows[0][0]]; if (first < '2021-03-01' || rows[0][0] !== dayIdx(first)) continue;
  const issue = rows[0][1]; if (!issue) continue;
  const byI = new Map(rows.map((r, k) => [r[0], k]));
  const pre = new Set();
  for (const [n] of LOCKS.slice(0, 2)) { const k0 = byI.get(dayIdx(addDays(first, n))); if (k0 == null) continue; for (let k = k0 - 5; k < k0; k++) pre.add(k); }
  for (let k = 15; k < Math.min(200, rows.length); k++) {
    const [i, prev, o, , , c, cr] = rows[k]; if (!o || cr < 1 || series.get(i)?.get(s) !== 'EQ') continue;
    const d = days[i], v = -(c / o - 1) - 0.001, prof = prev / issue - 1, gap = o / prev - 1, tag = pre.has(k) ? 'UNLOCK ' : 'other  ';
    if (gap >= 0.01) put3(tag + 'opens 1%+ up', d, v);
    if (prof >= 0.2 && gap >= 0) put3(tag + 'profit 20%+ & opens flat/up', d, v);
    if (prof >= 0.5) put3(tag + 'profit 50%+', d, v);
  }
}
for (const [k, b] of Object.entries(cb).sort((x, y) => x[0].slice(7).localeCompare(y[0].slice(7)) || x[0].localeCompare(y[0]))) P(`  ${k.padEnd(36)} 2021-24 ${g(b.a)} | 2025-26 ${g(b.b)} | last 6m ${g(b.c)}`);
fs.writeFileSync(new URL('../data/research/lockin-report.txt', import.meta.url), out.join('\n'));

// REAL COSTS (0.4% round trip, project standard) + strongest combos + how many per day (top 3 by profit vs issue)
P('\nREAL COSTS 0.4%. Short at open, cover at close. Per day max 3 (largest anchor profit first). Day = average of its picks.');
const combos = {
  'A unlock window, opens 1%+ up': (x) => x.pre && x.gap >= 0.01,
  'B unlock window, profit 20%+, opens 1%+ up': (x) => x.pre && x.prof >= 0.2 && x.gap >= 0.01,
  'C unlock window, profit 50%+, opens flat/up': (x) => x.pre && x.prof >= 0.5 && x.gap >= 0,
  'D ANY IPO age 15-200, profit 50%+, opens 1%+ up': (x) => x.prof >= 0.5 && x.gap >= 0.01,
  'E ANY IPO age 15-200, opens 2%+ up': (x) => x.gap >= 0.02,
};
const perDay = new Map();
for (const [s, rows] of Object.entries(stocks)) {
  if (isEtf(s) || rows.length < 40) continue;
  const first = days[rows[0][0]]; if (first < '2021-03-01' || rows[0][0] !== dayIdx(first)) continue;
  const issue = rows[0][1]; if (!issue) continue;
  const byI = new Map(rows.map((r, k) => [r[0], k]));
  const pre = new Set();
  for (const [n] of LOCKS.slice(0, 2)) { const k0 = byI.get(dayIdx(addDays(first, n))); if (k0 == null) continue; for (let k = k0 - 5; k < k0; k++) pre.add(k); }
  for (let k = 15; k < Math.min(200, rows.length); k++) {
    const [i, prev, o, h, , c, cr] = rows[k]; if (!o || cr < 1 || series.get(i)?.get(s) !== 'EQ') continue;
    if (!perDay.has(i)) perDay.set(i, []);
    perDay.get(i).push({ s, pre: pre.has(k), prof: prev / issue - 1, gap: o / prev - 1, v: -(c / o - 1) - 0.004, hiUp: h / o - 1 });
  }
}
for (const [name, f] of Object.entries(combos)) {
  const r = { a: [], b: [], c: [] }; let trades = 0, bad = 0;
  for (const [i, xs] of perDay) {
    const pick = xs.filter(f).sort((p, q) => q.prof - p.prof).slice(0, 3); if (!pick.length) continue;
    trades += pick.length; bad += pick.filter((x) => x.hiUp >= 0.05).length;
    const v = mean(pick.map((x) => x.v)), d = days[i];
    (d < '2025-01-01' ? r.a : r.b).push(v); if (d >= '2026-05-20') r.c.push(v);
  }
  const gd = (a) => `${pct(mean(a))}/day green ${(a.filter((x) => x > 0).length / (a.length || 1) * 100).toFixed(0)}% (${a.length}d)`;
  P(`  ${name.padEnd(48)} 2021-24 ${gd(r.a)} | 2025-26 ${gd(r.b)} | last 6m ${gd(r.c)} | went 5%+ against us: ${(bad / trades * 100).toFixed(0)}%`);
}
fs.writeFileSync(new URL('../data/research/lockin-report.txt', import.meta.url), out.join('\n'));
