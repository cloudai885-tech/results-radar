// Step 64 (Dec 9 2026): REPLAY the AI Desk (ai-desk.mjs) on Jul 1 - Dec 8 2026 so the user gets an idea before 20 live days.
// Two parts, because the Claude key lives only in GitHub:
//   PREP (this PC):  node --max-old-space-size=8000 research/64-ai-replay.mjs prep
//     Rebuilds every morning as the AI Desk would have seen it at 9:05: the same scanner (shortlist of ~30), the same
//     "chart in numbers", NSE filings since the last close, market mood. Pre-open price = the official open (the auction
//     price). NO stock names and NO dates go to Claude (codes S01..S30, "Day 12"), and filing texts lose the company name,
//     so the model cannot remember what happened. News headlines are not available for past days (live has them).
//     Writes data/ai-replay-days.json (committed) with each day's prompt cards + the day's real prices for scoring.
//   RUN (GitHub Actions, workflow ai-replay.yml):  node research/64-ai-replay.mjs run
//     Day by day in order, with the live system prompt + its growing journal, Claude (Haiku 5.5) picks 1-3. Each pick is
//     scored on the daily bar: bought at the open, stop first (conservative), else target, else the close; 0.4% costs.
//     Compared with (a) every shortlisted stock and (b) 3 random shortlisted stocks a day, same stop/target rules.
//     Stops itself if the token bill passes MAX_USD (default $0.60, about Rs 50). Report: data/ai-replay-report.txt.
import fs from 'node:fs';

