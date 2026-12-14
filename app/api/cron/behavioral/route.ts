import { NextRequest, NextResponse, after } from 'next/server';
import { enqueueBehavioralJob, enqueueBulkActivityUsers, runBehavioralWorkerOnce } from '@/features/email/behavioral-worker';
import { isCronAuthorized, cronUnauthorized } from '../_guard';

export const runtime = 'nodejs';
export const maxDuration = 300;

/** Autonomous trigger: the Cloudflare jobs worker fires the behavioral
 *  jobs every 15 minutes (primary path, deployed); this route is the
 *  daily backstop (Vercel Hobby rejects sub-daily crons) and drains a
 *  bounded batch per hit. Queue the recent-activity scan every run, the
 *  all-users incremental sweep every 30 minutes and the AI scan hourly.
 *  No staff action is needed at any point. */
export async function GET(request: NextRequest) {
  if (!isCronAuthorized(request)) return cronUnauthorized();
  const now = new Date();
  const tenMin = Math.floor(now.getTime() / 600_000);
  await enqueueBehavioralJob('recent_scan', {}, { dedupeKey: `sweep:recent:auto:${tenMin}` }).catch(() => null);
  const halfHour = Math.floor(now.getTime() / (30 * 60_000));
  await enqueueBehavioralJob('sweep_all_users', {}, { dedupeKey: `sweep:all:auto:${halfHour}` }).catch(() => null);
  const hourB = Math.floor(now.getTime() / 3600_000);
  await enqueueBehavioralJob('ai_scan', {}, { dedupeKey: `sweep:ai:auto:${hourB}` }).catch(() => null);
  /* Bulk check: every account with >=3 unanalyzed activities since its
     last AI scan gets its own debounced analysis job — the loop over
     every active user, driven from here and from the in-process worker. */
  const bulkQueued = await enqueueBulkActivityUsers(25).catch(() => 0);
  /* Drain + tips run AFTER the response: a synchronous drain of 25 jobs
     (each allowed a full AI budget) outlives serverless function limits
     and the hit never answers. Responding instantly and draining in
     after() keeps every fire fast; whatever a truncated pass leaves
     queued is picked up by the next fire — jobs are durable rows. */
  const drain = async () => {
    await runBehavioralWorkerOnce({ limit: 25 }).catch(() => null);
    const { runAutoTipsSweep } = await import('@/features/users/tips');
    await runAutoTipsSweep().catch(() => null);
  };
  try {
    after(drain);
  } catch {
    void drain();
  }
  return NextResponse.json({ timestamp: now.toISOString(), queued: true, bulkQueued });
}

export async function POST(request: NextRequest) {
  return GET(request);
}
