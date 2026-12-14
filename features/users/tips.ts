import { prisma } from '@/infrastructure/db/prisma';
import { readRecoveryContact } from '@/features/identity/tirbeo';
import { loadNotificationPrefs } from '@/features/notifications/notifications';

export interface AccountTip {
  id: string;
  title: string;
  body: string;
  /** Path inside the settings app, e.g. '/settings/two-factor'. */
  path: string;
  actionLabel: string;
}

/**
 * Security tips.
 *
 * A tip is only ever about something this account does not have. The earlier
 * version also proposed adding a bio, a profile photo, an API key, or "turn
 * product updates back on" — that last one especially: mailing somebody to talk
 * them out of a switch they just turned off is not a tip, it is a dark pattern.
 * An account with every protection set gets nothing, which is the correct
 * outcome and why there is no longer a filler tip at the end.
 */
export async function computeTips(userId: string): Promise<AccountTip[]> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      email: true,
      security: { select: { mustChangePw: true, backupCodes: true, totpEnabled: true } },
      phone: { select: { number: true } },
      emails: { select: { address: true, kind: true, isDefault: true, verifiedAt: true } },
      _count: { select: { passkeys: true } },
    },
  });
  if (!user) return [];

  const is2FAEnabled = !!user.security?.totpEnabled;
  const emailRow =
    user.emails.find((e) => e.address === user.email) ||
    user.emails.find((e) => e.isDefault) ||
    user.emails.find((e) => e.kind === 'primary');
  const emailVerified = !!emailRow?.verifiedAt;

  const backupCodes = Array.isArray((user.security as any)?.backupCodes)
    ? (user.security as any).backupCodes.length : 0;
  const tips: AccountTip[] = [];

  if (!is2FAEnabled) {
    tips.push({
      id: 'enable-2fa',
      title: 'A second step at sign-in',
      body: 'Two-factor keeps your account yours even if your password leaks somewhere else. Any authenticator app works and it takes about half a minute.',
      path: '/settings/two-factor',
      actionLabel: 'Turn on two-factor',
    });
  }

  if (user._count.passkeys === 0) {
    tips.push({
      id: 'add-passkey',
      title: 'Sign in without a password',
      body: 'A passkey uses your fingerprint or face, so there is nothing to guess, nothing to phish and nothing to remember.',
      path: '/settings/passkeys',
      actionLabel: 'Create a passkey',
    });
  }

  if (is2FAEnabled && backupCodes === 0) {
    tips.push({
      id: 'backup-codes',
      title: 'Keep backup codes for when your phone is gone',
      body: 'If you lose the device your authenticator lives on, backup codes are the only way back in. Store them somewhere you trust.',
      path: '/settings/backup-codes',
      actionLabel: 'Get backup codes',
    });
  }

  const recovery = await readRecoveryContact(userId);
  if (!recovery?.email || !recovery.verified) {
    tips.push({
      id: 'recovery-email',
      title: 'Add a recovery email',
      body: 'A second address you verified gives you a way back if you ever lose access to your main inbox.',
      path: '/settings/personal-details',
      actionLabel: 'Add recovery email',
    });
  }

  if (!user.phone?.number) {
    tips.push({
      id: 'add-phone',
      title: 'Add a phone number',
      body: 'A verified phone is another route back into your account when everything else has failed.',
      path: '/settings/personal-details',
      actionLabel: 'Add a phone number',
    });
  }

  if (!emailVerified) {
    tips.push({
      id: 'verify-email',
      title: 'Confirm your email address',
      body: 'Until your address is confirmed we cannot reliably reach you about anything on this account, including a sign-in we did not expect.',
      path: '/settings/personal-details',
      actionLabel: 'Verify my email',
    });
  }

  if (user.security?.mustChangePw) {
    tips.push({
      id: 'set-password',
      title: 'Set a password of your own',
      body: 'This account was created without one, so the password it does have was assigned rather than chosen — worth replacing.',
      path: '/settings/security',
      actionLabel: 'Choose a password',
    });
  }

  const staleSessions = await prisma.userSession.count({
    where: { userId, status: 'active', lastUsedAt: { lt: new Date(Date.now() - 30 * 86_400_000) } },
  }).catch(() => 0);

  if (staleSessions > 0) {
    tips.push({
      id: 'review-sessions',
      title: `${staleSessions} sign-in${staleSessions === 1 ? '' : 's'} you have not used in a month`,
      body: 'Old sessions outlive the device they started on. Ending the ones you do not recognise closes doors you stopped needing.',
      path: '/settings/devices',
      actionLabel: 'Review my devices',
    });
  }

  // SecurityEvent was consolidated into ActivityEvent (eventType → kind, same
  // severity column), so this reads the single activity log. No kind filter —
  // every legacy and current security/auth event landed here under
  // warning/error/critical severity, so historical concerns still count.
  const concerns = await prisma.activityEvent.count({
    where: { userId, severity: { in: ['warning', 'error', 'critical'] }, createdAt: { gte: new Date(Date.now() - 30 * 86_400_000) } },
  }).catch(() => 0);

  if (concerns >= 3) {
    tips.unshift({
      id: 'review-security-events',
      title: `Look at the ${concerns} security events from the last month`,
      body: 'We recorded several security events on this account recently. Reading them is how you tell an odd device from an intruder.',
      path: '/settings/security',
      actionLabel: 'Review activity',
    });
  }

  return tips;
}

