// Smart SHORT ranker, shared by training (train-short-model.mjs) and the live morning pick (best-pick.mjs), so both
// compute the 33 clues with the SAME code. Copied one-for-one from research/51-ranker-monthly.mjs (NOBAND=1 version).
// Research 51-53 (Nov 30 2026): retrained monthly on the last 24 months, top 3 shorts a day, sold at the 9:15 auction
// price and bought back at 15:20, 0.4% costs: +1.36% a trade, 72% won, a trade on 139 of 139 days (May-Nov 2026, real
// 1-minute bars). Sold even 1 minute late (9:16) it falls to +0.70%: ONLY a pre-open sell order captures it.
//
// Market data rows (like research/1-market.mjs): [dayIdx, prevClose, open, high, low, close, turnoverCr, delivPct].
// For a live morning, today's row only needs prevClose and open (= the pre-open price); the rest are never read.

export const FEAT = ['gap', 'relGap', 'mktGap', 'yRet', 'yPos', 'yBody', 'ret5', 'ret20', 'ret60', 'd52h', 'd52l', 'atr', 'volRatio', 'logCr', 'deliv', 'delivChg',
  'big5', 'up10', 'gapAtr', 'sma20', 'sma50', 'breadth', 'mktRet5', 'vix', 'vixChg', 'nifty200', 'results', 'band', 'roomDown', 'dow', 'logPrice', 'y2Ret', 'gapInYRange'];
export const NF = FEAT.length;
export const NOT_STOCK = /ETF|BEES|IETF|ADD$|^LIQUID|^GILT|^MON100|^MAFANG|^HNGSNG|^NIFTY|^SENSEX|^GOLD|^SILVER|CASE$|^MOM|^MID150/;
export const MIN_HISTORY = 62; // rows a stock needs before today (k >= 61)

const median = (a) => { if (!a.length) return NaN; const s = Float64Array.from(a).sort(); return s[s.length >> 1]; };
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);

// Market-wide numbers per day: median opening gap (stocks Rs 2 cr+ that day, open != prev close), median 5-day return,
// share of stocks above their 50-day average. Live: the caller replaces mGap of today with the pre-open median.
export function marketContext(mk) {
  const ND = mk.days.length;
  const gapsByDay = mk.days.map(() => []), ret5ByDay = mk.days.map(() => []), above50 = new Float64Array(ND), tot50 = new Float64Array(ND);
  for (const R of Object.values(mk.stocks)) {
    let s50 = 0;
    for (let k = 0; k < R.length; k++) {
      const r = R[k]; s50 += r[5]; if (k >= 50) s50 -= R[k - 50][5];
      if (!(r[5] > 0)) continue; // live "today" row: no close yet
      if ((r[6] ?? 0) >= 2 && r[2] !== r[1]) gapsByDay[r[0]].push(r[2] / r[1] - 1);
      if (k >= 5 && (r[6] ?? 0) >= 2) ret5ByDay[r[0]].push(r[5] / R[k - 5][5] - 1);
      if (k >= 49 && (r[6] ?? 0) >= 5) { tot50[r[0]]++; if (r[5] > s50 / 50) above50[r[0]]++; }
    }
  }
  return {
    mGap: gapsByDay.map((g) => (g.length > 150 ? median(g) : NaN)),
    mRet5: ret5ByDay.map((g) => (g.length > 150 ? median(g) : NaN)),
    breadth: [...above50].map((a, i) => (tot50[i] > 100 ? a / tot50[i] : NaN)),
  };
}

// Nifty 200-day trend, India VIX and its 5-day change, as of the close BEFORE each day. nifty / vix: [[iso, close], ...] oldest first.
export function niftyContext(days, nifty, vix) {
  const vixM = new Map(vix);
  return days.map((d) => {
    const fi = nifty.findIndex(([x]) => x >= d), k = fi === -1 ? nifty.length - 1 : fi - 1;
    if (k < 0) return { n200: NaN, vix: NaN, vixChg: NaN };
    const c = nifty[k][1], m200 = k >= 199 ? mean(nifty.slice(k - 199, k + 1).map((x) => x[1])) : NaN;
    const v = vixM.get(nifty[k][0]), v5 = vixM.get(nifty[Math.max(0, k - 5)][0]);
    return { n200: c / m200 - 1, vix: v ?? NaN, vixChg: v && v5 ? v / v5 - 1 : NaN };
  });
}

