import { prisma } from '@/infrastructure/db/prisma';
import { isEmailPaused } from '@/features/email/emailPrefs';
import { normalizeNotificationPrefs } from '@/features/notifications/notifications';
import {
  attentionPanel,
  cardItem,
  emptyNote,
  listGroup,
  listPlate,
  listRow,
  moreRow,
} from '@/features/email/email-fragments';

/** Delete notifications older than 30 days. Runs on startup + hourly. */
export async function cleanupOldNotifications(olderThanDays = 30) {
  const cutoff = new Date(Date.now() - olderThanDays * 86400000);
  const result = await prisma.notification.deleteMany({ where: { createdAt: { lt: cutoff } } });
  if (result.count > 0) console.log(`[CLEANUP] Deleted ${result.count} old notifications (>${olderThanDays} days)`);
  return result.count;
}

/** Start periodic notification cleanup — every hour. */
let cleanupTimer: ReturnType<typeof setTimeout> | null = null;
export function startPeriodicCleanup() {
  if (cleanupTimer) return;
  // Run once on startup after 30s, then every hour via setTimeout recursion
  setTimeout(() => { cleanupOldNotifications().catch(() => {}); }, 30_000);
  function scheduleCleanup() {
    cleanupTimer = setTimeout(() => {
      cleanupOldNotifications().catch(() => {});
      scheduleCleanup();
    }, 3_600_000);
  }
  scheduleCleanup();
  console.log('[CLEANUP] Periodic notification cleanup started (hourly)');

  // Permanent deletion of soft-deleted accounts (daily)
  setTimeout(() => {
    import('@/jobs/jobs-permanent-deletion').then(m => m.permanentDeletionJob().catch(() => {}));
  }, 60_000);
  function scheduleDeletion() {
    setTimeout(() => {
      import('@/jobs/jobs-permanent-deletion').then(m => m.permanentDeletionJob().catch(() => {}));
      scheduleDeletion();
    }, 86_400_000); // 24 hours
  }
  scheduleDeletion();
  console.log('[PERMANENT-DELETION] Daily permanent deletion job started');
}

/**
 * The periodic account recap — the only recurring mail Tirbeo sends.
 *
 * There used to be two: a digest of unread notifications and a separate activity
 * summary, each on its own cadence, so someone who turned both on got two
 * overlapping mails about the same week. There is one now, and it lists what the
 * account actually did — grouped the way the activity chart in the settings app
 * groups it — on the rhythm the person chose.
 */
type RecapChoice = {
  summaryEnabled: boolean;
  summaryFrequency: string;
  lastSummarySentAt: string | null;
  /** When the person last chose the cadence. The window is measured from
      whichever of this and the last send is later, so changing from weekly to
      daily starts a fresh day rather than finishing the week they left. */
  summaryChosenAt: string | null;
  mailBlocked: boolean;
};

/** Cadence → minimum interval (ms) between sends. */
export function frequencyToMs(freq: string | null | undefined): number {
  return freq === 'weekly' ? 7 * 86400000 : freq === 'monthly' ? 30 * 86400000 : 86400000;
}

/** Whether enough time has passed since the last send for the given cadence. */
export function isCadenceDue(lastSentAt: string | Date | null | undefined, now: Date, freqMs: number): boolean {
  const last = lastSentAt ? new Date(lastSentAt).getTime() : 0;
  return now.getTime() - last >= freqMs;
}

const obj = (raw: unknown): Record<string, any> =>
  raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, any>) : {};

const SUMMARY_FREQUENCIES = ['daily', 'weekly', 'monthly'];

/**
 * One person's recap choice, read out of `user_preferences.notif` — now the
 * only store for notification preferences.
 *
 * `off` wins: an explicit `false` on the mail switch, an unsubscribed map, or a
 * pause all hold the letter. Opting in has to be an explicit `true`, so a
 * column default or a missing field is never a subscription. The send clock
 * lives in the same object and this job is its only writer.
 */
/** Exported for the tests: this is the whole decision the sweep makes about one
    account, and it is worth pinning without mailing anybody to prove it. */
