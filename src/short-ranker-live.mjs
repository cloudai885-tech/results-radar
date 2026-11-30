// Live side of the smart SHORT ranker (model: data/short-ranker-model.json, made by train-short-ranker.mjs).
// loadHistory(): the last ~252 NSE daily files (cached in data/cache), built into the same rows as research/1-market.mjs.
// rankShorts(): adds today's row from the pre-open price, computes the 33 clues with src/ranker.mjs (the code the model was
// trained with) and returns every shortable stock ranked by the model, each with a SELL LIMIT price.
import fs from 'node:fs';
import { fetchCached, dailyBars, nseJson, toTick } from './sources.mjs';
import { NOT_STOCK, MIN_HISTORY, marketContext, niftyContext, featureRow, predict, shortAllowed } from './ranker.mjs';

const MON = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };
const isoOf = (d) => d.toISOString().slice(0, 10);
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };

export function loadModel() {
  const f = new URL('../data/short-ranker-model.json', import.meta.url);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
}

// ~252 sessions before `today`, oldest first: { days: [iso], stocks: { SYM: [[dayIdx, prev, open, high, low, close, cr, deliv]] }, eq, be }
export async function loadHistory(today, sessions = 252) {
  const isos = [];
  for (let d = new Date(Date.parse(today) - 864e5); isos.length < sessions * 1.12 + 10; d = new Date(+d - 864e5)) if (d.getUTCDay() % 6) isos.push(isoOf(d));
  const files = new Map(), failed = []; // failed = NSE did not answer (a holiday answers 404 or another day's file)
  let next = 0;
  await Promise.all([...Array(6)].map(async () => {
    while (next < isos.length) {
      const iso = isos[next++]; const [y, m, dd] = iso.split('-');
      const csv = await fetchCached(`https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_${dd}${m}${y}.csv`, { ttlHours: 1e7, attempts: 3 }).catch(() => { failed.push(iso); return null; });
      if (csv?.startsWith('SYMBOL')) files.set(iso, csv);
    }
  }));
  const days = [], stocks = {}; let eq = new Set(), be = new Set();
  for (const iso of [...files.keys()].sort()) {
    const lines = files.get(iso).trim().split(/\r?\n/), head = lines[0].split(',').map((x) => x.trim()), c = (n) => head.indexOf(n);
    const [fd, fm, fy] = (lines[1]?.split(',')[c('DATE1')] ?? '').trim().split('-');
    if (`${fy}-${MON[fm]}-${fd}` !== iso) continue; // holiday: NSE served another day's file
    const idx = days.push(iso) - 1; eq = new Set(); be = new Set(); // kept for the newest day = yesterday
    for (const line of lines.slice(1)) {
      const p = line.split(',').map((x) => x.trim()); const ser = p[c('SERIES')];
      if (ser === 'EQ') eq.add(p[c('SYMBOL')]); else if (ser === 'BE') be.add(p[c('SYMBOL')]); else continue;
      const n = (k) => { const v = Number(p[c(k)]); return Number.isFinite(v) ? v : null; };
      const row = [idx, n('PREV_CLOSE'), n('OPEN_PRICE'), n('HIGH_PRICE'), n('LOW_PRICE'), n('CLOSE_PRICE'), Math.round((n('TURNOVER_LACS') ?? 0) / 100 * 100) / 100, n('DELIV_PER')];
      if (row.slice(1, 6).some((v) => v == null || v <= 0)) continue;
      (stocks[p[c('SYMBOL')]] ??= []).push(row);
    }
  }
  const keep = days.length - sessions; // trim to the newest `sessions` days, re-number
  if (keep > 0) { days.splice(0, keep); for (const s of Object.keys(stocks)) stocks[s] = stocks[s].filter((r) => r[0] >= keep).map((r) => [r[0] - keep, ...r.slice(1)]); }
  const [nb, vb] = await Promise.all([dailyBars('^NSEI', '2y', 6), dailyBars('^INDIAVIX', '2y', 6)]);
  return { days, stocks, eq, be, failed: failed.filter((d) => d >= days[0]).sort(), nifty: (nb ?? []).map((b) => [b.date, b.close]), vix: (vb ?? []).map((b) => [b.date, b.close]) };
}

// NSE surveillance lists (ASM / GSM / ESM): brokers often refuse intraday shorts there (100% margin), so those are skipped.
export async function surveillance() {
  const out = new Set();
  const [a, g, e] = await Promise.all(['reportASM', 'reportGSM', 'reportESM'].map((p) => nseJson(p, 2).catch(() => null)));
  for (const x of [...(a?.longterm?.data ?? []), ...(a?.shortterm?.data ?? []), ...(Array.isArray(g) ? g : []), ...(Array.isArray(e) ? e : [])]) if (x.symbol) out.add(x.symbol);
  return { list: out, ok: !!(a && g && e) };
}