const DAY = 86_400_000;
const MIN_INTERVAL_DAYS = 3;
const MAX_INTERVAL_DAYS = 21;

/**
 * Stable hash — the same input always the same number.
 */
function hash32(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = (hash * 16777619) >>> 0;
  }
  return hash >>> 0;
}

/**
 * When this account's next tip is allowed to go out.
 *
 * Tips are NOT activity-triggered: AI may decide any time that a missing
 * protection is worth one mail. The only hard rules are spacing (3–21 days,
 * jittered per account so the send minute/hour moves each time) and the
 * tip log (one unsent tip at a time, stop when fixed). No time-of-day gate.
 */
function nextTipDueAt(userId: string, lastSentAt: number, createdAt: Date | null): number {
  const anchor = lastSentAt || (createdAt ? new Date(createdAt).getTime() + DAY : 0);
  if (!anchor) return Date.now();
  const seed = hash32(`${userId}:${lastSentAt}`);
  const days = MIN_INTERVAL_DAYS + (seed % (MAX_INTERVAL_DAYS * 1440)) / 1440;
  const jitterMs = (seed % 86_400_000) + ((hash32(`${userId}:h:${lastSentAt}`) % 3_600_000));
  return anchor + days * DAY + jitterMs;
}

/**
 * The candidate set. The jsonb predicates here are a cheap prefilter over the
 * store the settings screens write; sendNextTipForUser asks the merged view, so
 * this query only has to avoid obviously unqualified rows.
 */
async function eligibleUserIds(): Promise<Array<{ id: string; createdAt: Date | null }>> {
  return prisma.$queryRaw<{ id: string; createdAt: Date | null }[]>`
    SELECT u."id", u."created_at" AS "createdAt"
    FROM "public"."users" u
    LEFT JOIN "public"."user_preferences" p ON p."user_id" = u."id"
    WHERE u."status" NOT IN ('deleted', 'banned', 'suspended')
      AND (
        (p."notif" ->> 'prefsVersion') IS NULL
        OR COALESCE((p."notif" ->> 'tipsEmail')::boolean, false)
      )
      AND COALESCE((p."notif" ->> 'email')::boolean, true)
    LIMIT 2000`;
}

export async function nextUnsentTip(userId: string): Promise<AccountTip | null> {
  const [tips, sent] = await Promise.all([
    computeTips(userId),
    prisma.userTipLog.findMany({ where: { userId }, select: { tipId: true } }),
  ]);
  if (tips.length === 0) return null;
  const sentIds = new Set(sent.map((s) => s.tipId));
  const candidates = tips.filter((tip) => !sentIds.has(tip.id));
  if (candidates.length === 0) return null;
  // Random order, not "always the most important one first": whichever gap this
  // account learns about, it should not be the same one every time.
  return candidates[Math.floor(Math.random() * candidates.length)];
}

/** Band colour follows the tip's need, never blue for everything:
    an assigned password or live security events are red, a missing
    protection is orange, stale-session housekeeping is neutral. */
