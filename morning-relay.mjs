// MORNING RELAY (Dec 15 2026): GitHub's own timers started the morning jobs ~14 h late on Dec 14 and not at all on
// Dec 15. A job started by ANOTHER job (workflow_dispatch) runs at once, so this relay stays awake and starts them itself:
//   - any start (timers through the evening/night, spread out so at least one fires) sleeps toward 8:38 am IST of the
//     next trading day; a GitHub job may run at most 6 h, so after ~5 h 40 m it starts a fresh copy of itself
//     (a relay chain) and ends.
//   - at 8:38 it starts AI DESK + TODAY'S BUY (live, test=false); they wait inside until ~9:05 as usual.
//   - at 9:12 it runs morning-check.mjs (phone alert if the picks did not go out).
// Only one relay runs at a time (workflow concurrency group). Chains only when the next morning is < 24 h away,
// so it does not sit idle all weekend (Sunday timers start it again).
//   needs GITHUB_TOKEN (actions: write), GITHUB_REPOSITORY; morning-check needs SUPABASE_*/NTFY_TOPIC
import { spawnSync } from 'node:child_process';
import { holidays } from './src/sources.mjs';

const START = 8 * 3600 + 38 * 60, LAST = 9 * 3600 + 3 * 60, CHECK = 9 * 3600 + 12 * 60; // IST seconds of the day
const MAX_SLEEP = (5 * 60 + 40) * 60e3; // stay under GitHub's 6 h job limit
const DRY = process.env.RELAY_DRY === '1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const istNow = () => new Date(Date.now() + 19800e3);
const isoOf = (d) => d.toISOString().slice(0, 10);
const log = (...a) => console.log(istNow().toISOString().slice(0, 19).replace('T', ' '), 'IST', ...a);
const hol = await holidays().catch(() => { log('holiday list not read - treating every weekday as a trading day'); return new Set(); });
const trading = (iso) => { const d = new Date(iso + 'T00:00:00Z').getUTCDay(); return d !== 0 && d !== 6 && !hol.has(iso); };
const istMs = (iso, secs) => Date.parse(iso + 'T00:00:00Z') + secs * 1000 - 19800e3; // real time (ms) of IST iso + secs

async function dispatch(workflow, inputs) {
  const repo = process.env.GITHUB_REPOSITORY, token = process.env.GITHUB_TOKEN;
  if (DRY || !repo || !token) { log(`(dry) would start ${workflow}`, inputs ?? ''); return true; }
  for (let i = 0; i < 5; i++) {
    const res = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: 'main', ...(inputs ? { inputs } : {}) }),
    }).catch((e) => ({ ok: false, status: e.message }));
    if (res.ok) { log(`started ${workflow}`); return true; }
    log(`start ${workflow} failed (${res.status}), retrying`); await sleep(15e3);
  }
  return false;
}

// the next morning to serve: today if we are before the last useful start, else the next trading day
let day = isoOf(istNow());
const nowSecs = () => { const n = istNow(); return n.getUTCHours() * 3600 + n.getUTCMinutes() * 60 + n.getUTCSeconds(); };
if (!trading(day) || nowSecs() > LAST) { let d = new Date(day + 'T00:00:00Z'); do d = new Date(+d + 864e5); while (!trading(isoOf(d))); day = isoOf(d); }
const target = istMs(day, START), wait = target - Date.now();
log(`next morning: ${day}, starting the jobs in ${(Math.max(0, wait) / 3600e3).toFixed(2)} h`);

if (wait > 24 * 3600e3) { log('more than a day away - stopping; the timers start the relay again nearer the time'); process.exit(0); }
if (wait > MAX_SLEEP) {
  await sleep(MAX_SLEEP);
  log('handing over to a fresh relay (6 h job limit)');
  process.exit((await dispatch('morning-relay.yml')) ? 0 : 1);
}
if (wait > 0) await sleep(wait);

const live = { test: 'false' }; // without it the morning jobs run in TEST mode
const ok = [await dispatch('ai-desk.yml', live), await dispatch('best-pick.yml', live)];
const checkWait = istMs(day, CHECK) - Date.now();
if (checkWait > 0) await sleep(checkWait);
log('running the morning check');
if (!DRY) spawnSync(process.execPath, ['morning-check.mjs'], { stdio: 'inherit', env: process.env });
process.exit(ok.every(Boolean) ? 0 : 1);
