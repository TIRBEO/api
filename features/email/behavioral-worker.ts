/**
 * Engine 02 background worker — platform-independent processing.
 *
 * Work sits in the `behavioral_jobs` table (persistent, survives restarts
 * and deploys). Anything can drive it:
 *   - `startBehavioralWorker()` — in-process loop for self-hosted servers;
 *   - the hourly cron route — one bounded pass on serverless (Vercel);
 *   - `runBehavioralWorkerOnce()` — request-path `after()` immediacy.
 * Claims are lease-based (`lockedBy`/`lockedAt`), stale leases are
 * recovered, failures retry with exponential backoff up to maxAttempts,
 * and shutdown stops claiming new work while letting the current job end.
 */
import crypto from 'node:crypto';
import { after } from 'next/server';
import { prisma } from '@/infrastructure/db/prisma';
import { findBulkActivityUsers, runBehavioralBrainForEmail } from './behavioral-email';
import { isRateLimitedError, rateLimitRetryMs } from './email-ai';

export type BehavioralJobKind = 'analyze_email' | 'analyze_user' | 'sweep_scan' | 'recent_scan' | 'ai_scan' | 'sweep_all_users';

/** Queue tables create themselves (once per process), same pattern as
    job-gate's job_runs. A fresh host with no migration run still works;
    a failed create clears the memo so the next call retries. */
let tablesReady: Promise<void> | null = null;
async function ensureBehavioralTables(): Promise<void> {
  if (!tablesReady) {
    tablesReady = (async () => {
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS "public"."behavioral_jobs" (
          "id" TEXT NOT NULL DEFAULT (gen_random_uuid())::text,
          "kind" TEXT NOT NULL,
          "dedupe_key" TEXT,
          "payload" JSONB NOT NULL DEFAULT '{}',
          "status" TEXT NOT NULL DEFAULT 'queued',
          "attempts" INTEGER NOT NULL DEFAULT 0,
          "max_attempts" INTEGER NOT NULL DEFAULT 5,
          "available_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          "locked_by" TEXT,
          "locked_at" TIMESTAMPTZ,
          "last_error" TEXT,
          "processed_at" TIMESTAMPTZ,
          "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          CONSTRAINT "behavioral_jobs_pkey" PRIMARY KEY ("id")
        )`);
      await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "behavioral_jobs_dedupe_key_key" ON "public"."behavioral_jobs"("dedupe_key")`);
      await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "idx_behavioral_jobs_due" ON "public"."behavioral_jobs"("status", "available_at")`);
      await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "idx_behavioral_jobs_kind" ON "public"."behavioral_jobs"("kind", "status")`);
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS "public"."behavioral_issues" (
          "id" TEXT NOT NULL DEFAULT (gen_random_uuid())::text,
          "issue_key" TEXT NOT NULL,
          "user_id" TEXT,
          "email" TEXT NOT NULL,
          "rule_id" TEXT NOT NULL,
          "status" TEXT NOT NULL DEFAULT 'open',
          "signals" JSONB NOT NULL DEFAULT '{}',
          "count" INTEGER NOT NULL DEFAULT 0,
          "first_seen_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          "last_seen_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          "notified_at" TIMESTAMPTZ,
          "resolved_at" TIMESTAMPTZ,
          "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          CONSTRAINT "behavioral_issues_pkey" PRIMARY KEY ("id")
        )`);
      await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "behavioral_issues_issue_key_key" ON "public"."behavioral_issues"("issue_key")`);
      await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "idx_behavioral_issues_status" ON "public"."behavioral_issues"("status", "last_seen_at")`);
      await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "idx_behavioral_issues_user" ON "public"."behavioral_issues"("user_id")`);
    })().catch(() => { tablesReady = null; });
  }
  await tablesReady;
}

const STALE_MS = 10 * 60_000;
const DEFAULT_MAX_ATTEMPTS = 5;

export function behavioralBackoffMs(attempt: number, err?: unknown): number {
  // Rate limit: same job again after 5 min, then 10 min (user asked).
  if (err !== undefined && isRateLimitedError(err)) return rateLimitRetryMs(attempt);
  const step = Math.min(Math.max(attempt, 1), 10);
  return Math.min(3_600_000, 30_000 * 2 ** (step - 1));
}

export function behavioralIssueKey(email: string, ruleId: string): string {
  return `${email.trim().toLowerCase()}:${ruleId}`;
}