export function tipTone(tipId: string): 'security' | 'warning' | 'info' {
  if (tipId === 'set-password' || tipId === 'review-security-events') return 'security';
  if (tipId === 'review-sessions') return 'info';
  return 'warning';
}

/** Up to this many missing protections go in one email. A fresh account can
 *  miss six or seven of them; one letter with the list is not spam, six
 *  letters in one day is. */
const MAX_TIPS_PER_EMAIL = 6;

const esc = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/**
 * Send ONE email that lists every protection this account still lacks.
 *
 * Two rules keep this from becoming spam, and both are enforced here — not in
 * the callers. The behavioural scan runs in several places (the AI sweep, the
 * per-user brain, the periodic sweep), so a spacing rule that lives in one of
 * them only protects one of them:
 *
 *   1. At most one tips email per account in the 3–21 day window below.
 *   2. Every missing tip goes into that one email and is logged, so the next
 *      email cannot be "the same kind of tip" again.
 *
 * The AI is deliberately not used here: one letter with several separate
 * actions cannot be generated from a single action URL, and a fixed, accurate
 * letter beats a model that invents urgency (the old AI subject "Action needed
 * for your Tirbeo account" reached real inboxes for a purely optional tip).
 */
export async function sendNextTipForUser(userId: string): Promise<boolean> {
  try {
    const prefs = await loadNotificationPrefs(userId);
    if (!tipsEligible(prefs)) return false;

    const [tips, sent, lastSent, user] = await Promise.all([
      computeTips(userId),
      prisma.userTipLog.findMany({ where: { userId }, select: { tipId: true } }),
      prisma.userTipLog.findFirst({ where: { userId }, orderBy: { sentAt: 'desc' }, select: { sentAt: true } }),
      prisma.user.findUnique({ where: { id: userId }, select: { email: true, createdAt: true } }),
    ]);
    if (!user?.email || tips.length === 0) return false;

    /* The spacing gate lives here so every caller honours it. Without it the
       behavioural scans sent a fresh tip whenever they ran — the log shows
       seven tips to one account inside twenty minutes. */
    const dueAt = nextTipDueAt(userId, lastSent ? new Date(lastSent.sentAt).getTime() : 0, user.createdAt);
    if (Date.now() < dueAt) return false;

    const sentIds = new Set(sent.map((s) => s.tipId));
    const missing = tips.filter((tip) => !sentIds.has(tip.id)).slice(0, MAX_TIPS_PER_EMAIL);
    if (missing.length === 0) return false;

    const { sendTemplateEmail } = await import('@/features/email/email');
    const { getDashboardBaseUrl } = await import('@/config/app-urls');
    const { primaryEmailForUser } = await import('@/features/notifications/notifications');
    const actionUrl = `${getDashboardBaseUrl()}/settings/security`;
    const to = (await primaryEmailForUser(userId).catch(() => null)) || user.email;

    const tipsHtml = missing.map((tip) => {
      const url = `${getDashboardBaseUrl()}${tip.path}`;
      return (
        `<p style="margin:26px 0 6px;font-size:16px;line-height:24px;font-weight:bold;color:#202124">${esc(tip.title)}</p>`
        + `<p style="margin:0 0 12px;font-size:15px;line-height:24px;color:#5f6368">${esc(tip.body)}</p>`
        + `<p style="margin:0"><a href="${esc(url)}" style="display:inline-block;padding:11px 18px;font-size:14px;line-height:18px;font-weight:bold;color:#FFFFFF;background:#1a73e8;border-radius:6px;text-decoration:none">${esc(tip.actionLabel)}</a></p>`
      );
    }).join('\n');

    const subject = missing.length === 1
      ? missing[0].title
      : 'A few quick ways to secure your Tirbeo account';
    const tipIntro = missing.length === 1
      ? 'one security setting on your account is not turned on yet.'
      : `here are ${missing.length} protections your account has not set up yet, all in this one email.`;

    const res = await sendTemplateEmail(to, 'security_tip', {
      tipTitle: subject,
      tipIntro,
      tipsHtml,
      actionUrl,
      actionLabel: 'Open security settings',
      tipBody: '',
    }, {
      userId,
      rawVars: ['tipsHtml'],
      metadata: { tipIds: missing.map((tip) => tip.id), aiGenerated: false, combined: missing.length > 1 },
    }).catch(() => null);
    if (!res?.success) return false;

    await prisma.userTipLog.createMany({
      data: missing.map((tip) => ({ userId, tipId: tip.id })),
      skipDuplicates: true,
    }).catch(() => {});
    console.log(`[TIPS] Sent ${missing.length} tip${missing.length === 1 ? '' : 's'} to ${to} (${missing.map((t) => t.id).join(', ')})`);
    return true;
  } catch (err: any) {
    console.error('[TIPS] sendNextTipForUser failed:', err?.message);
    const { isRateLimitedError } = await import('@/features/email/email-ai').catch(() => ({ isRateLimitedError: () => false } as any));
    if (isRateLimitedError(err)) throw err;
    return false;
  }
}

