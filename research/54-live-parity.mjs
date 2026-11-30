// Step 54: does the LIVE path (src/short-ranker-live.mjs: NSE files fetched fresh + pre-open price) give the same 33 clues
// and the same top shorts as the TRAINING path (market-2021.json + src/ranker.mjs)? Replays one past day with its real
// opening prices standing in for the pre-open price.   node --max-old-space-size=6000 research/54-live-parity.mjs 2026-11-27
import fs from 'node:fs';
import { etfList, priceBands, announcements } from '../src/sources.mjs';
import { FEAT, NF, marketContext, niftyContext, featureRow, predict } from '../src/ranker.mjs';
import { loadModel, loadHistory, rankShorts } from '../src/short-ranker-live.mjs';
import { categorise } from './categories.mjs';

const D = process.argv[2] ?? '2026-11-27';
const model = loadModel(); if (!model) throw new Error('No data/short-ranker-model.json - run train-short-ranker.mjs first');
const mk = JSON.parse(fs.readFileSync(new URL('../data/research/market-2021.json', import.meta.url), 'utf8'));
const iD = mk.days.indexOf(D); if (iD < 0) throw new Error('day not in market-2021.json');
const [etfs, bands] = await Promise.all([etfList(), priceBands()]);

// live path: pre-open = that day's real open and prev close
const pre = new Map();
for (const [s, R] of Object.entries(mk.stocks)) { const r = R.find((x) => x[0] === iD); if (r) pre.set(s, { iep: r[2], prevClose: r[1] }); }
const hist = await loadHistory(D);
const filings = await announcements(mk.days[iD - 1], D, 24).catch(() => []);
const live = rankShorts({ hist, model, today: D, pre, bands, etfs, filings, categorise });
console.log(`LIVE: ${hist.days.length} sessions ${hist.days[0]}..${hist.days.at(-1)}, market gap ${(live.marketGap * 100).toFixed(2)}%, ${live.ranked.length} shortable, results overnight ${live.results}`);
console.log('LIVE top 5:', live.ranked.slice(0, 5).map((c) => `${c.symbol} ${c.score.toFixed(4)} gap ${(c.gap * 100).toFixed(1)}% limit ${c.limit} (open ${c.iep})`).join(' | '));

// training path for the same day (results feature as NaN/0 differ by source; compare the rest)
const ctxM = marketContext(mk);
const { dailyBars } = await import('../src/sources.mjs');
const [nb, vb] = await Promise.all([dailyBars('^NSEI', '10y', 12), dailyBars('^INDIAVIX', '10y', 12)]);
const ctx = { days: mk.days, ...ctxM, NI: niftyContext(mk.days, nb.map((b) => [b.date, b.close]), vb.map((b) => [b.date, b.close])), bands, t2t: (i, s) => hist.be.has(s), results: () => 0 };
const train = new Map();
for (const [s, R] of Object.entries(mk.stocks)) { const k = R.findIndex((x) => x[0] === iD); if (k < 0) continue; const row = featureRow(s, R, k, ctx); if (row) train.set(s, row); }
const top = live.ranked.slice(0, 20).map((c) => c.symbol).filter((s) => train.has(s));
const scoreT = (s) => predict(model, train.get(s).f);
console.log(`TRAIN path market gap ${(ctxM.mGap[iD] * 100).toFixed(2)}%`);
console.log('TRAIN-path scores of LIVE top 5:', live.ranked.slice(0, 5).map((c) => `${c.symbol} ${train.has(c.symbol) ? scoreT(c.symbol).toFixed(4) : 'n/a'}`).join(' | '));
// clue-by-clue differences over the live top 20 (ignore mktGap/relGap: live uses yesterday's turnover to pick stocks for the market gap)
const diffs = FEAT.map(() => 0);
let n = 0;
for (const s of top) {
  const a = train.get(s).f;
  const RL = [...hist.stocks[s], [hist.days.length, pre.get(s).prevClose, pre.get(s).iep, NaN, NaN, NaN, NaN, NaN]];
  const days = [...hist.days, D], off = iD - hist.days.length;
  const ctxL = { days, mGap: ctxM.mGap.slice(off, iD + 1), mRet5: ctxM.mRet5.slice(off, iD + 1), breadth: ctxM.breadth.slice(off, iD + 1), NI: niftyContext(days, hist.nifty, hist.vix), bands, t2t: () => false, results: () => 0 };
  const b = featureRow(s, RL, RL.length - 1, ctxL)?.f; if (!b) continue; n++;
  for (let j = 0; j < NF; j++) if (!(Number.isNaN(a[j]) && Number.isNaN(b[j])) && !(Math.abs(a[j] - b[j]) <= 1e-9 * Math.max(1, Math.abs(a[j])))) diffs[j]++;
}
console.log(`Per-stock clues compared on ${n} stocks (market-wide clues from the training path): clues that differ ->`, FEAT.map((f, j) => (diffs[j] ? `${f}:${diffs[j]}` : null)).filter(Boolean).join(', ') || 'none');