export function recapChoice(notifRaw: unknown): RecapChoice {
  const notif = obj(notifRaw);
  const raw = notif.summaryFrequency;
  // The unsubscribe map is an object keyed by category; the older literal `true`
  // is still honoured because a store that once held it must keep holding a no.
  const unsubscribedAll = notif.unsubscribed === true || obj(notif.unsubscribed).all === true;
  return {
    summaryEnabled: notif.summaryEnabled === true,
    summaryFrequency: SUMMARY_FREQUENCIES.includes(raw) ? raw : 'weekly',
    lastSummarySentAt: notif.lastSummarySentAt ?? null,
    summaryChosenAt: typeof notif.summaryChosenAt === 'string' ? notif.summaryChosenAt : null,
    /* A paused account is not due for a recap, and saying so here is what saves
       the letter rather than losing it: the mailer answers a suppressed send
       with a plain "success", so a sweep that mailed into a pause would move the
       send clock forward on a mail nobody got — and the person who paused for a
       week would come back to nothing. Held back at the sweep instead, the clock
       stays where it was and the recap arrives when the pause lapses. */
    mailBlocked: notif.email === false
      || unsubscribedAll
      || isEmailPaused(notif),
  };
}

/**
 * Move the send clock forward, but only if it still says what this run read.
 * Cron, the per-request kick and the in-process timer can all be sweeping the
 * same account in the same minute; without this, each of them sees "due" and
 * each of them posts.
 */
async function claimSummarySlot(userId: string, expected: string | null, value: string | null): Promise<boolean> {
  try {
    return await prisma.$transaction(async (tx) => {
      const row = await tx.userPreferences.findUnique({ where: { userId }, select: { notif: true } });
      const current = obj(row?.notif).lastSummarySentAt ?? null;
      if (current !== expected) return false;
      const next = { ...obj(row?.notif), lastSummarySentAt: value };
      await tx.userPreferences.upsert({
        where: { userId },
        create: { userId, notif: next as any },
        update: { notif: next as any },
      });
      return true;
    });
  } catch (err: any) {
    console.error('[RECAP CLAIM]', err?.message || err);
    return false;
  }
}

/**
 * Send one period's recap, having claimed the slot first, and hand the claim
 * back if the mail fails — so a provider hiccup costs a late recap rather than
 * a silently skipped one.
 */
async function sendOnceClaimed(
  userId: string,
  from: string | null,
  now: Date,
  work: () => Promise<boolean>,
): Promise<boolean> {
  const stamp = now.toISOString();
  if (!(await claimSummarySlot(userId, from, stamp))) return false;
  let sent = false;
  try {
    sent = await work();
  } catch (err: any) {
    console.error('[RECAP SEND]', err?.message || err);
  }
  if (!sent) await claimSummarySlot(userId, stamp, from);
  return sent;
}

/** One pass over every account that asked for a recap and is due for one. */
export async function sendAccountSummaries() {
  try {
    // Notification preferences live only in `user_preferences.notif`.
    const candidates = await prisma.$queryRaw<{ userId: string }[]>`
      SELECT "user_id" AS "userId" FROM "public"."user_preferences"
        WHERE ("notif" ->> 'prefsVersion') IS NULL
           OR COALESCE("notif" ->> 'summaryEnabled', '') = 'true'
      LIMIT 5000`;
    if (!candidates.length) return;

    const rows = await prisma.user.findMany({
      where: { id: { in: candidates.map((c) => c.userId) } },
      select: {
        id: true,
        status: true,
        emails: { where: { isDefault: true }, select: { address: true }, take: 1 },
        preferences: { select: { notif: true } },
      },
    });

    const now = new Date();
    for (const row of rows) {
      if (row.status !== 'active' || !row.emails?.[0]?.address) continue;
      const choice = recapChoice(normalizeNotificationPrefs(obj(row.preferences?.notif)));
      if (!choice.summaryEnabled || choice.mailBlocked) continue;
      const periodMs = frequencyToMs(choice.summaryFrequency);
      /* The window opens at whichever came later — the last mail that went out,
         or the moment this person chose the cadence. Switching weekly → daily
         on a Tuesday therefore does not owe them the rest of a week they no
         longer asked for: the first daily recap covers Tuesday onward, and
         changing one's mind again mid-window restarts the clock on the new
         cadence rather than finishing the old one. */
      const anchorMs = Math.max(
        choice.lastSummarySentAt ? new Date(choice.lastSummarySentAt).getTime() : 0,
        choice.summaryChosenAt ? new Date(choice.summaryChosenAt).getTime() : 0,
      );
      const anchor = anchorMs ? new Date(anchorMs) : null;
      if (!isCadenceDue(anchor, now, periodMs)) continue;
      const since = anchor
        ? new Date(Math.max(anchor.getTime(), now.getTime() - periodMs))
        : new Date(now.getTime() - periodMs);
      await sendOnceClaimed(row.id, choice.lastSummarySentAt, now, () => sendAccountRecap(row.id, since, now));
    }
  } catch (err: any) {
    console.error('[RECAP] Error:', err?.message);
  }
}