const MODE = process.argv[2];
const OUT = new URL(process.env.OUT_FILE ?? '../data/ai-replay-days.json', import.meta.url);
const REPORT = new URL('../data/ai-replay-report.txt', import.meta.url);
const pct = (v, d = 1) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${(v * 100).toFixed(d)}%` : '?');
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] ?? 0; };
const COST = 0.004;

if (MODE === 'prep') {
  const { etfList, priceBands, fetchCached, mapPool, announcements } = await import('../src/sources.mjs');
  const { categorise } = await import('./categories.mjs');
  const mk = JSON.parse(fs.readFileSync(new URL('../data/research/market-2021.json', import.meta.url), 'utf8'));
  const D = mk.days, N = D.length, FROM = process.env.FROM ?? '2026-07-01';
  const ETFS = await etfList(), BANDS = await priceBands(1e7);
  const byDay = D.map(() => new Map());
  for (const [s, rows] of Object.entries(mk.stocks)) rows.forEach((r, k) => byDay[r[0]].set(s, k));
  const rowsOf = (s) => mk.stocks[s];
  const first = D.findIndex((d) => d >= FROM);
  // series (EQ/BE) from the previous day's NSE file
  const series = new Map();
  await mapPool([...Array(N).keys()].filter((i) => i >= first), 6, async (i) => {
    const [Y, M, Dd] = D[i - 1].split('-');
    const csv = await fetchCached(`https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_${Dd}${M}${Y}.csv`, { ttlHours: 1e7, attempts: 2 }).catch(() => null);
    if (!csv?.startsWith('SYMBOL')) return;
    const m = new Map(); for (const line of csv.split('\n').slice(1)) { const p = line.split(','); if (p[0]) m.set(p[0].trim(), p[1]?.trim()); }
    series.set(i, m);
  });
  // NSE filings: saved file up to Nov 17, the rest fetched from NSE
  const news = JSON.parse(fs.readFileSync(new URL('../data/research/news.json', import.meta.url), 'utf8')).items.filter((a) => a.time >= '2026-06-25');
  const lastSaved = news.reduce((m, a) => (a.time > m ? a.time : m), '');
  for (let d = new Date(lastSaved.slice(0, 10) + 'T00:00:00Z'); isoD(d) <= D[N - 1]; d = new Date(+d + 3 * 864e5)) {
    const to = isoD(new Date(Math.min(+d + 2 * 864e5, Date.parse(D[N - 1] + 'T00:00:00Z'))));
    const a = await announcements(isoD(d), to, 1e7).catch(() => []);
    for (const x of a) news.push({ symbol: x.symbol, time: String(x.an_dt ?? '').replace(/^(\d\d)-(\w\w\w)-(\d{4})/, (m, dd, mon, y) => `${y}-${String(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(mon) + 1).padStart(2, '0')}-${dd}`), desc: x.desc, text: x.attchmntText, cat: categorise(x.desc ?? '', x.attchmntText ?? '') });
    console.log(`filings ${isoD(d)}..${to}: ${a.length}`);
  }
  function isoD(d) { return d.toISOString().slice(0, 10); }
  const newsBy = new Map(); for (const a of news) { if (!a.time) continue; (newsBy.get(a.symbol) ?? newsBy.set(a.symbol, []).get(a.symbol)).push(a); }
  const anon = (t) => String(t ?? '').replace(/\s+/g, ' ').replace(/^[^.]*?\b(Limited|Ltd\.?)\s+has\s+/i, 'The company has ').replace(/\b[A-Z][A-Za-z&.]*(\s+[A-Z][A-Za-z&.]*)*\s+(Limited|Ltd\.?)\b/g, 'the company').slice(0, 160);
  const BAD = new Set(['result', 'legal', 'rating', 'fundraise']);
  const TIERS = [
    { n: 1, lo: -0.0495, hi: -0.03, stop: 0.03, target: 0.07, note: 'tier 1 (opens -3..-5% after an earlier big fall): +1.0% a trade 2021-26' },
    { n: 2, lo: -0.03, hi: -0.02, stop: 0.03, target: 0.07, note: 'tier 2 (opens -2..-3% after an earlier big fall): +0.5% a trade 2021-26' },
    { n: 3, lo: -0.02, hi: -0.01, stop: 0.03, target: 0.05, note: 'tier 3 (opens -1..-2% after an earlier big fall): ~+0.1% a trade, used only when tiers 1-2 are empty' },
  ];
  const routine = /^(general|agm|other|board meeting|trading window|newspaper|meeting)/i;

  const days = [];
  for (let i = first; i < N; i++) {
    const ser = series.get(i); if (!ser) continue;
    // each stock's last 60 sessions up to yesterday (newest first) + today's bar
    const prof = new Map();
    for (const [s, k] of byDay[i]) {
      const rows = rowsOf(s); if (k < 25 || ETFS.has(s) || ser.get(s) !== 'EQ') continue;
      const h = rows.slice(Math.max(0, k - 60), k).reverse().map((r) => ({ pc: r[1], o: r[2], h: r[3], l: r[4], c: r[5], cr: r[6] ?? 0, dl: r[7] ?? null }));
      if (h.length < 25 || rows[k - 1][0] !== i - 1) continue;
      const cr20 = median(h.slice(0, 20).map((x) => x.cr)), avg = (n) => h.slice(0, n).reduce((t, x) => t + x.c, 0) / Math.min(n, h.length);
      const c0 = h[0].c, hi = Math.max(...h.map((x) => x.h)), lo = Math.min(...h.map((x) => x.l));
      prof.set(s, { h, today: rows[k], cr20, c0, hi, lo, ret1: c0 / h[0].pc - 1, ret5: h[5] ? c0 / h[5].c - 1 : null, ret20: h[20] ? c0 / h[20].c - 1 : null, ret60: c0 / h.at(-1).c - 1, vsAvg20: c0 / avg(20) - 1, vsAvg50: c0 / avg(50) - 1, volY: h[0].cr / (cr20 || 1), bigFalls: h.slice(0, 6).filter((x) => x.c / x.pc - 1 <= -0.045).length, fb: h.slice(1, 6).some((x) => x.c / x.pc - 1 <= -0.045) });
    }
    const liquid = [...prof.values()].filter((p) => p.cr20 >= 5);
    const gaps = [...prof.values()].filter((p) => p.cr20 >= 2).map((p) => p.today[2] / p.today[1] - 1).filter((g) => g !== 0);
    const marketGap = median(gaps), breadth = liquid.filter((p) => p.vsAvg20 > 0).length / (liquid.length || 1), mkt5 = median(liquid.map((p) => p.ret5).filter(Number.isFinite));
    // filings since yesterday 15:30 until today 9:00
    const from = `${D[i - 1]} 15:30`, to = `${D[i]} 09:00`;
    // only the filing type, NSE's subject line and any rupee amount: free texts name the company ("Oswal Pumps secures...")
    const amount = (t) => (/(Rs\.?|INR|₹)\s?[\d,.]+\s*(crores?|cr|lakhs?|million|billion|mn|bn)/i.exec(String(t ?? ''))?.[0] ?? '');
    const newsOf = (s) => (newsBy.get(s) ?? []).filter((a) => a.time > from && a.time < to).map((a) => `${a.cat}: ${String(a.desc ?? '').slice(0, 90)}${amount(a.text) ? ` (${amount(a.text)})` : ''}`);
    const ok = [], pool = [];
    for (const [s, p] of prof) {
      const t = p.today, g = t[2] / t[1] - 1, band = BANDS.get(s);
      const lowRoom = band == null ? Infinity : 1 - t[1] * (1 - band) / t[2];
      // tested ladder pool (same as ai-desk.mjs): Rs 1 cr+, Rs 1+, earlier big fall, no 8%+ crash yesterday, no bad news
      if (p.cr20 >= 1 && t[1] >= 1 && p.fb && p.ret1 > -0.08 && lowRoom >= 0.03) { const nw = newsOf(s); if (!nw.some((x) => BAD.has(x.split(':')[0]))) pool.push({ s, g, p, news: nw }); }
      if (p.cr20 < 3 || !(t[1] >= 10)) continue;
      if (band != null && (lowRoom < 0.03 || t[1] * (1 + band) / t[2] - 1 < 0.03)) continue;
      ok.push({ s, g, p, news: newsOf(s) });
    }
    let tested = [];
    for (const tr of TIERS) { const a = pool.filter((x) => x.g > tr.lo && x.g <= tr.hi).sort((a, b) => b.p.cr20 - a.p.cr20).slice(0, 3); if (a.length) { tested = a.map((x) => ({ ...x, tier: tr })); break; } }
    const pick = new Map();
    for (const x of tested) pick.set(x.s, { ...x, tag: `TESTED SETUP - ${x.tier.note}` });
    const take = (arr, n, tag) => { let k = 0; for (const x of arr) { if (k >= n || pick.size >= 30) break; if (!pick.has(x.s)) { pick.set(x.s, { ...x, tag }); k++; } } };
    const byCr = (a, b) => b.p.cr20 - a.p.cr20;
    take(ok.filter((x) => x.news.some((t) => !routine.test(t)) && Math.abs(x.g) >= 0.01).sort(byCr), 8, 'overnight filing + moving in pre-open');
    take(ok.filter((x) => x.g >= 0.02 && x.g <= 0.12).sort(byCr), 7, 'gapping up');
    take(ok.filter((x) => x.g <= -0.02 && x.g > -0.06).sort((a, b) => b.p.bigFalls - a.p.bigFalls || byCr(a, b)), 6, 'gapping down');
    take(ok.filter((x) => x.p.c0 >= x.p.hi * 0.97 && x.p.ret1 > 0 && x.g >= -0.005).sort((a, b) => b.p.volY - a.p.volY), 6, 'near its 60-day high');
    take(ok.filter((x) => x.p.volY >= 3 && x.p.ret1 > 0.02).sort((a, b) => b.p.volY - a.p.volY), 4, 'volume surge yesterday');
    // shuffle (stable per day) so the code number says nothing, then code S01..
    const list = [...pick.values()].map((x, j) => ({ x, r: Math.sin((i + 1) * 9301 + j * 49297) })).sort((a, b) => a.r - b.r).map((y) => y.x);
    const stocks = list.map((x, j) => {
      const p = x.p, code = `S${String(j + 1).padStart(2, '0')}`, band = BANDS.get(x.s);
      const bars = p.h.slice(0, 10).map((b, n) => { const rng = b.h - b.l, where = rng > 0 ? Math.round((b.c - b.l) / rng * 100) : 50; return `d-${n + 1}: ${pct(b.c / b.pc - 1)} (open ${pct(b.o / b.pc - 1)}, range ${(rng / b.pc * 100).toFixed(1)}%, closed at ${where}% of range, volume ${(b.cr / (p.cr20 || 1)).toFixed(1)}x${b.dl ? `, delivery ${Math.round(b.dl)}%` : ''})`; }).join('\n    ');
      const card = `#${j + 1} ${code} (shortlisted: ${x.tag})
  PRE-OPEN ${pct(x.g)} vs yesterday's close | trades ₹${p.cr20.toFixed(1)} cr/day | circuit ${band == null ? 'none (F&O)' : `${Math.round(band * 100)}%`}
  trend: 5d ${pct(p.ret5)}, 20d ${pct(p.ret20)}, 60d ${pct(p.ret60)} | vs 20-day avg ${pct(p.vsAvg20)}, vs 50-day avg ${pct(p.vsAvg50)} | 60-day high ${pct(p.c0 / p.hi - 1)} away, 60-day low ${pct(p.c0 / p.lo - 1)} above | ${p.bigFalls} days of -4.5%+ in the last 6
  last 10 days (d-1 = yesterday):
    ${bars}
  NSE filings since yesterday: ${x.news.slice(0, 3).join(' || ') || 'none'}
  news headlines (7 days): (not available)`;
      const t = p.today;
      // hide the name and dates (Claude must not recognise the stock or the day)
      const esc = x.s.replace(/[.*+?^${}()|[\]\\]/g, (m) => '\\' + m);
      const hidden = card.replace(new RegExp(`\\b${esc}\\b`, 'gi'), 'the company')
        .replace(/\b(\d{1,2}(st|nd|rd|th)?\s+)?(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s*(\d{1,2}(st|nd|rd|th)?,?\s*)?\d{4}\b/gi, 'recently')
        .replace(/\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/g, 'recently').replace(/\b(FY\s?\d{2,4}(-\d{2})?|Q[1-4]\s?FY\s?\d{2,4}(-\d{2})?)\b/gi, 'the latest quarter');
      return { code, symbol: x.s, tag: x.tag, gap: x.g, tier: x.tier ? { n: x.tier.n, stop: x.tier.stop, target: x.tier.target, note: x.tier.note } : null, bar: { o: t[2], h: t[3], l: t[4], c: t[5] }, card: hidden };
    });
    days.push({ n: days.length + 1, date: D[i], weekday: new Date(D[i] + 'T00:00:00Z').toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' }), marketGap, breadth, mkt5, stocks });
    if (days.length % 20 === 0) console.log(`${D[i]}: ${days.length} days ready (${stocks.length} stocks today)`);
  }
  fs.writeFileSync(OUT, JSON.stringify(days));
  const chars = days.reduce((t, d) => t + d.stocks.reduce((u, s) => u + s.card.length, 0), 0);
  console.log(`saved ${days.length} days (${days[0]?.date} .. ${days.at(-1)?.date}), avg ${Math.round(days.reduce((t, d) => t + d.stocks.length, 0) / days.length)} stocks/day, ~${Math.round(chars / days.length / 3.5)} tokens of cards a day, file ${(fs.statSync(OUT).size / 1e6).toFixed(1)} MB`);
  process.exit(0);
}

if (MODE === 'run') {
  const Anthropic = (await import('@anthropic-ai/sdk')).default;
  const { zodOutputFormat } = await import('@anthropic-ai/sdk/helpers/zod');
  const { PickSchema, system } = await import('../src/ai-desk-prompt.mjs');
  const days = JSON.parse(fs.readFileSync(OUT, 'utf8'));
  // MOCK=1: no Claude call - picks the first 2 stocks with confidence 5 (only to check this script end to end, free)
  const client = process.env.MOCK ? { messages: { parse: async ({ messages }) => { const codes = [...messages[0].content.matchAll(/ (S\d\d) \(shortlisted/g)].map((m) => m[1]); return { parsed_output: { picks: codes.slice(0, 2).map((c) => ({ symbol: c, confidence: 5, reason: 'mock', stop_pct: 3, target_pct: 5 })) }, usage: { input_tokens: 12000, output_tokens: 2500 } }; } } } : new Anthropic();
  const MAX_USD = +(process.env.MAX_USD ?? 0.6), PRICE_IN = 0.1 / 1e6, PRICE_OUT = 0.5 / 1e6; // Haiku 5.5
  let usd = 0, fallbacks = 0;
  const score = (b, stop, target) => (b.l <= b.o * (1 - stop) ? -stop : b.h >= b.o * (1 + target) ? target : b.c / b.o - 1) - COST;
  const history = [], lines = [];
  const L = (...a) => { const t = a.join(' '); console.log(t); lines.push(t); };
  for (const d of days) {
    if (usd > MAX_USD) { L(`STOPPED at day ${d.n}: cost cap $${MAX_USD} reached`); break; }
    const journal = history.slice(-30).map((h) => `Day ${h.n} a stock (${h.tag}, opened ${pct(h.gap)}, conf ${h.confidence}): ${pct(h.result, 2)} (${h.how}) - you said: ${h.reason?.slice(0, 110)}`);
    const user = `TODAY: Day ${d.n} (${d.weekday}). Market pre-open (median stock): ${pct(d.marketGap)}. Breadth: ${Math.round(d.breadth * 100)}% of liquid stocks above their 20-day average. Median liquid stock over the last 5 days: ${pct(d.mkt5)}.