export async function enqueueBehavioralJob(
  kind: BehavioralJobKind,
  payload: Record<string, unknown>,
  opts: { dedupeKey?: string; delayMs?: number; maxAttempts?: number; debounceMs?: number } = {},
): Promise<string | null> {
  try {
    await ensureBehavioralTables();
    if (opts.dedupeKey) {
      const active = await prisma.behavioralJob.findFirst({
        where: { dedupeKey: opts.dedupeKey, status: { in: ['queued', 'running'] } },
        select: { id: true, createdAt: true, status: true },
      });
      if (active) {
        // Burst debounce: each new activity pushes the check out a little
        // (capped at 15 minutes from first queueing) so one burst = one
        // analysis, not one per keystroke.
        if (opts.debounceMs && active.status === 'queued') {
          const capAt = new Date(active.createdAt.getTime() + 15 * 60_000);
          const next = new Date(Math.min(Date.now() + opts.debounceMs, capAt.getTime()));
          await prisma.behavioralJob
            .update({ where: { id: active.id }, data: { availableAt: next } })
            .catch(() => {});
        }
        return active.id;
      }
    }
    const row = await prisma.behavioralJob.create({
      data: {
        kind,
        dedupeKey: opts.dedupeKey ?? null,
        payload: payload as never,
        availableAt: new Date(Date.now() + (opts.delayMs ?? 0)),
        maxAttempts: opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      },
      select: { id: true },
    });
    return row.id;
  } catch {
    return null; // queue is best-effort at enqueue time; hooks also evaluate directly
  }
}

/**
 * Burst trigger (fast path): any new activity from a signed-in user
 * counts. After a small burst (3 activities inside the memory window)
 * the account gets its own analysis job, debounced ~2 minutes after the
 * last tap (capped at 15) so a burst becomes one check of everything
 * accumulated. The per-user memory gate keeps this cheap on hot write
 * paths; `enqueueBulkActivityUsers` below is the durable half — it
 * re-derives the same threshold from the database every pass, so a
 * restart, a cold start, or a spread-out day still ends in a check.
 */
const burstSeen = new Map<string, { count: number; at: number }>();
const BURST_BLOCK = 3;
const BURST_MEMORY_MS = 10 * 60_000;

export function noteUserActivity(userId: string, email?: string | null): void {
  if (!userId) return;
  const now = Date.now();
  const entry = burstSeen.get(userId);
  const next = entry && now - entry.at < BURST_MEMORY_MS
    ? { count: entry.count + 1, at: now }
    : { count: 1, at: now };
  burstSeen.set(userId, next);
  if (burstSeen.size > 5000) burstSeen.clear();
  if (next.count < BURST_BLOCK) return;
  burstSeen.delete(userId);
  scheduleBehavioralJob('analyze_user', { userId, email: email || undefined }, { dedupeKey: `analyze:user:${userId}` });
}

/**
 * The restart-proof half of the burst trigger: every loop pass (and every
 * cron hit) asks the database which accounts have accumulated a bulk of
 * unanalyzed activities and queues their analysis, debounced so one
 * burst of taps becomes one check of the whole accumulated picture.
 * Returns how many users were queued. Never throws.
 */
export async function enqueueBulkActivityUsers(cap = 25): Promise<number> {
  try {
    const users = await findBulkActivityUsers(cap);
    let queued = 0;
    for (const u of users) {
      const id = await enqueueBehavioralJob(
        'analyze_user',
        { userId: u.userId },
        { dedupeKey: `analyze:user:${u.userId}`, delayMs: 120_000, debounceMs: 120_000 },
      ).catch(() => null);
      if (id) queued += 1;
    }
    return queued;
  } catch {
    return 0;
  }
}

/**
 * Event-path entry point: persist the job first (durable), then give it one
 * bounded processing pass after the response so alerts still feel instant.
 * On a long-lived server the background loop drains the rest.
 */
export function scheduleBehavioralJob(
  kind: BehavioralJobKind,
  payload: Record<string, unknown>,
  opts: { dedupeKey?: string; delayMs?: number; debounceMs?: number } = {},
): void {
  // Event jobs wait for a short quiet window: one burst of activities
  // becomes one analysis of the accumulated picture, not a mail per tap.
  const analyze = kind === 'analyze_email' || kind === 'analyze_user';
  const merged = {
    delayMs: opts.delayMs ?? (analyze ? 120_000 : 0),
    debounceMs: opts.debounceMs ?? (analyze ? 120_000 : 0),
    dedupeKey: opts.dedupeKey,
  };
  void (async () => {
    await enqueueBehavioralJob(kind, payload, merged);
    try {
      after(async () => {
        await runBehavioralWorkerOnce({ limit: 3 }).catch(() => {});
      });
    } catch {
      void runBehavioralWorkerOnce({ limit: 3 }).catch(() => {});
    }
  })();
}

