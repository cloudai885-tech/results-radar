// AI DESK (Dec 9 2026): every trading morning Claude (Haiku 5.5) acts as the analyst. The user wants a live AI that looks
// at many stocks' charts + news and names the 1-3 best BUYS of the day - "every day is new" - instead of fixed rules.
//   1. Code scans ~2,000 NSE stocks and shortlists ~30 worth a look: overnight news/filings, gap-ups, gap-downs after
//      falls, stocks near their 60-day high, yesterday's volume surges. Only companies (no ETF/T2T), Rs 3 cr+/day,
//      3%+ room to both circuits.
//   2. Each stock goes to Claude as a "chart in numbers": the last 10 days bar by bar (move, range, where it closed, volume
//      vs normal, delivery %), 5/20/60-day trend, distance from the 60-day high/low, today's pre-open gap, filings + news.
//   3. Claude also sees today's market mood and its own JOURNAL: its last 30 picks and how each one ended. It learns
//      from its mistakes day by day.
//   4. ~9:06 one phone message: buy limit (pre-open), stop, target per pick. Sold by 3:20 pm at the latest (intraday).
//   5. Next morning each pick is scored on 5-minute candles (filled only if it opened at or below the limit) and goes
//      into the journal + the app's scorecard. This is the live test: judge it after ~20 trades.
// Cost: Haiku 5.5, about 15-25k tokens a morning = well under Rs 1 a day.
//   node ai-desk.mjs            start early; waits for pre-open, decides at ~9:05:15
//   AI_DRY=1 node ai-desk.mjs   run now on whatever pre-open NSE shows, print only (no phone, no app)
//   AI_TEST=1                   like DRY but sends the message to the phone marked TEST
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { fetchCached, preOpen, announcements, holidays, etfList, priceBands, seriesToday, buyLimit, toTick } from './src/sources.mjs';
import { categorise } from './research/categories.mjs';
import { publishNews } from './src/app-publish.mjs';
import { PickSchema, system } from './src/ai-desk-prompt.mjs';

const MODEL = 'claude-haiku-5-5';
const RULE = { cost: 0.004, minCr: 3, minPrice: 10, room: 0.03, shortlist: 30, maxPicks: 3, days: 60, decideAt: 9 * 3600 + 5 * 60 + 15 };
const TEST = process.env.AI_TEST === '1';
const DRY = process.env.AI_DRY === '1' || TEST;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ist = () => new Date(Date.now() + 19800e3);
const isoOf = (d) => d.toISOString().slice(0, 10);
const secs = () => { const n = ist(); return n.getUTCHours() * 3600 + n.getUTCMinutes() * 60 + n.getUTCSeconds(); };
const today = isoOf(ist());
const pct = (v, d = 1) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${(v * 100).toFixed(d)}%` : '?');
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] ?? 0; };
const log = (...a) => console.log(ist().toISOString().slice(11, 19), ...a);
const topic = DRY && !TEST ? null : process.env.NTFY_TOPIC;
const notify = async (title, body, priority, tags) => {
  if (TEST) { title = `TEST - ${title}`; priority = 'default'; }
  log(`[${title}]\n${body}`);
  if (topic) await fetch(`https://ntfy.sh/${topic}`, { method: 'POST', body, headers: { Title: title, Priority: priority, Tags: tags } }).catch(() => {});
};
const SB = !DRY && process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY ? { url: `${process.env.SUPABASE_URL}/rest/v1/radar`, key: process.env.SUPABASE_SERVICE_KEY } : null;
const appRow = async () => (SB ? (await (await fetch(`${SB.url}?id=eq.1&select=payload`, { headers: { apikey: SB.key } })).json())?.[0]?.payload ?? {} : {});
const save = async (desk) => { if (!DRY) await publishNews('aidesk', desk); };

const hol = await holidays().catch(() => new Set());
const isTradingDay = (iso) => { const d = new Date(iso + 'T00:00:00Z').getUTCDay(); return d !== 0 && d !== 6 && !hol.has(iso); };
if (!isTradingDay(today)) { console.log(`${today} is not a trading day.`); process.exit(0); }
const prevDay = (iso) => { let d = new Date(iso + 'T00:00:00Z'); do d = new Date(+d - 864e5); while (!isTradingDay(isoOf(d))); return isoOf(d); };

