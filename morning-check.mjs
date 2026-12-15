// MORNING CHECK (Dec 15 2026): on Dec 14 GitHub started the morning jobs ~14 hours late and on Dec 15 not at all, so the
// phone stayed silent and the user did not know whether there was "no buy" or a broken system.
// This runs at ~9:12 am (started by cron-job.org, GitHub timers as backup). If neither AI Desk nor TODAY'S BUY has
// sent today's message, it alerts the phone once: "morning jobs did not run - no picks today, do not buy late".
//   node morning-check.mjs     needs SUPABASE_URL, SUPABASE_SERVICE_KEY, NTFY_TOPIC
import { holidays } from './src/sources.mjs';
import { publishNews } from './src/app-publish.mjs';

const ist = () => new Date(Date.now() + 19800e3);
const today = ist().toISOString().slice(0, 10);
const hhmm = ist().toISOString().slice(11, 16);
const dow = ist().getUTCDay();
const hol = await holidays().catch(() => new Set());
if (dow === 0 || dow === 6 || hol.has(today)) { console.log(`${today} is not a trading day.`); process.exit(0); }
if (hhmm < '09:08') { console.log(`${hhmm}: too early to check (picks go out ~9:05-9:07).`); process.exit(0); }

const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_KEY, topic = process.env.NTFY_TOPIC;
if (!url || !key) { console.log('No Supabase secrets.'); process.exit(1); }
const rows = await (await fetch(`${url}/rest/v1/radar?id=eq.1&select=payload`, { headers: { apikey: key } })).json();
const news = rows?.[0]?.payload?.news ?? {};
const desk = news.aidesk?.date === today && news.aidesk?.sent;
const best = news.best?.date === today && news.best?.sent;
console.log(`${today} ${hhmm} IST: AI Desk sent=${!!desk}, TODAY'S BUY sent=${!!best}, already warned=${news.missed === today}`);
if ((desk && best) || news.missed === today) process.exit(0);

const missing = [!desk && 'AI Desk', !best && "TODAY'S BUY"].filter(Boolean).join(' and ');
const body = `${missing} did not send today's message by ${hhmm} - GitHub did not start the morning job in time. `
  + `No picks from ${desk || best ? 'it' : 'them'} today - do not buy late. The system itself is fine; it runs again tomorrow.`;
console.log(body);
if (topic) await fetch(`https://ntfy.sh/${topic}`, { method: 'POST', body, headers: { Title: `Morning check: ${missing} did not run`, Priority: 'high', Tags: 'warning' } });
await publishNews('missed', today);
