// Platform-independent behavioral email worker (no Vercel Cron needed).
// Runs anywhere Node runs: a VPS, Docker, Kubernetes, a home server, or a
// local machine. It polls the app's own job gate every BEHAVIORAL_POLL_MS
// (default 5 min); due jobs claim themselves in the job_runs table, so two
// workers never double-send (one-time caps also apply per user).
//
// Usage:  npm run worker:behavioral          (loops forever)
//         npm run worker:behavioral:once      (one pass, then exits)
// Env:    DATABASE_URL (required), OPENROUTER_API_KEY (optional, enables AI),
//         BEHAVIORAL_POLL_MS, BEHAVIORAL_MAX_RUN_MS (default 55 min cap).
//
// NOTE: the sweep logic lives in TypeScript (Next.js app). This script
// calls the deployed API instead of importing app code, so it works on any
// host that can reach the API. Set API_BASE_URL and CRON_SECRET, or point
// at localhost when the API runs beside it.
const base = (process.env.API_BASE_URL || process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000').replace(/\/$/, '');
const secret = process.env.CRON_SECRET || '';
const pollMs = Number(process.env.BEHAVIORAL_POLL_MS || 5 * 60_000);
const maxRunMs = Number(process.env.BEHAVIORAL_MAX_RUN_MS || 55 * 60_000);
const once = process.argv.includes('--once');

async function hit(path) {
  const res = await fetch(`${base}${path}`, {
    headers: secret ? { authorization: `Bearer ${secret}` } : {},
    signal: AbortSignal.timeout(Math.max(pollMs, maxRunMs)),
  });
  const text = await res.text();
  console.log(new Date().toISOString(), path, res.status, text.slice(0, 300));
  return res.ok;
}

async function pass() {
  await hit('/api/cron/behavioral').catch((e) => console.error('behavioral failed', e?.message || e));
  await hit('/api/cron').catch((e) => console.error('daily cron failed', e?.message || e));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
console.log(`behavioral worker starting: base=${base} poll=${pollMs}ms once=${once}`);
let stop = false;
process.on('SIGINT', () => { stop = true; });
process.on('SIGTERM', () => { stop = true; });
do {
  const t0 = Date.now();
  await pass();
  if (once || stop) break;
  await sleep(Math.max(1000, pollMs - (Date.now() - t0)));
} while (!stop);
console.log('behavioral worker stopped cleanly');