let desk = (await appRow()).news?.aidesk ?? {};
desk.history ??= [];
// AI_SCORE_TEST=SYMBOL,limit (dry runs only): pretend that stock was yesterday's pick, to test the scoring step
if (DRY && process.env.AI_SCORE_TEST) { const [symbol, limit] = process.env.AI_SCORE_TEST.split(','); desk = { history: [], date: prevDay(today), scored: false, picks: [{ symbol, limit: +limit, stop: 0.03, target: 0.07, confidence: 5, gap: -0.03, tested: 1 }] }; }

// ---- 1. score the last picks (5-minute candles): bought at the official open only if it opened at or below the limit ----
async function bars5(symbol, iso) {
  const p1 = Math.floor(Date.parse(iso + 'T03:30:00Z') / 1000);
  const body = await fetchCached(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol + '.NS')}?period1=${p1}&period2=${p1 + 6.5 * 3600}&interval=5m`, { ttlHours: 0.1, attempts: 3 }).catch(() => null);
  const r = body ? JSON.parse(body).chart?.result?.[0] : null;
  if (!r?.timestamp) return null;
  const q = r.indicators.quote[0];
  return r.timestamp.map((t, i) => { const d = new Date((t + 19800) * 1000); return { hhmm: d.getUTCHours() * 100 + d.getUTCMinutes(), o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i] }; }).filter((b) => b.o != null && b.c != null);
}
// NSE's own daily file for a day: official open/close per stock (Yahoo prices can be split/dividend adjusted, so the
// fill check uses NSE's open and Yahoo's 5-minute bars are rescaled to NSE's close)
async function nseDayFile(iso) {
  const [y, m, d] = iso.split('-');
  const csv = await fetchCached(`https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_${d}${m}${y}.csv`, { ttlHours: 1e7, attempts: 2 }).catch(() => null);
  if (!csv?.startsWith('SYMBOL')) return null;
  const lines = csv.trim().split(/\r?\n/), head = lines[0].split(',').map((x) => x.trim()), c = (k) => head.indexOf(k), out = new Map();
  for (const line of lines.slice(1)) { const p = line.split(',').map((x) => x.trim()); if (p[c('SERIES')] === 'EQ' || p[c('SERIES')] === 'BE') out.set(p[c('SYMBOL')], { o: +p[c('OPEN_PRICE')], c: +p[c('CLOSE_PRICE')] }); }
  return out;
}
if (desk.date && desk.date < today && !desk.scored && desk.picks?.length) {
  const lines = [], nse = await nseDayFile(desk.date);
  for (const p of desk.picks) {
    let bars = await bars5(p.symbol, desk.date);
    if (!bars?.length || bars[0].hhmm !== 915) { p.how = 'no price data'; lines.push(`${p.symbol}: no price data - not scored`); continue; }
    const official = nse?.get(p.symbol);
    if (official?.c > 0) { const sc = official.c / bars.filter((x) => x.hhmm <= 1525).at(-1).c; if (Math.abs(sc - 1) > 0.02) bars = bars.map((b) => ({ ...b, o: b.o * sc, h: b.h * sc, l: b.l * sc, c: b.c * sc })); }
    const open = official?.o > 0 ? official.o : bars[0].o; // NSE's official opening (auction) price
    if (open > p.limit * 1.0005) { Object.assign(p, { filled: false }); lines.push(`${p.symbol}: opened ₹${open.toFixed(2)} above your limit ₹${p.limit} - not bought`); continue; }
    let ret = null, how = '3:20 pm';
    for (const b of bars.filter((x) => x.hhmm <= 1515)) {
      if (b.l <= open * (1 - p.stop)) { ret = Math.min(b.o, open * (1 - p.stop)) / open - 1; how = 'stop loss'; break; } // stop checked first in a bar (conservative)
      if (b.h >= open * (1 + p.target)) { ret = p.target; how = 'target hit'; break; }
    }
    if (ret == null) ret = bars.filter((x) => x.hhmm <= 1515).at(-1).c / open - 1;
    Object.assign(p, { filled: true, result: ret - RULE.cost, how });
    lines.push(`${p.symbol}: bought ₹${open.toFixed(2)} at the open, ${how} -> ${pct(p.result, 2)}`);
  }
  desk.scored = true;
  desk.history.push({ date: desk.date, picks: desk.picks.map(({ symbol, tested, tag, confidence, reason, gap, filled, result, how }) => ({ symbol, tested, tag, confidence, reason, gap, filled, result, how })) });
  desk.history = desk.history.slice(-120);
  const all = desk.history.flatMap((h) => h.picks).filter((p) => p.result != null);
  if (lines.length) await notify(`AI Desk yesterday: ${desk.picks.filter((p) => p.result != null).map((p) => `${p.symbol} ${pct(p.result)}`).join(', ') || 'none filled'}`,
    `${lines.join('\n')}\n\nAI Desk so far: ${all.length} trades, ${all.filter((p) => p.result > 0).length} won, avg ${all.length ? pct(all.reduce((s, p) => s + p.result, 0) / all.length, 2) : '-'} a trade after charges.`, 'low', 'clipboard');
  await save(desk);
}
if (!DRY && desk.date === today && desk.sent) { console.log('AI Desk already sent today.'); process.exit(0); }
if (!DRY && secs() > 9 * 3600 + 7 * 60) {
  // GitHub started the job too late (its timers can run an hour late) and nothing went out today: say so, don't stay silent
  // At ANY hour (Dec 14 2026: GitHub started it at 9:46 pm and the old "before 3:30 pm" rule kept the phone silent).
  // Once a day only: morning-check.mjs and the other late starts share the news.missed flag.
  const news = (await appRow()).news ?? {};
  if (news.missed !== today) {
    await notify('AI Desk: no picks today (started too late)', `GitHub started the morning job at ${ist().toISOString().slice(11, 16)}, after 9:07 - too late for the pre-open. No AI Desk picks today - do not buy late.`, 'default', 'warning');
    await publishNews('missed', today);
  }
  console.log('Too late for pre-open today.'); process.exit(0);
}

// ---- 2. the last 60 sessions of NSE daily files (cached between runs) = each stock's chart ----
const hist = new Map(); // symbol -> [{ o,h,l,c,pc,cr,dl, ser }] newest first
const etfs = await etfList().catch(() => new Set());
let latestSeries = null;
for (let iso = prevDay(today), n = 0, got = 0; got < RULE.days && n < RULE.days + 15; iso = prevDay(iso), n++) {
  const [y, m, d] = iso.split('-');
  const csv = await fetchCached(`https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_${d}${m}${y}.csv`, { ttlHours: 1e7, attempts: 2 }).catch(() => null);
  if (!csv?.startsWith('SYMBOL')) continue;
  got++;
  const lines = csv.trim().split(/\r?\n/), head = lines[0].split(',').map((x) => x.trim()), c = (k) => head.indexOf(k);
  const ser = new Map();
  for (const line of lines.slice(1)) {
    const p = line.split(',').map((x) => x.trim()), s = p[c('SYMBOL')], sr = p[c('SERIES')];
    if (sr !== 'EQ' && sr !== 'BE') continue;
    ser.set(s, sr);
    const row = { o: +p[c('OPEN_PRICE')], h: +p[c('HIGH_PRICE')], l: +p[c('LOW_PRICE')], c: +p[c('CLOSE_PRICE')], pc: +p[c('PREV_CLOSE')], cr: +p[c('TURNOVER_LACS')] / 100, dl: +p[c('DELIV_PER')] || null };
    if (row.c > 0 && row.pc > 0) (hist.get(s) ?? hist.set(s, []).get(s)).push(row);
  }
  latestSeries ??= ser;
}
log(`chart history: ${hist.size} stocks`);
const bands = await priceBands().catch(() => new Map());
// TODAY's series: NSE can move a stock to T2T (series BE) overnight - then it cannot be sold the same day (Nov 18 2026:
// the user got stuck holding HFCL). Yesterday's file would still say EQ, so check today's list too.
const serToday = await seriesToday().catch(() => null);
if (!serToday) log('WARNING: today\'s NSE series list not read - only yesterday\'s series is checked');
const intradayOk = (s) => latestSeries?.get(s) === 'EQ' && (!serToday || serToday.get(s)?.has('EQ'));

// a stock's chart and trend, in numbers Claude can read (all from data known before 9:15)
function profile(s) {
  const h = hist.get(s); if (!h || h.length < 25) return null;
  const crs = h.slice(0, 20).map((x) => x.cr), cr20 = median(crs);
  const dls = h.slice(1, 21).map((x) => x.dl).filter(Boolean), dl20 = dls.length ? median(dls) : null;
  const avg = (k) => h.slice(0, k).reduce((t, x) => t + x.c, 0) / Math.min(k, h.length);
  const hi = Math.max(...h.map((x) => x.h)), lo = Math.min(...h.map((x) => x.l)), c0 = h[0].c;
  const ret = (k) => (h[k] ? c0 / h[k].c - 1 : null);
  return { cr20, dl20, c0, hi, lo, ret1: c0 / h[0].pc - 1, ret5: ret(5), ret20: ret(20), ret60: ret(h.length - 1), vsAvg20: c0 / avg(20) - 1, vsAvg50: c0 / avg(50) - 1, volY: h[0].cr / (cr20 || 1), bigFalls: h.slice(0, 6).filter((x) => x.c / x.pc - 1 <= -0.045).length, fb: h.slice(1, 6).some((x) => x.c / x.pc - 1 <= -0.045) };
}
function chartText(s, h) {
  return h.slice(0, 10).map((x, i) => {
    const rng = x.h - x.l, where = rng > 0 ? Math.round((x.c - x.l) / rng * 100) : 50;
    return `d-${i + 1}: ${pct(x.c / x.pc - 1)} (open ${pct(x.o / x.pc - 1)}, range ${(rng / x.pc * 100).toFixed(1)}%, closed at ${where}% of range, volume ${(x.cr / (profile(s).cr20 || 1)).toFixed(1)}x${x.dl ? `, delivery ${Math.round(x.dl)}%` : ''})`;
  }).join('\n    ');
}

// ---- 3. wait for pre-open, read filings + prices, build the shortlist ----
while (!DRY && secs() < RULE.decideAt - 20) await sleep(2000);
const filings = await announcements(prevDay(today), today, 0).catch(() => []);
const filingsOf = new Map();
for (const a of filings) { const t = `${categorise(a.desc ?? '', a.attchmntText ?? '')}: ${(a.attchmntText || a.desc || '').replace(/\s+/g, ' ').slice(0, 160)}`; (filingsOf.get(a.symbol) ?? filingsOf.set(a.symbol, []).get(a.symbol)).push(t); }
while (!DRY && secs() < RULE.decideAt) await sleep(500);
const nseDay = (() => { const [y, m, d] = today.split('-'); return `${d}-${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][+m - 1]}-${y}`; })();
let pre = null;
for (let i = 0; i < 8 && !pre; i++) { const p = await preOpen(0).catch(() => null); if (p && (DRY || [...p.values()].some((x) => x.time.startsWith(nseDay)))) pre = p; else await sleep(4000); }
if (!pre?.size) { await notify('AI Desk: no pre-open prices', 'Could not read pre-open prices from NSE. No AI picks today.', 'default', 'warning'); process.exit(0); }

const gapOf = (s) => { const p = pre.get(s); return p?.iep && p.prevClose ? p.iep / p.prevClose - 1 : null; };
const marketGap = median([...pre.keys()].filter((s) => (profile(s)?.cr20 ?? 0) >= 2).map(gapOf).filter((g) => g != null && g !== 0));
const liquidProfiles = [...hist.keys()].map((s) => [s, profile(s)]).filter(([, p]) => p && p.cr20 >= 5);
const breadth = liquidProfiles.filter(([, p]) => p.vsAvg20 > 0).length / (liquidProfiles.length || 1);
const mkt5 = median(liquidProfiles.map(([, p]) => p.ret5).filter(Number.isFinite));

const ok = [];
for (const [s, q] of pre) {
  const p = profile(s), g = gapOf(s);
  if (!p || g == null || etfs.has(s) || !intradayOk(s) || p.cr20 < RULE.minCr || !(q.prevClose >= RULE.minPrice)) continue;
  const band = bands.get(s);
  if (band != null && (1 - q.prevClose * (1 - band) / q.iep < RULE.room || q.prevClose * (1 + band) / q.iep - 1 < RULE.room)) continue; // near a circuit: can lock, can't exit
  ok.push({ s, g, p, q, news: filingsOf.get(s) ?? [] });
}
// TESTED LADDER (research/65, 2021-Dec 2026, daily bars, stop first, 0.4% costs): a stock that had a big fall (-4.5%+) in
// the 5 sessions before yesterday and opens down again. Take the strongest tier that has a stock today, top 3 by turnover.
// Ladder T1 -> T2 -> T3: a pick on 92-98% of days, positive in every period (2021-22 +0.97%, 2023 +0.79%, 2024 +0.46%,
// 2025 +0.53%, 2026 Jan-May +0.27%, Jun-Dec +0.43% a trade-day). Gap-UP / momentum fillers all lost - not used.
const BAD = new Set(['result', 'legal', 'rating', 'fundraise']);
const TIERS = [
  { n: 1, lo: -0.0495, hi: -0.03, stop: 0.03, target: 0.07, note: 'tier 1 (opens -3..-5% after an earlier big fall): +1.0% a trade 2021-26' },
  { n: 2, lo: -0.03, hi: -0.02, stop: 0.03, target: 0.07, note: 'tier 2 (opens -2..-3% after an earlier big fall): +0.5% a trade 2021-26' },
  { n: 3, lo: -0.02, hi: -0.01, stop: 0.03, target: 0.05, note: 'tier 3 (opens -1..-2% after an earlier big fall): ~+0.1% a trade, used only when tiers 1-2 are empty' },
];
const tested = (() => {
  const pool = [];
  for (const [s, q] of pre) {
    const p = profile(s), g = gapOf(s);
    if (!p || g == null || etfs.has(s) || !intradayOk(s) || p.cr20 < 1 || !(q.prevClose >= 1) || !p.fb || p.ret1 <= -0.08) continue;
    if ((filingsOf.get(s) ?? []).some((t) => BAD.has(t.split(':')[0]))) continue; // fresh bad news
    const band = bands.get(s);
    if (band != null && 1 - q.prevClose * (1 - band) / q.iep < RULE.room) continue; // 3%+ room above the lower circuit
    pool.push({ s, g, p, q, news: filingsOf.get(s) ?? [] });
  }
  for (const t of TIERS) {
    const a = pool.filter((x) => x.g > t.lo && x.g <= t.hi).sort((a, b) => b.p.cr20 - a.p.cr20).slice(0, RULE.maxPicks);
    if (a.length) return a.map((x) => ({ ...x, tier: t }));
  }
  return [];
})();
log(`tested ladder: ${tested.map((x) => `${x.s} (tier ${x.tier.n}, ${pct(x.g)})`).join(', ') || 'none today'}`);
const pick = new Map();
for (const x of tested) pick.set(x.s, { ...x, tag: `TESTED SETUP - ${x.tier.note}` });
const take = (arr, n, tag) => { let k = 0; for (const x of arr) { if (k >= n || pick.size >= RULE.shortlist) break; if (!pick.has(x.s)) { pick.set(x.s, { ...x, tag }); k++; } } };
const byCr = (a, b) => b.p.cr20 - a.p.cr20;
const routine = /^(general|agm|other|board meeting|trading window|newspaper)/i;
take(ok.filter((x) => x.news.some((t) => !routine.test(t)) && Math.abs(x.g) >= 0.01).sort(byCr), 8, 'overnight filing + moving in pre-open');
take(ok.filter((x) => x.g >= 0.02 && x.g <= 0.12).sort(byCr), 7, 'gapping up');
take(ok.filter((x) => x.g <= -0.02 && x.g > -0.06).sort((a, b) => b.p.bigFalls - a.p.bigFalls || byCr(a, b)), 6, 'gapping down');
take(ok.filter((x) => x.p.c0 >= x.p.hi * 0.97 && x.p.ret1 > 0 && x.g >= -0.005).sort((a, b) => b.p.volY - a.p.volY), 6, 'near its 60-day high');
take(ok.filter((x) => x.p.volY >= 3 && x.p.ret1 > 0.02).sort((a, b) => b.p.volY - a.p.volY), 4, 'volume surge yesterday');
const list = [...pick.values()];
log(`market ${pct(marketGap)}, breadth ${Math.round(breadth * 100)}%, shortlist ${list.length}: ${list.map((x) => x.s).join(', ')}`);

// headlines (Bing News RSS, last 7 days) for the shortlist, in parallel, max ~5 s
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
async function headlines(symbol) {
  const xml = await fetch(`https://www.bing.com/news/search?q=${encodeURIComponent(`"${symbol}" share`)}&format=rss&count=10&qft=interval%3d%227%22`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(4500) }).then((r) => r.text()).catch(() => '');
  return xml.split('<item>').slice(1, 5).map((it) => (/<title>([\s\S]*?)<\/title>/.exec(it)?.[1] ?? '').replace(/<!\[CDATA\[|\]\]>|&quot;|&amp;|&#39;/g, ' ').trim()).filter(Boolean);
}
await Promise.all(list.map(async (x) => { x.heads = await headlines(x.s); }));

// ---- 4. Claude decides ----
const card = (x, i) => {
  const p = x.p, h = hist.get(x.s);
  return `#${i + 1} ${x.s} (shortlisted: ${x.tag})
  price ₹${x.q.prevClose} yesterday, PRE-OPEN ₹${x.q.iep} = ${pct(x.g)} | trades ₹${p.cr20.toFixed(1)} cr/day | circuit ${bands.get(x.s) == null ? 'none (F&O)' : `${Math.round(bands.get(x.s) * 100)}%`}
  trend: 5d ${pct(p.ret5)}, 20d ${pct(p.ret20)}, 60d ${pct(p.ret60)} | vs 20-day avg ${pct(p.vsAvg20)}, vs 50-day avg ${pct(p.vsAvg50)} | 60-day high ₹${p.hi} (${pct(p.c0 / p.hi - 1)}), low ₹${p.lo} | ${p.bigFalls} days of -4.5%+ in the last 6
  last 10 days (d-1 = yesterday):
    ${chartText(x.s, h)}
  NSE filings since yesterday: ${x.news.slice(0, 3).join(' || ') || 'none'}
  news headlines (7 days): ${(x.heads ?? []).join(' || ') || 'none'}`;
};
const journal = desk.history.slice(-15).flatMap((h) => h.picks.map((p) => `${h.date} ${p.symbol} (conf ${p.confidence}, opened ${pct(p.gap)}): ${p.filled === false ? 'not filled' : p.result != null ? `${pct(p.result, 2)} (${p.how})` : 'no data'} - you said: ${p.reason?.slice(0, 120)}`)).slice(-30);
const user = `TODAY ${today}. Market pre-open (median stock): ${pct(marketGap)}. Breadth: ${Math.round(breadth * 100)}% of liquid stocks above their 20-day average. Median liquid stock over the last 5 days: ${pct(mkt5)}.

YOUR JOURNAL (last picks and results after charges):
${journal.join('\n') || '(empty - first days)'}

SHORTLIST:
${list.map(card).join('\n\n')}`;
if (process.env.AI_PRINT) console.log(`--- prompt: ${system.length + user.length} chars (~${Math.round((system.length + user.length) / 3.5)} tokens) ---
${user.slice(0, 2500)}`);
const client = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;
if (!client) log('No Claude key - tested ladder only');
const t0 = Date.now();
const res = !client ? null : await Promise.race([
  client.messages.parse({ model: MODEL, max_tokens: 6000, output_config: { effort: 'medium', format: zodOutputFormat(PickSchema) }, system, messages: [{ role: 'user', content: user }] }),
  sleep(DRY ? 70000 : Math.max(15000, Math.min(45000, (9 * 3600 + 6 * 60 + 45 - secs()) * 1000))).then(() => null),
]).catch((e) => { log(`Claude error: ${e.message}`); return null; });
const out = res?.parsed_output;
log(`Claude answered in ${((Date.now() - t0) / 1000).toFixed(0)} s, tokens in ${res?.usage?.input_tokens ?? '?'} out ${res?.usage?.output_tokens ?? '?'}`);
if (!out) log('Claude gave no answer - using the tested ladder only');

// ---- 5. check Claude's answer, set levels, send ----
// Claude may write 'SWIGGY.NS', 'NSE:SWIGGY' or '#1 SWIGGY': keep only the NSE symbol
const sym = (v) => String(v ?? '').toUpperCase().replace(/^#?d+s+/, '').replace(/^NSE[:s]+/, '').replace(/.(NS|NSE|BO)$/, '').trim();
const picks = [];
const fallback = tested.map((x) => ({ symbol: x.s, confidence: x.tier.n === 1 ? 6 : x.tier.n === 2 ? 5 : 3, reason: `${x.tier.note.split(':')[0]}: fell hard this week, opening ${pct(x.g)} again - tested bounce setup` }));
let answer = out?.picks ?? [];
if (!answer.some((c) => pick.has(sym(c.symbol)))) answer = fallback; // Claude gave nothing usable: the tested ladder still gives a pick
for (const c of answer) {
  const x = pick.get(sym(c.symbol));
  if (!x || picks.some((p) => p.symbol === x.s) || picks.length >= RULE.maxPicks) continue; // only stocks we gave it
  let stop = Math.min(0.05, Math.max(0.015, (+c.stop_pct || 3) / 100)), target = Math.min(0.1, Math.max(0.02, (+c.target_pct || 5) / 100));
  if (x.tier) ({ stop, target } = x.tier); // tested setups keep their tested levels
  let limit = buyLimit(x.q.iep, x.q.prevClose, bands.get(x.s), 0.005);
  if (x.tier) limit = Math.min(limit, toTick(x.q.prevClose * 0.99, 'floor')); // stay inside the tested range (opens -1% or lower)
  // 0.5% above the pre-open price, never above the circuit
  picks.push({ symbol: x.s, tested: x.tier?.n ?? null, confidence: Math.max(1, Math.min(10, Math.round(+c.confidence || 5))), reason: c.reason, tag: x.tag, gap: x.g, iep: x.q.iep, limit, stop, target,
    stopPrice: toTick(x.q.iep * (1 - stop)), targetPrice: toTick(x.q.iep * (1 + target)) });
}
desk = { ...desk, date: today, sent: true, scored: false, picks, marketGap, breadth, marketView: out?.market_view ?? 'Claude did not answer - tested ladder pick', lessons: out?.lessons ?? '', shortlist: list.map((x) => x.s), generated: new Date().toISOString() };
await save(desk);
const all = desk.history.flatMap((h) => h.picks).filter((p) => p.result != null);
const record = all.length ? `\n\nAI Desk record: ${all.length} trades, ${all.filter((p) => p.result > 0).length} won, avg ${pct(all.reduce((s, p) => s + p.result, 0) / all.length, 2)} a trade after charges.` : '\n\nAI Desk is new: judge it after about 20 trades.';
if (picks.length) {
  const block = (p, i) => `${i + 1}. ${p.symbol} - confidence ${p.confidence}/10${p.tested ? ` · TESTED tier ${p.tested}` : ''}${p.confidence <= 3 ? ' (TINY size - weak day)' : p.confidence <= 6 ? ' (small size)' : ''}\n   ${p.reason}\n   Pre-open ₹${p.iep} (${pct(p.gap)}). BUY limit ₹${p.limit} NOW (Intraday)\n   SELL: target ₹${p.targetPrice} (+${(p.target * 100).toFixed(1)}%) or stop ₹${p.stopPrice} (-${(p.stop * 100).toFixed(1)}%), else at 3:20 pm`;
  await notify(`AI DESK: BUY ${picks.map((p) => p.symbol).join(', ')} (place before 9:08)`,
    `${picks.map(block).join('\n\n')}\n\nMarket: ${desk.marketView}\nLearned: ${desk.lessons}\n\nNot filled by 9:15? Cancel - never chase. Levels are from the pre-open price; keep the same % from your real buy price.${record}`, 'high', 'robot');
} else {
  await notify('AI DESK: no buy today', `Claude looked at ${list.length} stocks; nothing worth the risk and no tested setup today (rare: ~2-8% of days).\nMarket: ${desk.marketView}\nLearned: ${desk.lessons}${record}`, 'default', 'robot');
}