async function recoverStaleJobs(now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - STALE_MS);
  const res = await prisma.behavioralJob
    .updateMany({
      where: { status: 'running', lockedAt: { lt: cutoff } },
      data: { status: 'queued', lockedBy: null, lockedAt: null, availableAt: now },
    })
    .catch(() => null);
  return res?.count ?? 0;
}

async function claimNextJob(workerId: string) {
  const candidate = await prisma.behavioralJob.findFirst({
    where: { status: 'queued', availableAt: { lte: new Date() } },
    orderBy: { availableAt: 'asc' },
  });
  if (!candidate) return null;
  const claimed = await prisma.behavioralJob.updateMany({
    where: { id: candidate.id, status: 'queued' },
    data: { status: 'running', lockedBy: workerId, lockedAt: new Date() },
  });
  if (claimed.count !== 1) return null; // another worker took it first
  return prisma.behavioralJob.findUnique({ where: { id: candidate.id } });
}

async function processJob(job: { kind: string; payload: unknown }): Promise<void> {
  const payload = (job.payload && typeof job.payload === 'object' ? job.payload : {}) as Record<string, any>;
  if (job.kind === 'analyze_email' || job.kind === 'analyze_user') {
    let email: string | null = typeof payload.email === 'string' ? payload.email : null;
    if (!email && typeof payload.userId === 'string') {
      const u = await prisma.user.findUnique({ where: { id: payload.userId }, select: { email: true } }).catch(() => null);
      email = u?.email ?? null;
    }
    if (!email) return;
    await runBehavioralBrainForEmail(email);
    return;
  }
  if (job.kind === 'sweep_scan' || job.kind === 'recent_scan') {
    const { runIncompleteJourneySweep, runRecentActivitySweep, runAiBehavioralScan, revisitOpenIssues } = await import('./behavioral-email');
    await runRecentActivitySweep(50);
    await runIncompleteJourneySweep(50);
    await runAiBehavioralScan().catch((e) => { if (isRateLimitedError(e)) throw e; return null; });
    await revisitOpenIssues(25).catch((e) => { if (isRateLimitedError(e)) throw e; return null; });
    return;
  }
  if (job.kind === 'sweep_all_users') {
    /* Every user, on a loop, with no trigger from staff and no need for the
       user to do something first. One page of accounts becomes one queued
       analysis each. A saved cursor walks the whole table; when the last
       page is done the cursor goes back to zero, so the next pass starts
       again from the top. */
    const CURSOR_KEY = 'behavioral.sweep_cursor';
    const saved = await prisma.appConfig.findUnique({ where: { key: CURSOR_KEY } }).catch(() => null);
    const offset = Number(payload.offset ?? (saved?.value as any) ?? 0) || 0;
    const users = await prisma.user.findMany({
      where: { status: 'active' },
      orderBy: { id: 'asc' },
      skip: offset,
      take: 100,
      select: { id: true, email: true },
    });
    for (const u of users as any[]) {
      await enqueueBehavioralJob('analyze_user', { userId: u.id, email: u.email }, { dedupeKey: `analyze:user:${u.id}` }).catch(() => null);
    }
    const next = users.length === 100 ? offset + 100 : 0;
    await prisma.appConfig
      .upsert({ where: { key: CURSOR_KEY }, create: { key: CURSOR_KEY, value: next as never }, update: { value: next as never } })
      .catch(() => {});
    if (next > 0) {
      await enqueueBehavioralJob('sweep_all_users', { offset: next }, { dedupeKey: `sweep:all:${next}` }).catch(() => null);
    }
    return;
  }
  if (job.kind === 'ai_scan') {
    const { runAiBehavioralScan } = await import('./behavioral-email');
    await runAiBehavioralScan();
    return;
  }
  throw new Error(`Unknown behavioral job kind: ${job.kind}`);
}

export interface WorkerRunStats {
  recovered: number;
  processed: number;
  succeeded: number;
  failed: number;
  dead: number;
}