// One stock-morning -> the 33 clues, or null if the stock is not tradeable that morning (same filters as research 51:
// traded yesterday, Rs 1+, Rs 1 cr+/day median turnover, not T2T yesterday, not opening locked at a circuit).
// ctx: { days, mGap, mRet5, breadth, NI, bands: Map(symbol -> band | null), t2t(i, s), results(i, s) -> 1 | 0 | NaN }
export function featureRow(s, R, k, ctx) {
  if (k < 61) return null;
  const r = R[k], y = R[k - 1], i = r[0];
  if (y[0] !== i - 1 || !(r[1] >= 1) || !(r[2] > 0) || Number.isNaN(ctx.mGap[i])) return null;
  if (ctx.t2t(i, s)) return null;
  const t20 = R.slice(k - 20, k).map((x) => x[6] ?? 0), cr = median(t20); if (!(cr >= 1)) return null;
  const band = ctx.bands.has(s) ? ctx.bands.get(s) : undefined;
  const pc = r[1], o = r[2];
  const up = band != null ? pc * (1 + band) : Infinity, lo = band != null ? pc * (1 - band) : 0;
  if (o >= up * 0.999 || o <= lo * 1.001) return null; // opens locked at a circuit: cannot trade normally
  let hh = 0, ll = Infinity; for (let j = Math.max(0, k - 250); j < k; j++) { if (R[j][3] > hh) hh = R[j][3]; if (R[j][4] < ll) ll = R[j][4]; }
  let tr = 0; for (let j = k - 14; j < k; j++) { const pcj = R[j - 1][5]; tr += Math.max(R[j][3], pcj) - Math.min(R[j][4], pcj); }
  const atr = tr / 14 / y[5];
  let s20 = 0, s50 = 0; for (let j = k - 50; j < k; j++) { s50 += R[j][5]; if (j >= k - 20) s20 += R[j][5]; }
  let big5 = 0; for (let j = k - 6; j < k - 1; j++) if (R[j][5] / R[j][1] - 1 <= -0.045) big5++;
  let up10 = 0; for (let j = k - 10; j < k; j++) if (R[j][5] > R[j][1]) up10++;
  const dl = R.slice(k - 20, k).map((x) => x[7]).filter((v) => v != null);
  const gap = o / pc - 1, NI = ctx.NI[i];
  const f = [gap, gap - ctx.mGap[i], ctx.mGap[i], y[5] / y[1] - 1, y[3] > y[4] ? (y[5] - y[4]) / (y[3] - y[4]) : NaN, y[5] / y[2] - 1,
    y[5] / R[k - 6][5] - 1, y[5] / R[k - 21][5] - 1, y[5] / R[k - 61][5] - 1, y[5] / hh - 1, y[5] / ll - 1, atr, (y[6] ?? 0) / cr, Math.log(cr),
    y[7] ?? NaN, y[7] != null && dl.length ? y[7] - mean(dl) : NaN, big5, up10, gap / atr, y[5] / (s20 / 20) - 1, y[5] / (s50 / 50) - 1,
    ctx.breadth[i - 1], ctx.mRet5[i - 1], NI.vix, NI.vixChg, NI.n200, ctx.results(i, s),
    NaN, NaN, // circuit band and room: left out (today's band is unknown for past years - leak check NOBAND=1)
    new Date(ctx.days[i] + 'T00:00:00Z').getUTCDay(), Math.log(pc),
    R[k - 2][0] === i - 2 ? R[k - 1][1] / R[k - 2][1] - 1 : NaN, y[3] > y[4] ? (o - y[4]) / (y[3] - y[4]) : NaN];
  return { f: f.map((v) => (Number.isFinite(v) ? v : NaN)), cr, pc, o, band };
}

// Can it be shorted intraday with room to buy back? Series EQ yesterday (BE/T2T cannot be shorted), Rs 5+ (cheaper shorts
// lost), and 3%+ room from the opening price up to the upper circuit (locked there = cannot buy back).
export function shortAllowed({ pc, o, band, eq }) {
  return !!eq && o >= 5 && !(band != null && band !== undefined && pc * (1 + band) / o - 1 < 0.03);
}

// ---- 64 buckets per clue (0 = missing), thresholds from the training rows ----
export function binEdges(col) {
  const v = col.filter((x) => !Number.isNaN(x)); const smp = [];
  for (let j = 0; j < v.length; j += Math.max(1, Math.floor(v.length / 200000))) smp.push(v[j]);
  smp.sort((a, b) => a - b); const th = [];
  for (let q = 1; q < 64; q++) th.push(smp[Math.floor((q / 64) * (smp.length - 1))]);
  return th;
}
export function binOf(th, x) {
  if (Number.isNaN(x)) return 0;
  let lo = 0, hi = th.length; while (lo < hi) { const m = (lo + hi) >> 1; if (x > th[m]) lo = m + 1; else hi = m; }
  return lo + 1;
}
// model = { th: [63 thresholds per clue], base, trees: [[node...]] }; node = [feat, binThreshold, left, right] or [-1, value]
export function predict(model, f) {
  const b = f.map((x, j) => binOf(model.th[j], x));
  let v = model.base;
  for (const t of model.trees) { let n = t[0]; while (n[0] >= 0) n = t[b[n[0]] <= n[1] ? n[2] : n[3]]; v += n[1]; }
  return v;
}