(Stock names are hidden as codes. Use the code as the symbol.)

YOUR JOURNAL (last picks and results after charges):
${journal.join('\n') || '(empty - first days)'}

SHORTLIST:
${d.stocks.map((s) => s.card).join('\n\n')}`;
    let res = null;
    for (let t = 0; t < 3 && !res; t++) res = await client.messages.parse({ model: 'claude-haiku-5-5', max_tokens: 6000, output_config: { effort: 'medium', format: zodOutputFormat(PickSchema) }, system, messages: [{ role: 'user', content: user }] }).catch((e) => { console.log(`day ${d.n} try ${t + 1}: ${e.message}`); return null; });
    usd += (res?.usage?.input_tokens ?? 0) * PRICE_IN + (res?.usage?.output_tokens ?? 0) * PRICE_OUT;
    const picks = [];
    let answer = res?.parsed_output?.picks ?? [];
    const fallback = d.stocks.filter((x) => x.tier).map((x) => ({ symbol: x.code, confidence: x.tier.n === 1 ? 6 : x.tier.n === 2 ? 5 : 3, reason: 'tested ladder (Claude gave nothing usable)' }));
    if (!answer.some((c) => d.stocks.some((x) => x.code === String(c.symbol).toUpperCase().trim()))) { answer = fallback; fallbacks++; }
    for (const c of answer) {
      const s = d.stocks.find((x) => x.code === String(c.symbol).toUpperCase().trim());
      if (!s || picks.some((p) => p.code === s.code) || picks.length >= 3) continue;
      let stop = Math.min(0.05, Math.max(0.015, (+c.stop_pct || 3) / 100)), target = Math.min(0.1, Math.max(0.02, (+c.target_pct || 5) / 100));
      if (s.tier) ({ stop, target } = s.tier); // tested setups keep their tested levels (as live)
      const r = score(s.bar, stop, target);
      picks.push({ n: d.n, date: d.date, code: s.code, symbol: s.symbol, tag: s.tag, tested: s.tier?.n ?? null, gap: s.gap, confidence: Math.round(+c.confidence || 5), reason: c.reason, result: r,
        how: s.bar.l <= s.bar.o * (1 - stop) ? 'stop loss' : s.bar.h >= s.bar.o * (1 + target) ? 'target hit' : 'closed at 3:20' });
    }
    history.push(...picks);
    const all = d.stocks.map((s) => score(s.bar, 0.03, 0.05));
    d.allAvg = all.reduce((t, v) => t + v, 0) / (all.length || 1);
    d.ai = picks.length ? picks.reduce((t, p) => t + p.result, 0) / picks.length : null;
    L(`Day ${d.n} ${d.date} mkt ${pct(d.marketGap)}: ${picks.map((p) => `${p.symbol}(c${p.confidence}) ${pct(p.result)}`).join(', ') || 'no pick'} | shortlist avg ${pct(d.allAvg)} | cost so far $${usd.toFixed(3)}`);
  }
  // summary
  const done = days.filter((d) => d.allAvg != null);
  const avg = (a) => (a.length ? a.reduce((t, v) => t + v, 0) / a.length : NaN);
  const rnd = []; let seed = 7; const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let k = 0; k < 200; k++) { const r = []; for (const d of done) { const s = [...d.stocks].sort(() => rand() - 0.5).slice(0, 3); r.push(avg(s.map((x) => score(x.bar, 0.03, 0.05)))); } rnd.push(avg(r)); }
  rnd.sort((a, b) => a - b);
  const won = history.filter((p) => p.result > 0).length;
  L('\n==== AI DESK REPLAY RESULT ====');
  L(`Days: ${done.length} (${done[0]?.date} .. ${done.at(-1)?.date}), AI trades: ${history.length}, won ${Math.round(won / history.length * 100)}%`);
  L(`AI picks: avg ${pct(avg(history.map((p) => p.result)), 2)} a trade after 0.4% charges; avg day (money split over that day's picks) ${pct(avg(done.filter((d) => d.ai != null).map((d) => d.ai)), 2)}`);
  L(`Same shortlist, every stock (3% stop / 5% target): ${pct(avg(done.map((d) => d.allAvg)), 2)} a trade`);
  L(`Same shortlist, 3 random stocks a day (200 tries): median ${pct(rnd[100], 2)} a day, best try ${pct(rnd[199], 2)}, worst ${pct(rnd[0], 2)}`);
  for (const [lab, f] of [['confidence 7-10', (p) => p.confidence >= 7], ['confidence 4-6', (p) => p.confidence >= 4 && p.confidence <= 6], ['confidence 1-3', (p) => p.confidence <= 3]]) { const a = history.filter(f); L(`  ${lab}: ${a.length} trades, ${a.length ? Math.round(a.filter((p) => p.result > 0).length / a.length * 100) : 0}% won, avg ${pct(avg(a.map((p) => p.result)), 2)}`); }
  for (const m of [...new Set(history.map((p) => p.date.slice(0, 7)))]) { const a = history.filter((p) => p.date.startsWith(m)); L(`  ${m}: ${a.length} trades, avg ${pct(avg(a.map((p) => p.result)), 2)}, won ${Math.round(a.filter((p) => p.result > 0).length / a.length * 100)}%`); }
  L(`Days with at least one pick: ${new Set(history.map((p) => p.n)).size} of ${done.length}; Claude gave nothing usable on ${fallbacks} days (ladder used)`);
  for (const [lab, f] of [['TESTED ladder picks', (p) => p.tested], ["Claude's own (non-tested) picks", (p) => !p.tested]]) { const a = history.filter(f); L(`  ${lab}: ${a.length} trades, ${a.length ? Math.round(a.filter((p) => p.result > 0).length / a.length * 100) : 0}% won, avg ${pct(avg(a.map((p) => p.result)), 2)}`); }
  const tags = [...new Set(history.map((p) => p.tag.startsWith('TESTED') ? p.tag.slice(0, 22) : p.tag))]; for (const t of tags) { const a = history.filter((p) => (p.tag.startsWith('TESTED') ? p.tag.slice(0, 22) : p.tag) === t); L(`  picked from "${t}": ${a.length} trades, avg ${pct(avg(a.map((p) => p.result)), 2)}`); }
  let eq = 1, peak = 1, dd = 0; for (const d of done) { if (d.ai == null) continue; eq *= 1 + d.ai; peak = Math.max(peak, eq); dd = Math.min(dd, eq / peak - 1); }
  L(`Whole period, all money in each day's picks: ${pct(eq - 1)} total, worst drop ${pct(dd)}. Claude cost: $${usd.toFixed(3)} (~Rs ${Math.round(usd * 88)})`);
  L('Caveats: daily bars with the stop checked first (conservative); bought exactly at the open; no news headlines in the replay (live has them).');
  fs.writeFileSync(REPORT, lines.join('\n'));
  process.exit(0);
}
console.log('usage: node research/64-ai-replay.mjs prep|run');