export async function runBehavioralWorkerOnce(
  opts: { workerId?: string; limit?: number } = {},
): Promise<WorkerRunStats> {
  const workerId = opts.workerId || `worker-${crypto.randomUUID().slice(0, 8)}`;
  const limit = Math.min(Math.max(opts.limit ?? 10, 1), 100);
  const stats: WorkerRunStats = { recovered: 0, processed: 0, succeeded: 0, failed: 0, dead: 0 };
  try {
    await ensureBehavioralTables();
    stats.recovered = await recoverStaleJobs(new Date());
    // Legacy sends write their ledger row before the provider answers; one
    // left 'pending' for 15+ minutes met a hung call or a dead process.
    // Mark it failed so caps stop counting a mail nobody received.
    await prisma.email_jobs
      .updateMany({
        where: { status: 'pending', createdAt: { lt: new Date(Date.now() - 15 * 60_000) } },
        data: { status: 'failed', lastError: 'stuck_pending_recovered' },
      })
      .catch(() => {});
    /* Claim a batch first (claims stay atomic), then run up to 3 jobs at
       once: an analysis is mostly AI-network wait, so serial draining
       made a cron pass take minutes for a handful of accounts. */
    const claimed: any[] = [];
    for (let i = 0; i < limit; i += 1) {
      const job = await claimNextJob(workerId).catch(() => null);
      if (!job) break;
      claimed.push(job);
    }
    const CONCURRENCY = 3;
    const runOne = async (job: any) => {
      stats.processed += 1;
      try {
        await processJob(job);
        await prisma.behavioralJob.update({
          where: { id: job.id },
          data: { status: 'succeeded', processedAt: new Date(), lockedBy: null, lockedAt: null, dedupeKey: null, lastError: null },
        });
        stats.succeeded += 1;
      } catch (err: any) {
        const attempts = (job.attempts ?? 0) + 1;
        const dead = attempts >= (job.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
        await prisma.behavioralJob
          .update({
            where: { id: job.id },
            data: {
              attempts,
              status: dead ? 'dead' : 'queued',
              availableAt: new Date(Date.now() + behavioralBackoffMs(attempts, err)),
              lockedBy: null,
              lockedAt: null,
              dedupeKey: dead ? null : job.dedupeKey,
              processedAt: dead ? new Date() : null,
              lastError: String(err?.message || err).slice(0, 500),
            },
          })
          .catch(() => {});
        if (dead) stats.dead += 1;
        else stats.failed += 1;
      }
    };
    for (let i = 0; i < claimed.length; i += CONCURRENCY) {
      await Promise.all(claimed.slice(i, i + CONCURRENCY).map((j) => runOne(j)));
    }
  } catch { /* worker health is best-effort; the next pass recovers */ }
  return stats;
}

let activeTimer: ReturnType<typeof setInterval> | null = null;
let looping = false;
let lastRecentScanAt = 0;
let lastAiScanAt = 0;
let lastAllUsersScanAt = 0;
let lastBulkAt = 0;

/** Start the in-process loop (self-hosted). Returns a stop function. */
export function startBehavioralWorker(intervalMs = 5_000): { stop: () => void } {
  if (activeTimer) return { stop: () => stopBehavioralWorker() };
  const tick = async () => {
    if (looping) return;
    looping = true;
    try {
      const now = Date.now();
      if (now - lastRecentScanAt >= 120_000) {
        lastRecentScanAt = now;
        await enqueueBehavioralJob('recent_scan', {}, { dedupeKey: `sweep:recent:auto:${Math.floor(now / 120_000)}` }).catch(() => null);
      }
      if (now - lastAllUsersScanAt >= 30 * 60_000) {
        lastAllUsersScanAt = now;
        const bucket = Math.floor(now / (30 * 60_000));
        await enqueueBehavioralJob('sweep_all_users', {}, { dedupeKey: `sweep:all:auto:${bucket}` }).catch(() => null);
      }
      if (now - lastAiScanAt >= 60 * 60_000) {
        lastAiScanAt = now;
        await enqueueBehavioralJob('ai_scan', {}, { dedupeKey: `sweep:ai:auto:${Math.floor(now / 3600_000)}` }).catch(() => null);
      }
      /* Every pass: accounts whose activities have piled up since their
         last check get queued — the loop over every active user. */
      if (now - lastBulkAt >= 120_000) {
        lastBulkAt = now;
        await enqueueBulkActivityUsers(25).catch(() => 0);
      }
      await runBehavioralWorkerOnce({ limit: 25 });
    } finally {
      looping = false;
    }
  };
  activeTimer = setInterval(() => { void tick(); }, intervalMs);
  if (typeof activeTimer.unref === 'function') activeTimer.unref();
  void tick();
  const onSignal = () => stopBehavioralWorker();
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  console.log('[BEHAVIORAL WORKER] started (queue-driven, platform-independent)');
  return { stop: () => stopBehavioralWorker() };
}

export function stopBehavioralWorker(): void {
  if (activeTimer) {
    clearInterval(activeTimer);
    activeTimer = null;
  }
}