const esc = (s: string) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c));

const ACTION_LABELS: Record<string, string> = {
  login_success: 'Successful sign-ins',
  login_failed: 'Failed sign-in attempts',
  logout: 'Sign-outs',
  password_change: 'Password changes',
  password_changed: 'Password changes',
  twofactor: '2FA changes',
  passkey: 'Passkey usage',
  device_seen: 'New devices seen',
  recovery_email: 'Recovery email changes',
  phone: 'Phone changes',
  profile_update: 'Profile updates',
  avatar_update: 'Photo updates',
  oauth_connect: 'Accounts connected',
  oauth_disconnect: 'Accounts disconnected',
  apikey_create: 'API keys created',
  apikey_delete: 'API keys removed',
  ticket_create: 'Support tickets opened',
  form_submit: 'Forms submitted',
  export: 'Data exports',
};

function labelFor(action: string): string {
  const lower = action.toLowerCase();
  for (const key of Object.keys(ACTION_LABELS)) {
    if (lower.includes(key.split('_')[0]) && lower.includes(key.split('_').pop()!)) return ACTION_LABELS[key];
  }
  return action.replace(/[_.]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

/** The five groups the activity chart draws, in the order it draws them. */
const SUMMARY_GROUPS = ['signin', 'security', 'account', 'content', 'other'] as const;
type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

const GROUP_LABELS: Record<SummaryGroup, string> = {
  signin: 'Sign-ins',
  security: 'Security',
  account: 'Account',
  content: 'Content',
  other: 'Other',
};

/**
 * Which group a recorded row belongs to — the same rule the settings app's
 * activity chart uses, matched on the kind's content rather than a fixed list,
 * so a kind the server starts writing tomorrow still lands somewhere sensible
 * instead of vanishing from the counts.
 */
const SIGN_IN_METHODS = new Set(['password', 'google', 'github', 'discord', 'magic', 'otp', 'passkey']);

function groupFor(kind: string): SummaryGroup {
  const k = String(kind || '').toLowerCase();
  if (SIGN_IN_METHODS.has(k)) return 'signin';
  if (k.includes('login') || k.includes('logout') || k.includes('sign')) return 'signin';
  if (
    k.startsWith('security.') || k.includes('password') || k.includes('2fa') || k.includes('totp')
    || k.includes('passkey') || k.includes('backup_code') || k.includes('recovery') || k.includes('merge')
  ) return 'security';
  if (k.startsWith('form.') || k.startsWith('content.') || k.startsWith('application.') || k.startsWith('ai.')) return 'content';
  if (
    k.startsWith('profile.') || k.startsWith('user.') || k.startsWith('settings') || k.startsWith('preference')
    || k.startsWith('notification') || k.startsWith('consent') || k.startsWith('theme') || k.startsWith('language')
  ) return 'account';
  return 'other';
}

/** One line of the recap: what happened, when, and where it came from. */
function recapLine(title: string, at: Date, note?: string | null): string {
  const when = at.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return listRow(esc(title), `${esc(when)}${note ? ` · ${esc(note)}` : ''}`);
}

/** Build & send one account recap. Returns true only when the mail went out. */
export async function sendAccountRecap(userId: string, since: Date, until: Date): Promise<boolean> {
  try {
    const [events, logins] = await Promise.all([
      prisma.activityEvent.findMany({
        where: { userId, createdAt: { gte: since, lte: until } },
        orderBy: { createdAt: 'desc' },
        take: 500,
        select: { kind: true, title: true, detail: true, severity: true, createdAt: true },
      }),
      prisma.userLogin.findMany({
        where: { userId, createdAt: { gte: since, lte: until } },
        orderBy: { createdAt: 'desc' },
        take: 200,
        select: { method: true, success: true, location: true, userAgent: true, createdAt: true },
      }),
    ]);

    const lists = new Map<SummaryGroup, string[]>();
    const add = (group: SummaryGroup, line: string) => {
      const existing = lists.get(group) || [];
      existing.push(line);
      lists.set(group, existing);
    };
    for (const login of logins) {
      const from = login.location || login.userAgent || '';
      add('signin', recapLine(
        login.success ? `Signed in with ${labelFor(login.method)}` : `Failed sign-in with ${labelFor(login.method)}`,
        login.createdAt, from,
      ));
    }
    for (const event of events) add(groupFor(event.kind), recapLine(event.title, event.createdAt, event.detail));

    const groupsHtml = SUMMARY_GROUPS
      .filter((group) => (lists.get(group) || []).length)
      .map((group) => {
        const lines = lists.get(group)!;
        const shown = lines.slice(0, 12);
        return listGroup(GROUP_LABELS[group], lines.length, shown.join(''))
          + (lines.length > shown.length
            ? moreRow(`${lines.length - shown.length} more in your activity history`)
            : '');
      })
      .join('');
    const listsHtml = groupsHtml ? listPlate(groupsHtml) : '';

    const attention = [
      ...logins.filter((l) => !l.success)
        .map((l) => `Failed sign-in${l.location ? ` from ${l.location}` : ''} on ${l.createdAt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`),
      ...events
        .filter((e) => ['warning', 'error', 'critical'].includes(String(e.severity || '').toLowerCase()))
        .map((e) => e.title),
    ];
    const suspiciousSection = attention.length
      ? attentionPanel(
          `${attention.length} thing${attention.length === 1 ? '' : 's'} to look at`,
          attention.slice(0, 6).map((line) => esc(line)),
        )
      : '';

    const total = events.length + logins.length;
    const statRows = total
      ? listsHtml
      : emptyNote('Nothing was recorded on your account in this period — no sign-ins, no changes, no security events.');

    const day = (d: Date) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    const periodLabel = `${day(since)} – ${day(until)}`;
    // The mail is named for the period the person chose — a daily recap that
    // talks about "your week" is the bug people report as "wrong email".
    const spanDays = (until.getTime() - since.getTime()) / 86_400_000;
    const periodWord = spanDays <= 1.5 ? 'day' : spanDays <= 31 ? 'week' : 'month';

    const { fetchLoginUserById } = await import('@/features/identity/tirbeo');
    const user = await fetchLoginUserById(userId);
    if (!user?.email) return false;

    const { sendTemplateEmail } = await import('@/features/email/email');
    const result = await sendTemplateEmail(user.email, 'weekly_summary', {
      name: user.name || user.email,
      periodWord,
      periodLabel,
      statRows,
      suspiciousSection,
    }, { categoryOverride: 'digest', userId }).catch(() => ({ success: false }));

    if (result?.success) console.log(`[RECAP] ${total} rows (${logins.length} sign-ins, ${events.length} changes) → ${user.email} · ${periodLabel}`);
    return !!result?.success;
  } catch (err: any) {
    console.error('[RECAP] Failed:', err?.message);
    return false;
  }
}

/** Start periodic recap sending. Checks every hour; each account's own cadence decides who is due. */
let summaryTimer: ReturnType<typeof setTimeout> | null = null;
export function startPeriodicSummaries() {
  if (summaryTimer) return;
  setTimeout(() => { sendAccountSummaries().catch(() => {}); }, 60_000);
  function scheduleSummary() {
    summaryTimer = setTimeout(() => {
      sendAccountSummaries().catch(() => {});
      scheduleSummary();
    }, 3_600_000);
  }
  scheduleSummary();
  console.log('[RECAP] Periodic account recap started (hourly check)');
}

// ─── SCHEDULED ACCOUNT DELETIONS ───
// The single implementation lives in userHandlers.ts (processScheduledDeletions)
// — it hard-deletes past-grace accounts and is shared by the hourly server job
// and the admin panel. The earlier anonymize-variant here was removed as a
// duplicate with DIFFERENT semantics.

let deletionTimer: ReturnType<typeof setTimeout> | null = null;
export function startPeriodicDeletionSweep() {
  if (deletionTimer) return;
  function scheduleDeletionSweep() {
    deletionTimer = setTimeout(() => {
      import('@/features/users/userHandlers').then(m => m.processScheduledDeletions()).catch(() => {});
      scheduleDeletionSweep();
    }, 3_600_000);
  }
  scheduleDeletionSweep();
}

let pushPruneTimer: ReturnType<typeof setTimeout> | null = null;
export function startPeriodicPushPrune() {
  if (pushPruneTimer) return;
  // Run once after 5m, then nightly (24h) via setTimeout recursion
  setTimeout(() => { import('@/infrastructure/push/push-notifications').then(m=> m.pruneStalePushSubscriptions().catch(()=>{}) ) }, 5*60_000);
  function schedulePushPrune() {
    pushPruneTimer = setTimeout(() => {
      import('@/infrastructure/push/push-notifications').then(m=> m.pruneStalePushSubscriptions().catch(()=>{}));
      schedulePushPrune();
    }, 86_400_000);
  }
  schedulePushPrune();
  console.log('[PUSH] periodic prune started (nightly, >60d stale)');
}

// ─── REACTIVATION EMAILS (offline milestones) ───
// One mail per milestone of silence — 1 week, then 1 month, then 1 year —
// and never again: not weekly, not monthly, not on a loop. Enforced by a
// claim table (one row per account+milestone, inserted BEFORE sending and
// released only on provider failure), so restarts, double sweeps and
// downtime can never double-mail or catch up with a burst. Campaign mail:
// answers to the settings page's "Offers and promotions" switch.
// "Last seen" is the newest real activity (or sign-in, or signup) — never
// updatedAt, which background writes would inflate past a silent account.

export const REACTIVATION_MILESTONES = [
  { id: 'week', days: 7, template: 'reactivation' },
  { id: 'month', days: 30, template: 'reactivation_month' },
  { id: 'year', days: 365, template: 'reactivation_year' },
] as const;
export type ReactivationMilestoneId = (typeof REACTIVATION_MILESTONES)[number]['id'];

/** The milestone matching the CURRENT absence length, when it has not
    gone out yet. Highest reached wins; if that one already went out the
    earlier ones are considered covered and skipped — a missed milestone
    is never caught up later. Pure — unit-tested. */
export function nextReactivationMilestone(
  lastSeenMs: number,
  sent: ReadonlySet<string>,
  nowMs: number = Date.now(),
): ReactivationMilestoneId | null {
  if (!Number.isFinite(lastSeenMs) || lastSeenMs <= 0) return null;
  const ageDays = (nowMs - lastSeenMs) / 86_400_000;
  let reached: ReactivationMilestoneId | null = null;
  for (const m of REACTIVATION_MILESTONES) {
    if (ageDays >= m.days) reached = m.id;
  }
  if (!reached || sent.has(reached)) return null;
  return reached;
}

let reactivationTableReady: Promise<void> | null = null;
async function ensureReactivationTable(): Promise<void> {
  if (!reactivationTableReady) {
    reactivationTableReady = prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "public"."reactivation_sends" (
        "user_id" TEXT NOT NULL,
        "milestone" TEXT NOT NULL,
        "sent_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY ("user_id", "milestone")
      )`).then(() => {}).catch(() => { reactivationTableReady = null; });
  }
  await reactivationTableReady;
}

export async function sendReactivationEmails(limit = 50) {
  try {
    await ensureReactivationTable();
    const candidates = await prisma.$queryRaw<Array<{ userId: string; email: string | null; lastSeen: Date }>>`
      SELECT s."userId", s."email", s."lastSeen" FROM (
        SELECT u."id" AS "userId", u."email" AS "email",
          GREATEST(
            COALESCE(MAX(e."created_at"), '-infinity'::timestamptz),
            COALESCE(u."last_login_at", '-infinity'::timestamptz),
            u."created_at") AS "lastSeen"
        FROM "public"."users" u
        LEFT JOIN "public"."activity_events" e
          ON e."user_id" = u."id" AND e."kind" <> 'email.behavioral_decision'
        WHERE u."status" = 'active'
        GROUP BY u."id", u."email", u."last_login_at", u."created_at"
      ) s
      WHERE s."lastSeen" < NOW() - INTERVAL '7 days'
      ORDER BY s."lastSeen" ASC
      LIMIT ${limit}`;
    if (!candidates.length) return;

    const { sendTemplateEmail } = await import('@/features/email/email');
    const { getDashboardBaseUrl } = await import('@/config/app-urls');
    const { loadNotificationPrefs, primaryEmailForUser } = await import('@/features/notifications/notifications');
    const dashboardUrl = getDashboardBaseUrl();

    let sentCount = 0;
    for (const c of candidates as any[]) {
      const userId = c.userId as string;
      const lastSeenMs = new Date(c.lastSeen).getTime();
      if (!Number.isFinite(lastSeenMs)) continue;

      const sentRows = await prisma.$queryRaw<Array<{ milestone: string }>>`
        SELECT "milestone" FROM "public"."reactivation_sends" WHERE "user_id" = ${userId}
      `.catch(() => [] as Array<{ milestone: string }>);
      const milestone = nextReactivationMilestone(
        lastSeenMs,
        new Set((sentRows as any[]).map((r) => r.milestone)),
      );
      if (!milestone) continue;

      // Opt-in gates, unchanged: the account's own switches decide, a
      // paused account gets nothing, an unsubscribe is final.
      const prefs: any = await loadNotificationPrefs(userId).catch(() => null);
      if (!prefs || prefs.email === false) continue;
      if (prefs.offers === false || prefs.offersEmail !== true) continue;
      const unsub = obj(prefs.unsubscribed);
      if (prefs.unsubscribed === true || unsub.all === true || unsub.offers === true) continue;
      if (isEmailPaused(prefs)) continue;

      const mailbox = (await primaryEmailForUser(userId).catch(() => null)) || c.email;
      if (!mailbox) continue;

      // Claim first: exactly one mail per milestone per account, ever —
      // concurrent sweeps lose the INSERT race and skip.
      const claimed = await prisma.$queryRaw<Array<{ milestone: string }>>`
        INSERT INTO "public"."reactivation_sends" ("user_id", "milestone")
        VALUES (${userId}, ${milestone})
        ON CONFLICT ("user_id", "milestone") DO NOTHING
        RETURNING "milestone"
      `.catch(() => [] as Array<{ milestone: string }>);
      if (!(claimed as any[]).length) continue;

      const def = REACTIVATION_MILESTONES.find((m) => m.id === milestone)!;
      const daysSince = Math.max(1, Math.floor((Date.now() - lastSeenMs) / 86_400_000));
      const result = await sendTemplateEmail(mailbox, def.template, {
        daysSince: String(daysSince),
        dashboardUrl,
      }, { userId }).catch(() => ({ success: false } as any));

      if (result?.success) {
        sentCount += 1;
      } else {
        // Provider failure: release the claim so the next sweep retries
        // this same milestone instead of losing it forever.
        await prisma.$executeRawUnsafe(
          `DELETE FROM "public"."reactivation_sends" WHERE "user_id" = $1 AND "milestone" = $2`,
          userId, milestone,
        ).catch(() => {});
      }
    }

    if (sentCount > 0) console.log(`[REACTIVATION] Sent ${sentCount} milestone email(s)`);
  } catch (err: any) {
    console.error('[REACTIVATION] Sweep error:', err?.message);
  }
}

let reactivationTimer: ReturnType<typeof setTimeout> | null = null;
export function startPeriodicReactivation() {
  if (reactivationTimer) return;
  // Run once after 10 min, then every 6 hours via setTimeout recursion
  setTimeout(() => { sendReactivationEmails().catch(() => {}); }, 10 * 60_000);
  function scheduleReactivation() {
    reactivationTimer = setTimeout(() => {
      sendReactivationEmails().catch(() => {});
      scheduleReactivation();
    }, 6 * 3_600_000);
  }
  scheduleReactivation();
  console.log('[REACTIVATION] Periodic reactivation emails started (every 6h)');
}