// filings: NSE announcements since yesterday; categorise: research/categories.mjs. Results filed after yesterday 15:30 = 1.
const anTime = (s) => { const m = /(\d{2})-(\w{3})-(\d{4}) (\d{2}):(\d{2})/.exec(s ?? ''); return m ? `${m[3]}-${MON[m[2]]}-${m[1]} ${m[4]}:${m[5]}` : null; };

// series: today's NSE series (seriesToday()); a stock that is not EQ today is never shorted (T2T moves happen overnight).
export function rankShorts({ hist, model, today, pre, bands, etfs, filings, categorise, skip = new Set(), series = null }) {
  const yday = hist.days.at(-1), iT = hist.days.length;
  const days = [...hist.days, today];
  const stocks = {};
  for (const [s, R] of Object.entries(hist.stocks)) {
    const p = pre.get(s);
    if (!p?.iep || !p.prevClose || R.length < MIN_HISTORY || R.at(-1)[0] !== iT - 1) continue;
    stocks[s] = [...R, [iT, p.prevClose, p.iep, NaN, NaN, NaN, NaN, NaN]];
  }
  const mk = { days, stocks };
  const ctxM = marketContext(mk);
  // today's market gap from pre-open: stocks Rs 2 cr+ yesterday whose pre-open price moved (exactly the previous close = no trade yet)
  const g = Object.entries(stocks).filter(([, R]) => (R.at(-2)[6] ?? 0) >= 2 && R.at(-1)[2] !== R.at(-1)[1]).map(([, R]) => R.at(-1)[2] / R.at(-1)[1] - 1);
  ctxM.mGap[iT] = g.length > 150 ? median(g) : NaN;
  const results = new Set();
  for (const a of filings ?? []) { const t = anTime(a.an_dt); if (t && t >= `${yday} 15:30` && categorise(a.desc ?? '', a.attchmntText ?? '') === 'result') results.add(a.symbol); }
  const ctx = { days, ...ctxM, NI: niftyContext(days, hist.nifty, hist.vix), bands, t2t: (i, s) => i === iT && hist.be.has(s), results: (i, s) => (results.has(s) ? 1 : 0) };
  const ranked = [];
  for (const [s, R] of Object.entries(stocks)) {
    if (etfs.has(s) || NOT_STOCK.test(s) || skip.has(s) || (series && !series.get(s)?.has('EQ'))) continue;
    const row = featureRow(s, R, R.length - 1, ctx); if (!row) continue;
    if (!shortAllowed({ pc: row.pc, o: row.o, band: row.band, eq: hist.eq.has(s) })) continue;
    ranked.push({ symbol: s, score: predict(model, row.f), iep: row.o, prevClose: row.pc, gap: row.o / row.pc - 1, cr: row.cr, band: row.band, R, f: row.f });
  }
  ranked.sort((a, b) => b.score - a.score);
  // SELL LIMIT: the lowest opening price at which the model would still put this stock in today's top 5. The 9:05 price
  // can drift (Nov 2026 pre-open books: ~9:04 gaps ended ~1.8% lower on average); if it opens below the limit, the
  // order simply does not fill - the stock is no longer one the model wanted.
  const cut = ranked[4]?.score ?? -Infinity;
  for (const c of ranked.slice(0, 8)) {
    let lim = c.iep;
    for (let k = 1; k <= 40; k++) {
      const o = c.iep * (1 - 0.0025 * k);
      if (o <= c.prevClose * 0.97 || (c.band != null && o <= c.prevClose * (1 - c.band) * 1.001)) break;
      const R2 = [...c.R.slice(0, -1), [iT, c.prevClose, o, NaN, NaN, NaN, NaN, NaN]];
      const row = featureRow(c.symbol, R2, R2.length - 1, ctx);
      if (!row || predict(model, row.f) < cut) break;
      lim = o;
    }
    c.limit = toTick(lim, 'ceil');
    // stop: +10%, but never at/above the upper circuit - locked there, a short cannot be bought back (exchange auction
    // penalty). 1% below the circuit instead (May-Nov 2026: 15 of 415 picks touched it; +1.28% -> +1.24% a trade).
    const uc = c.band != null ? c.prevClose * (1 + c.band) : Infinity;
    c.stopPct = Math.max(0.02, Math.min(0.1, (uc * 0.99) / c.iep - 1));
  }
  for (const c of ranked) { delete c.R; delete c.f; }
  return { ranked, marketGap: ctxM.mGap[iT], results: results.size };
}
