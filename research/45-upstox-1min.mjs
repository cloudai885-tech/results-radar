// Step 45: 1-minute candles for every liquid NSE stock from Upstox (free, history since Jan 2022).
// Needs today's token: run `node upstox-login.mjs` first (token in .upstox-token.json, never committed).
// Universe: data/research/upstox-universe.json (median Rs 1 cr+/day since 2022, in Upstox's current list).
// Output: data/research/min1/<SYMBOL>.bin.gz = Int32 rows [yyyymmdd, hhmm, open*100, high*100, low*100, close*100, volume]
// One file per stock, written when the stock is complete, so a rerun skips finished stocks (resume).
//   node research/45-upstox-1min.mjs              all stocks
//   node research/45-upstox-1min.mjs RELIANCE     one stock (test)
//   PICKS=1 node research/45-upstox-1min.mjs      FAST: only the stock-months where our strategies / ML ranker traded
//                                                 (live-picks, win-loss-trades, five-years-days, ml-ranker-picks-noband; 2022+)
//                                                 -> data/research/min1p/<SYMBOL>.bin.gz (~3,800 requests, ~1 hour)
//   FROM=2026-05-01 node research/45-upstox-1min.mjs   ALL stocks, recent months only -> data/research/min1r/ (~10k requests, ~3 h)
import fs from 'node:fs';
import zlib from 'node:zlib';

const DIR = new URL('../data/research/', import.meta.url);
const PICKS = !!process.env.PICKS;
const OUT = new URL(PICKS ? 'min1p/' : process.env.FROM ? 'min1r/' : 'min1/', DIR); fs.mkdirSync(OUT, { recursive: true });
const token = JSON.parse(fs.readFileSync('.upstox-token.json', 'utf8')).access_token;
const keys = new Map(JSON.parse(fs.readFileSync(new URL('upstox-instruments.json', DIR), 'utf8')).map((x) => [x.s, x.k]));
const only = process.argv[2];
keys.set('NIFTY50', 'NSE_INDEX|Nifty 50');
// PICKS mode: symbol -> set of 'YYYY-MM' months needed
const need = new Map();
if (PICKS) {
  const L = (f) => JSON.parse(fs.readFileSync(new URL(f + '.json', DIR), 'utf8'));
  const add = (d, s) => { if (!d || !s || d < '2022-01') return; if (!need.has(s)) need.set(s, new Set()); need.get(s).add(d.slice(0, 7)); };
  for (const x of L('live-picks')) add(x.d, x.s);
  for (const x of L('win-loss-trades')) add(x.d, x.s);
  for (const day of L('five-years-days')) for (const t of day.trades || []) add(day.d, t.s || t.sym);
  for (const x of L('ml-ranker-picks-noband')) add(x.d, x.s);
  need.set('NIFTY50', null); // index: every month
}
const universe = process.env.SYMS ? process.env.SYMS.split(',') : only ? [only] : PICKS ? [...need.keys()].filter((s) => keys.has(s)) : JSON.parse(fs.readFileSync(new URL('upstox-universe.json', DIR), 'utf8'));
const FROM = process.env.FROM || '2022-01-01', TO = new Date(Date.now() + 19800e3 - 864e5).toISOString().slice(0, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// month windows (Upstox allows max 1 month per request for 1-minute candles)
const windows = [];
for (let d = new Date(FROM + 'T00:00:00Z'); d.toISOString().slice(0, 10) <= TO; d.setUTCMonth(d.getUTCMonth() + 1)) {
  const a = d.toISOString().slice(0, 10), e = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
  windows.push([a, e < TO ? e : TO]);
}

// Upstox limit is ~2,000 requests per 30 min (429 + retry-after when hit), so pace ALL workers together.
const PACE_MS = +(process.env.PACE_MS || 1000);
let calls = 0, fails = 0, nextSlot = 0;
async function slot() { const now = Date.now(); const wait = Math.max(0, nextSlot - now); nextSlot = Math.max(now, nextSlot) + PACE_MS; if (wait) await sleep(wait); }
async function get(key, a, b) {
  const url = `https://api.upstox.com/v3/historical-candle/${encodeURIComponent(key)}/minutes/1/${b}/${a}`;
  for (let t = 0; t < 12; t++) {
    await slot();
    const res = await fetch(url, { headers: { accept: 'application/json', Authorization: `Bearer ${token}` } }).catch(() => null);
    calls++;
    if (res?.status === 429) { const ra = +(res.headers.get('retry-after') || 60); console.log(`  rate limit hit, waiting ${ra}s`); nextSlot = Date.now() + (ra + 5) * 1000; await sleep((ra + 5) * 1000); continue; }
    if (!res || res.status >= 500) { await sleep(2000 * Math.min(2 ** t, 30)); continue; }
    if (res.status === 401) { console.log('Token expired or invalid: run  node upstox-login.mjs  again, then rerun this (it resumes).'); process.exit(1); }
    const j = await res.json().catch(() => null);
    if (!res.ok) { fails++; return { err: `${res.status} ${j?.errors?.[0]?.message ?? ''}` }; }
    return { candles: j?.data?.candles ?? [] };
  }
  fails++; return { err: 'gave up after retries' };
}

async function stock(sym) {
  const file = new URL(`${sym}.bin.gz`, OUT);
  if (fs.existsSync(file) && !only) return 'skip';
  const key = keys.get(sym); if (!key) return 'no key';
  const rows = []; const bad = [];
  const months = PICKS ? need.get(sym) : null;
  for (const [a, b] of windows) {
    if (months && !months.has(a.slice(0, 7))) continue;
    const r = await get(key, a, b);
    if (r.err) { bad.push(`${a} ${r.err}`); continue; }
    for (const c of r.candles) { // [ts, o, h, l, c, vol, oi], newest first
      const ts = c[0]; // 2025-01-02T09:15:00+05:30
      rows.push([+ts.slice(0, 10).replaceAll('-', ''), +(ts.slice(11, 13) + ts.slice(14, 16)), Math.round(c[1] * 100), Math.round(c[2] * 100), Math.round(c[3] * 100), Math.round(c[4] * 100), Math.min(2 ** 31 - 1, c[5] | 0)]);
    }
  }
  if (bad.length) return `NOT SAVED, ${bad.length} month(s) failed (rerun retries): ${bad.slice(0, 2).join('; ')}`;
  rows.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const buf = Buffer.from(Int32Array.from(rows.flat()).buffer);
  fs.writeFileSync(file, zlib.gzipSync(buf, { level: 6 }));
  return `${rows.length} bars, ${new Set(rows.map((r) => r[0])).size} days`;
}

const t0 = Date.now(); let done = 0;
const queue = [...universe];
await Promise.all([...Array(only ? 1 : 4)].map(async () => {
  while (queue.length) {
    const s = queue.shift(); const r = await stock(s); done++;
    if (only || done % 10 === 0 || /NOT SAVED/.test(r)) console.log(`  ${done}/${universe.length} ${s}: ${r} | ${calls} calls, ${fails} failed, ${((Date.now() - t0) / 60000).toFixed(1)} min`);
  }
}));
console.log(`Finished: ${done} stocks, ${calls} calls, ${fails} failed windows, ${((Date.now() - t0) / 60000).toFixed(1)} min.`);