/**
 * Tips mail is opt-in, and a pause or an unsubscribed address outranks the
 * opt-in. The senders in emailPrefs enforce the same rules — this only avoids
 * building a mail for somebody who already said no.
 */
function tipsEligible(prefs: any): boolean {
  if (!prefs || prefs.email === false) return false;
  if (prefs.tips === false || prefs.tipsEmail !== true) return false;
  return true;
}

export async function runAutoTipsSweep() {
  try {
    const eligible = await eligibleUserIds();
    if (eligible.length === 0) return;

    const ids = eligible.map((u) => u.id);
    const lastSentRows = await prisma.$queryRaw<Array<{ userId: string; lastSentAt: Date }>>`
      SELECT "user_id" AS "userId", MAX("sent_at") AS "lastSentAt"
      FROM "public"."user_tip_logs"
      WHERE "user_id" = ANY(${ids})
      GROUP BY "user_id"`;
    const lastSent = new Map(lastSentRows.map((row) => [row.userId, new Date(row.lastSentAt).getTime()]));

    const now = Date.now();
    const due = eligible.filter(
      (u) => now >= nextTipDueAt(u.id, lastSent.get(u.id) || 0, u.createdAt),
    );
    /* Bounded pass: at most MAX_PER_SWEEP sends, 3 at a time. Each send is
       an AI generation (seconds), so a serial sweep over every due account
       made one cron hit take minutes; the sweep runs every few minutes,
       so a capped pass still clears the backlog fast. */
    const MAX_PER_SWEEP = 10;
    let sentCount = 0;
    let stop = false;
    for (let i = 0; i < due.length && sentCount < MAX_PER_SWEEP && !stop; i += 3) {
      const chunk = due.slice(i, i + 3);
      const results = await Promise.all(chunk.map(async (user) => {
        try {
          return await sendNextTipForUser(user.id);
        } catch (e: any) {
          // One account's failure must not starve the rest of the sweep;
          // a rate limit stops this pass, the next pass picks up the rest.
          const { isRateLimitedError } = await import('@/features/email/email-ai').catch(() => ({ isRateLimitedError: () => false } as any));
          if (isRateLimitedError(e)) stop = true;
          else console.error('[TIPS] tip failed for user:', e?.message);
          return false;
        }
      }));
      sentCount += results.filter(Boolean).length;
    }
    if (sentCount > 0) console.log(`[TIPS] Sweep complete — ${sentCount} tip${sentCount === 1 ? '' : 's'} sent`);
  } catch (err: any) {
    console.error('[TIPS] Sweep error:', err?.message);
  }
}

let tipsTimeout: ReturnType<typeof setTimeout> | null = null;

// Checking often is what makes a random minute-of-day mean anything: with an
// hourly check the jitter below would be rounded up to the next hour.
const SWEEP_EVERY_MS = 5 * 60_000;

function scheduleNextSweep() {
  if (tipsTimeout) clearTimeout(tipsTimeout);
  tipsTimeout = setTimeout(() => {
    runAutoTipsSweep().catch(() => {}).finally(() => scheduleNextSweep());
  }, SWEEP_EVERY_MS);
}

export function startPeriodicTips() {
  if (tipsTimeout) return;
  setTimeout(() => { runAutoTipsSweep().catch(() => {}); }, 2 * 60_000);
  scheduleNextSweep();
  console.log(`[TIPS] Periodic security tips started (check every ${SWEEP_EVERY_MS / 60_000}min, one tip per account every 3-21 days)`);
}
