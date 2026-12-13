import { NextRequest, NextResponse } from 'next/server';
import { enqueueBehavioralJob, runBehavioralWorkerOnce } from '@/features/email/behavioral-worker';
import { isCronAuthorized, cronUnauthorized } from '../_guard';

export const runtime = 'nodejs';
export const maxDuration = 300;

/** Hourly trigger (any scheduler works): queue the recent-activity scan
 *  every hour and the all-users incremental sweep every 3 hours, then drain
 *  a bounded batch. The durable queue + worker loop do the rest. */
export async function GET(request: NextRequest) {
  if (!isCronAuthorized(request)) return cronUnauthorized();
  const now = new Date();
  const hourBucket = now.toISOString().slice(0, 13);
  await enqueueBehavioralJob('recent_scan', {}, { dedupeKey: `sweep:recent:auto:${hourBucket}` }).catch(() => null);
  if (now.getUTCHours() % 3 === 0) {
    const bucket3 = Math.floor(now.getTime() / (3 * 3600_000));
    await enqueueBehavioralJob('sweep_all_users', { offset: 0 }, { dedupeKey: `sweep:all:0:${bucket3}` }).catch(() => null);
  }
  const stats = await runBehavioralWorkerOnce({ limit: 25 }).catch(() => null);
  return NextResponse.json({ timestamp: now.toISOString(), queued: true, ...stats });
}

export async function POST(request: NextRequest) {
  return GET(request);
}
