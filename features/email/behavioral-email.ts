/**
 * Engine 02 — behavioral (AI-assisted) email decisions.
 *
 * Engine 01 (features/email/email-templates.ts) answers "what just
 * happened?" with fixed transactional mail. This module answers "what is
 * happening with this user, and would a helpful message change it?" —
 * repeated OTP requests that never verify, login failures stacking up,
 * reset links requested over and over, journeys abandoned halfway.
 *
 * The split is deliberate and follows the PRD's hybrid rule: pattern
 * detection, thresholds, frequency caps and resolution checks are
 * deterministic code (auditable, testable, no model latency on the auth
 * path); personalization happens inside approved templates with verified
 * activity variables. No passwords, codes or other secrets ever enter a
 * decision input, and nothing here can skip or replace a mandatory
 * transactional mail — assistance mail is strictly additive.
 *
 * Every evaluation lands as an `email.behavioral_decision` activity row, so
 * "why was / wasn't this sent?" is answerable per user. Delivery itself
 * goes through the normal template pipeline (suppression prefs, sender
 * routing, job ledger), and frequency is enforced against that ledger.
 */
import { prisma } from '@/infrastructure/db/prisma';
import { sendEmail, sendTemplateEmail } from '@/features/email/email';
import { renderEmailCopy } from './email-render-copy';
import type { EmailBlock } from './email-ai';
import type { Tone } from './email-templates';
import { analyzeBehavioralSummary, emailAiProvider, generateEmailCopy, isEmailAiConfigured, isRateLimitedError } from './email-ai';
import { getAccountsBaseUrl, getDashboardBaseUrl } from '@/config/app-urls';

const CONFIG_KEY = 'email.behavioral_config';
const DECISION_KIND = 'email.behavioral_decision';
const ASSISTANCE_TEMPLATES = [
  'otp_assistance',
  'login_assistance',
  'password_reset_assistance',
  'recovery_assistance',
  'onboarding_assistance',
  'security_activity_assistance',
  'support_assistance',
  'security_tip',
] as const;

export type BehavioralRuleId =
  | 'repeated_otp_requests'
  | 'failed_login_attempts'
  | 'repeated_password_resets'
  | 'incomplete_verification'
  | 'incomplete_profile'
  | 'incomplete_recovery'
  | 'otp_after_verification'
  | 'repeated_otp_expiration'
  | 'repeated_verification_attempts'
  | 'failed_logins_then_success'
  | 'repeated_expiring_reset_links'
  | 'repeated_login_logout'
  | 'incomplete_registration'
  | 'incomplete_security_setup'
  | 'repeated_abandoned_process'
  | 'unusual_account_activity'
  | 'multiple_device_activity'
  | 'repeated_security_changes'
  | 'unusual_email_change_attempts'
  | 'repeated_recovery_attempts'
  | 'potential_compromise'
  | 'personalized_onboarding'
  | 'repeated_errors'
  | 'inactive_session'
  | 'unfamiliar_device_login'
  | 'activity_summary';

export interface BehavioralRuleConfig {
  enabled: boolean;
  threshold: number;
  windowMinutes: number;
  cooldownHours: number;
  maxPer7Days: number;
}

export interface BehavioralConfig {
  /** Master switch for the whole engine. */
  enabled: boolean;
  /** Cap across every assistance rule, per address, per 7 days. */
  globalPer7Days: number;
  /** Hours before an unfinished journey earns a nudge. */
  incompleteAfterHours: number;
  /** Max users the AI scan checks in one run (cost guard). */
  aiScanLimit: number;
  /** Max AI summary calls in one run. 0 = AI off, templates still send. */
  aiScanMaxCalls: number;
  /** Re-check the same user at most this often across runs. */
  aiRescanHours: number;
  rules: Record<BehavioralRuleId, BehavioralRuleConfig>;
}

export const DEFAULT_BEHAVIORAL_CONFIG: BehavioralConfig = {
  enabled: true,
  globalPer7Days: 3,
  incompleteAfterHours: 24,
  aiScanLimit: 25,
  aiScanMaxCalls: 25,
  aiRescanHours: 20,
  rules: {
    repeated_otp_requests: { enabled: true, threshold: 4, windowMinutes: 30, cooldownHours: 24, maxPer7Days: 1 },
    failed_login_attempts: { enabled: true, threshold: 5, windowMinutes: 60, cooldownHours: 24, maxPer7Days: 1 },
    repeated_password_resets: { enabled: true, threshold: 3, windowMinutes: 1440, cooldownHours: 24, maxPer7Days: 1 },
    incomplete_verification: { enabled: true, threshold: 1, windowMinutes: 1440, cooldownHours: 168, maxPer7Days: 1 },
    incomplete_profile: { enabled: true, threshold: 1, windowMinutes: 1440, cooldownHours: 168, maxPer7Days: 1 },
    incomplete_recovery: { enabled: true, threshold: 1, windowMinutes: 1440, cooldownHours: 168, maxPer7Days: 1 },
    otp_after_verification: { enabled: true, threshold: 3, windowMinutes: 1440, cooldownHours: 24, maxPer7Days: 1 },
    repeated_otp_expiration: { enabled: true, threshold: 3, windowMinutes: 1440, cooldownHours: 24, maxPer7Days: 1 },
    repeated_verification_attempts: { enabled: true, threshold: 3, windowMinutes: 1440, cooldownHours: 24, maxPer7Days: 1 },
    failed_logins_then_success: { enabled: true, threshold: 3, windowMinutes: 1440, cooldownHours: 24, maxPer7Days: 1 },
    repeated_expiring_reset_links: { enabled: true, threshold: 3, windowMinutes: 1440, cooldownHours: 24, maxPer7Days: 1 },
    repeated_login_logout: { enabled: true, threshold: 5, windowMinutes: 1440, cooldownHours: 24, maxPer7Days: 1 },
    incomplete_registration: { enabled: true, threshold: 1, windowMinutes: 1440, cooldownHours: 168, maxPer7Days: 1 },
    incomplete_security_setup: { enabled: true, threshold: 1, windowMinutes: 1440, cooldownHours: 168, maxPer7Days: 1 },
    repeated_abandoned_process: { enabled: true, threshold: 3, windowMinutes: 1440, cooldownHours: 24, maxPer7Days: 1 },
    unusual_account_activity: { enabled: true, threshold: 3, windowMinutes: 1440, cooldownHours: 24, maxPer7Days: 1 },
    multiple_device_activity: { enabled: true, threshold: 4, windowMinutes: 1440, cooldownHours: 24, maxPer7Days: 1 },
    repeated_security_changes: { enabled: true, threshold: 3, windowMinutes: 1440, cooldownHours: 24, maxPer7Days: 1 },
    unusual_email_change_attempts: { enabled: true, threshold: 2, windowMinutes: 10080, cooldownHours: 24, maxPer7Days: 1 },
    repeated_recovery_attempts: { enabled: true, threshold: 3, windowMinutes: 1440, cooldownHours: 24, maxPer7Days: 1 },
    potential_compromise: { enabled: true, threshold: 3, windowMinutes: 1440, cooldownHours: 24, maxPer7Days: 1 },
    personalized_onboarding: { enabled: true, threshold: 1, windowMinutes: 1440, cooldownHours: 168, maxPer7Days: 1 },
    repeated_errors: { enabled: true, threshold: 3, windowMinutes: 1440, cooldownHours: 24, maxPer7Days: 1 },
    inactive_session: { enabled: true, threshold: 1, windowMinutes: 1440, cooldownHours: 168, maxPer7Days: 1 },
    unfamiliar_device_login: { enabled: true, threshold: 1, windowMinutes: 1440, cooldownHours: 24, maxPer7Days: 1 },
    activity_summary: { enabled: true, threshold: 5, windowMinutes: 1440, cooldownHours: 168, maxPer7Days: 1 },
  },
};

const num = (v: unknown, fallback: number, min: number, max: number): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
};

/** Merge an untrusted patch over the defaults. Pure — unit-tested. */
export function mergeBehavioralConfig(raw: unknown): BehavioralConfig {
  const base = structuredClone(DEFAULT_BEHAVIORAL_CONFIG);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const src = raw as Record<string, any>;
  if (typeof src.enabled === 'boolean') base.enabled = src.enabled;
  base.globalPer7Days = num(src.globalPer7Days, base.globalPer7Days, 1, 10);
  base.incompleteAfterHours = num(src.incompleteAfterHours, base.incompleteAfterHours, 1, 720);
  base.aiScanLimit = num(src.aiScanLimit, base.aiScanLimit, 1, 100);
  base.aiScanMaxCalls = num(src.aiScanMaxCalls, base.aiScanMaxCalls, 0, 100);
  base.aiRescanHours = num(src.aiRescanHours, base.aiRescanHours, 6, 168);
  const rules = (src.rules && typeof src.rules === 'object' ? src.rules : {}) as Record<string, any>;
  for (const id of Object.keys(base.rules) as BehavioralRuleId[]) {
    const r = rules[id];
    if (!r || typeof r !== 'object') continue;
    const cur = base.rules[id];
    if (typeof r.enabled === 'boolean') cur.enabled = r.enabled;
    cur.threshold = num(r.threshold, cur.threshold, 1, 100);
    cur.windowMinutes = num(r.windowMinutes, cur.windowMinutes, 1, 43_200);
    cur.cooldownHours = num(r.cooldownHours, cur.cooldownHours, 0, 720);
    cur.maxPer7Days = num(r.maxPer7Days, cur.maxPer7Days, 0, 20);
  }
  return base;
}

/**
 * One 0-100 need score fusing every signal families into a single urgency
 * readout. Deterministic and pure: live bursts (failed logins in the hour,
 * OTP spam in the half hour) outweigh slow accumulations, and already-sent
 * suspicious alerts add weight. The score rides along in AI summaries and
 * decision metadata; caps/dedupe still decide whether anything sends.
 */
export function compositeNeedScore(s: Record<string, number>): number {
  const cap = (v: number, w: number, max: number) => Math.min(max, Math.max(0, v || 0) * w);
  const raw =
    cap(s.failedLogins60m, 4, 30) +
    cap(s.failedLogins24h, 1, 20) +
    cap(s.otpRequests30m, 3, 20) +
    cap(s.resetRequests24h, 2, 15) +
    cap(s.suspiciousAlerts24h, 10, 20) +
    cap(s.errorEvents24h, 2, 10) +
    cap((s.distinctDevices24h || 0) - 2, 2, 15) +
    cap(s.verificationFailures24h, 2, 10);
  return Math.min(100, Math.round(raw));
}

/**
 * Quiet window from the user's own rhythm: with enough history on record,
 * an hour with no activity in [-1h, now, +1h] counts as asleep/offline
 * time. Urgent (security) sends bypass it in consider().
 */
export function isQuietTime(eventHoursUtc: number[], nowHourUtc: number, aiUrgency?: number): boolean {
  if (aiUrgency !== undefined && aiUrgency >= 4) return false;
  if (eventHoursUtc.length < 20) return false;
  const near = new Set([nowHourUtc, (nowHourUtc + 23) % 24, (nowHourUtc + 1) % 24]);
  return !eventHoursUtc.some((h) => near.has(h));
}

export async function getBehavioralConfig(): Promise<BehavioralConfig> {
  try {
    const row = await prisma.appConfig.findUnique({ where: { key: CONFIG_KEY } });
    return mergeBehavioralConfig(row?.value ?? null);
  } catch {
    return structuredClone(DEFAULT_BEHAVIORAL_CONFIG);
  }
}

export async function saveBehavioralConfig(patch: unknown): Promise<BehavioralConfig> {
  const current = await getBehavioralConfig();
  const next = mergeBehavioralConfig({ ...current, ...(patch as Record<string, unknown> | null) });
  // Rules merge per-field in mergeBehavioralConfig only when the patch carries
  // a full rules object; a partial rules patch must layer over current rules.
  if (patch && typeof patch === 'object' && (patch as any).rules) {
    next.rules = mergeBehavioralConfig({ rules: { ...structuredClone(current.rules), ...(patch as any).rules } }).rules;
    // Re-apply the per-field clamps over the merged view.
    const layered = mergeBehavioralConfig({ ...current, ...(patch as any), rules: next.rules });
    Object.assign(next, layered);
  }
  await prisma.appConfig.upsert({
    where: { key: CONFIG_KEY },
    update: { value: next as never },
    create: { key: CONFIG_KEY, value: next as never, description: 'Behavioral (Engine 02) email rules, thresholds and caps' },
  });
  return next;
}

export type BehavioralOutcome = 'send' | 'wait' | 'ignore' | 'suppress' | 'escalate';
export type BehavioralConfidence = 'low' | 'medium' | 'high';

export interface BehavioralDecisionInput {
  enabled: boolean;
  count: number;
  threshold: number;
  /** The underlying problem already went away (verified, signed in, reset done). */
  resolved: boolean;
  /** Assistance mails already sent for this issue inside the cooldown window. */
  sentInCooldown: number;
  sentSame7d: number;
  sentGlobal7d: number;
  maxPer7Days: number;
  globalPer7Days: number;
}

export interface BehavioralDecision {
  decision: BehavioralOutcome;
  confidence: BehavioralConfidence;
  reason: string;
}

/** The whole policy in one pure function: given counts, decide. */
export function decideBehavioral(i: BehavioralDecisionInput): BehavioralDecision {
  if (!i.enabled) return { decision: 'ignore', confidence: 'low', reason: 'rule_disabled' };
  if (i.resolved) return { decision: 'ignore', confidence: 'high', reason: 'issue_resolved' };
  if (i.count < i.threshold) {
    return { decision: 'wait', confidence: i.count >= Math.max(1, i.threshold - 1) ? 'medium' : 'low', reason: 'below_threshold' };
  }
  if (i.sentInCooldown >= 1) return { decision: 'suppress', confidence: 'high', reason: 'cooldown_active' };
  if (i.maxPer7Days > 0 && i.sentSame7d >= i.maxPer7Days) return { decision: 'suppress', confidence: 'high', reason: 'same_issue_weekly_cap' };
  if (i.globalPer7Days > 0 && i.sentGlobal7d >= i.globalPer7Days) return { decision: 'suppress', confidence: 'high', reason: 'global_weekly_cap' };
  return {
    decision: 'send',
    confidence: i.count >= i.threshold * 2 ? 'high' : 'medium',
    reason: 'pattern_detected_unresolved',
  };
}

const norm = (email: string) => email.trim().toLowerCase();
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000);

/* An AI subject that cries for action on optional housekeeping is a false
   alarm: "Action needed for your Tirbeo account" went out for a tip that
   only suggested adding a recovery email. Alarm words are replaced with the
   calm name of the same mail — the body still says what it says. */
const ALARMIST_SUBJECT = /\b(action (is )?(needed|required)|immediate action|urgent|act now|fix this now)\b/i;
const CALM_SUBJECT: Record<string, string> = {
  security_activity_assistance: 'A look at your Tirbeo account activity',
  login_assistance: 'A note about sign-ins to your Tirbeo account',
  password_reset_assistance: 'A note about resetting your Tirbeo password',
  recovery_assistance: 'A note about recovering your Tirbeo account',
  onboarding_assistance: 'Finish setting up your Tirbeo account',
  support_assistance: 'A note about an issue on your Tirbeo account',
  security_tip: 'A way to secure your Tirbeo account',
  security_tip_plural: 'A few ways to secure your Tirbeo account',
};

function calmSubject(template: string, subject: string | undefined): string {
  const clean = (subject || '').trim();
  if (!clean) return CALM_SUBJECT[template] ?? 'A note about your Tirbeo account';
  return ALARMIST_SUBJECT.test(clean)
    ? (CALM_SUBJECT[template] ?? 'A note about your Tirbeo account')
    : clean;
}
const bodyOf = (meta: unknown): Record<string, any> =>
  meta && typeof meta === 'object' && !Array.isArray(meta) ? (meta as Record<string, any>) : {};

async function resolveUserId(email: string): Promise<string | null> {
  const addr = norm(email);
  const link = await prisma.userEmail.findFirst({ where: { address: addr }, select: { userId: true } }).catch(() => null);
  if (link?.userId) return link.userId;
  const user = await prisma.user.findUnique({ where: { email: addr }, select: { id: true } }).catch(() => null);
  return user?.id ?? null;
}

async function primaryMailbox(userId: string | null, fallback: string): Promise<string> {
  if (userId) {
    const row = await prisma.userEmail
      .findFirst({
        where: { userId, OR: [{ kind: 'primary' }, { isDefault: true }] },
        select: { address: true },
      })
      .catch(() => null);
    if (row?.address) return row.address;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } }).catch(() => null);
    if (user?.email) return user.email;
  }
  return fallback;
}

async function countJobs(args: {
  templates: readonly string[];
  toEmail: string;
  since: Date;
  userId?: string | null;
}): Promise<number> {
  const where: Record<string, any> = {
    templateSlug: { in: [...args.templates] },
    createdAt: { gte: args.since },
    status: { notIn: ['failed', 'error'] },
  };
  if (args.userId) where.OR = [{ toEmail: norm(args.toEmail) }, { userId: args.userId }];
  else where.toEmail = norm(args.toEmail);
  return prisma.email_jobs.count({ where }).catch(() => 0);
}

const TONE_BY_TEMPLATE: Record<string, string> = {
  otp_assistance: 'warning',
  password_reset_assistance: 'warning',
  recovery_assistance: 'warning',
  login_assistance: 'security',
  security_activity_assistance: 'security',
  onboarding_assistance: 'brand',
  support_assistance: 'support',
};

/**
 * Security-critical rules the AI may advise on but never suppress: a
 * deterministic send here goes out even on an AI "none", because a missed
 * lockout/compromise warning costs more than an extra mail.
 */
export const IMPORTANT_RULES: ReadonlySet<string> = new Set([
  'failed_login_attempts',
  'failed_logins_then_success',
  'potential_compromise',
  'unusual_account_activity',
  'unfamiliar_device_login',
  'repeated_recovery_attempts',
  'repeated_password_resets',
  'repeated_otp_requests',
]);

export function isImportantRule(ruleId: string): boolean {
  return IMPORTANT_RULES.has(ruleId);
}

export function urgencyTone(urgency?: number): Tone | undefined {
  if (!urgency || urgency < 1) return undefined;
  if (urgency >= 4) return 'security';
  if (urgency === 3) return 'warning';
  return 'info';
}

export function shouldRunAiAnalysis(signals: Record<string, number>): boolean {
  const total = Object.values(signals).reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
  return total >= 2;
}

/**
 * Bulk-activity trigger: the account earns its own AI analysis after this
 * many *unanalyzed* activities accumulate — not one check per tap. Pure,
 * unit-tested; the SQL below and the in-memory burst gate share it.
 */
export const BULK_ACTIVITY_THRESHOLD = 3;
/** How far back unanalyzed activities still count toward a bulk check. */
export const BULK_ACTIVITY_WINDOW_HOURS = 24;

export function shouldQueueBulkAnalysis(pendingCount: number, threshold = BULK_ACTIVITY_THRESHOLD): boolean {
  return Number.isFinite(pendingCount) && pendingCount >= threshold;
}

/**
 * Users with at least `threshold` activities since their last AI scan
 * (the `ai_scan` watermark row) inside the rolling window. This is the
 * restart-proof half of the burst trigger: the worker loop and the cron
 * route call it on every pass, so every active account is picked up
 * automatically — no staff action, no dependency on process memory.
 * Decision rows themselves never count as activity.
 */
export async function findBulkActivityUsers(cap = 25): Promise<Array<{ userId: string; pending: number }>> {
  const since = new Date(Date.now() - BULK_ACTIVITY_WINDOW_HOURS * 3600_000);
  const rows = await prisma.$queryRaw<Array<{ userId: string; pending: number }>>`
    SELECT e."user_id" AS "userId", COUNT(*)::int AS "pending"
    FROM "public"."activity_events" e
    WHERE e."user_id" IS NOT NULL
      AND e."kind" <> ${DECISION_KIND}
      AND e."created_at" >= ${since}
      AND e."created_at" > COALESCE(
        (SELECT MAX(d."created_at") FROM "public"."activity_events" d
         WHERE d."user_id" = e."user_id" AND d."kind" = ${DECISION_KIND} AND d."detail" = 'ai_scan'),
        ${since})
    GROUP BY e."user_id"
    HAVING COUNT(*) >= ${BULK_ACTIVITY_THRESHOLD}
    ORDER BY MAX(e."created_at") DESC
    LIMIT ${cap}`.catch(() => []);
  return (rows as any[]).filter((r) => shouldQueueBulkAnalysis(Number(r.pending)));
}

export function behavioralToneForTemplate(templateSlug: string, aiTone?: string | null): Tone {
  const allowed: Tone[] = ['otp', 'security', 'warning', 'success', 'info', 'brand', 'welcome', 'support'];
  if (aiTone && allowed.includes(aiTone as Tone)) return aiTone as Tone;
  return (TONE_BY_TEMPLATE[templateSlug] ?? 'info') as Tone;
}

async function recordDecision(args: {
  ruleId: BehavioralRuleId;
  decision: BehavioralDecision;
  count: number;
  threshold: number;
  windowMinutes: number;
  toEmail: string;
  userId: string | null;
  templateSlug?: string;
}): Promise<void> {
  await prisma.activityEvent
    .create({
      data: {
        userId: args.userId,
        kind: DECISION_KIND,
        title: `Behavioral email ${args.ruleId}: ${args.decision.decision}`,
        detail: args.decision.reason,
        severity: args.decision.decision === 'send' ? 'warning' : 'info',
        metadata: {
          ruleId: args.ruleId,
          decision: args.decision.decision,
          confidence: args.decision.confidence,
          reason: args.decision.reason,
          count: args.count,
          threshold: args.threshold,
          windowMinutes: args.windowMinutes,
          templateSlug: args.templateSlug ?? null,
          email: norm(args.toEmail),
        } as never,
      },
    })
    .catch(() => {});
}

interface ConsiderArgs {
  cfg: BehavioralConfig;
  /** Admin test only: ignore cooldown/caps, still respect enabled + resolved. */
  force?: boolean;
  /** Deliver to this exact address instead of the account's primary mailbox. */
  mailbox?: string;
  /** Admin test only: send this AI-written copy inside the Tirbeo shell
      (tone = colour strip) instead of the fixed template words. */
  aiCopy?: { subject: string; blocks: EmailBlock[]; tone?: string };
  /** AI-assessed urgency (1-5): 4+ bypasses quiet hours. */
  urgency?: number;
  /** Chosen sending mailbox (AI Studio pass or template family default). */
  sender?: { fromEmail: string; fromName: string };
  ruleId: BehavioralRuleId;
  templateSlug: string;
  toEmail: string;
  userId?: string | null;
  count: number;
  resolved: boolean;
  variables: Record<string, string>;
}

async function consider(a: ConsiderArgs): Promise<boolean> {
  const rule = a.cfg.rules[a.ruleId];
  const toEmail = norm(a.toEmail);
  const sinceCooldown = hoursAgo(rule.cooldownHours);
  const since7d = hoursAgo(24 * 7);
  const [sentInCooldown, sentSame7d, sentGlobal7d] = await Promise.all([
    countJobs({ templates: [a.templateSlug], toEmail, since: sinceCooldown, userId: a.userId }),
    countJobs({ templates: [a.templateSlug], toEmail, since: since7d, userId: a.userId }),
    countJobs({ templates: ASSISTANCE_TEMPLATES, toEmail, since: since7d, userId: a.userId }),
  ]);
  const baseDecision = decideBehavioral({
    enabled: a.cfg.enabled && rule.enabled,
    count: a.count,
    threshold: rule.threshold,
    resolved: a.resolved,
    sentInCooldown,
    sentSame7d,
    sentGlobal7d,
    maxPer7Days: rule.maxPer7Days,
    globalPer7Days: a.cfg.globalPer7Days,
  });
  let decision: BehavioralDecision =
    a.force && a.cfg.enabled && rule.enabled && !a.resolved && a.count > 0
      ? { decision: 'send', confidence: 'high', reason: 'admin_test_force' }
      : baseDecision;
  /* One-time means one-time: even a forced test send never duplicates a
     mail that went to this address in the last 10 minutes. */
  if (decision.decision === 'send' && a.force) {
    const recentDup = await countJobs({
      templates: [a.templateSlug],
      toEmail: norm(a.toEmail),
      since: new Date(Date.now() - 10 * 60_000),
      userId: a.userId,
    });
    if (recentDup > 0) decision = { decision: 'suppress', confidence: 'high', reason: 'recent_duplicate_blocked' };
  }
  /* Hard hourly cap across every assistance template for this address:
     different rules firing together still mean one mail an hour at most. */
  /* Hard floor so a zero or unsafe config can never spam: minimum 6h
     between any two behavioral mails to this address, hourly cap on top. */
  const guardHours = Math.max(6, rule.cooldownHours || 0);
  const guardSince = hoursAgo(guardHours);
  if (decision.decision === 'send' && !a.force) {
    const [recentAny, recentSame] = await Promise.all([
      countJobs({ templates: ASSISTANCE_TEMPLATES, toEmail: norm(a.toEmail), since: guardSince, userId: a.userId }),
      countJobs({ templates: [a.templateSlug], toEmail: norm(a.toEmail), since: guardSince, userId: a.userId }),
    ]);
    if (recentAny >= 1) decision = { decision: 'suppress', confidence: 'high', reason: 'spam_guard' };
    else if (recentSame >= 1) decision = { decision: 'suppress', confidence: 'high', reason: 'spam_guard' };
  }
  if (decision.decision === 'send' && !a.force) {
    const lastHour = await countJobs({
      templates: ASSISTANCE_TEMPLATES,
      toEmail: norm(a.toEmail),
      since: new Date(Date.now() - 3600_000),
      userId: a.userId,
    });
    if (lastHour >= 1 && !isImportantRule(a.ruleId)) decision = { decision: 'suppress', confidence: 'high', reason: 'hourly_cap' };
  }

  /* Respect the person's day and attention: no non-urgent assistance in
     their observed quiet window, and back off for a week after two
     assistance mails in a row went unopened. */
  if (decision.decision === 'send' && !a.force && a.userId) {
    const hist = await prisma.activityEvent
      .findMany({
        where: { userId: a.userId, createdAt: { gte: hoursAgo(24 * 30) } },
        select: { createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 200,
      })
      .catch(() => []);
    const hours = (hist as any[]).map((e) => new Date(e.createdAt).getUTCHours());
    if (isQuietTime(hours, new Date().getUTCHours(), a.urgency ?? (isImportantRule(a.ruleId) ? 5 : undefined))) {
      decision = { decision: 'suppress', confidence: 'high', reason: 'quiet_hours' };
    } else {
      const recentAssistance = await prisma.email_jobs
        .findMany({
          where: {
            templateSlug: { in: [...ASSISTANCE_TEMPLATES] },
            OR: [{ toEmail: norm(a.toEmail) }, { userId: a.userId }],
            status: { notIn: ['failed', 'error'] },
            createdAt: { lt: hoursAgo(48) },
          },
          select: { id: true },
          orderBy: { createdAt: 'desc' },
          take: 2,
        })
        .catch(() => []);
      if ((recentAssistance as any[]).length >= 2) {
        const opened = await prisma.email_deliveries
          .count({ where: { jobId: { in: (recentAssistance as any[]).map((j) => j.id) }, openedAt: { not: null } } })
          .catch(() => 0);
        if (opened === 0) decision = { decision: 'suppress', confidence: 'high', reason: 'user_ignores_assistance' };
      }
    }
  }

  /* Escalation is a recorded outcome, never a security action: the mail
     still goes through the approved template, and enforcement (lockouts,
     challenges) stays with the deterministic auth policies. */
  if (decision.decision === 'send' && a.ruleId === 'potential_compromise') {
    decision = { ...decision, decision: 'escalate', reason: 'multiple_security_signals' };
  }

  /* Issue lifecycle: one persistent row per (address, rule). Resolved
     evaluations close it (reminders stop); sends mark it notified; other
     evaluations just refresh its latest signals. Best-effort if the table
     is not migrated in this environment. */
  const issueKey = `${norm(a.toEmail)}:${a.ruleId}`;
  const issueSignals = {
    decision: decision.decision,
    confidence: decision.confidence,
    reason: decision.reason,
    count: a.count,
    threshold: rule.threshold,
    windowMinutes: rule.windowMinutes,
  } as never;
  try {
    const issues = (prisma as any).behavioralIssue;
    if (issues) {
      if (a.resolved) {
        await issues.updateMany({
          where: { issueKey, status: { in: ['open', 'notified'] } },
          data: { status: 'resolved', resolvedAt: new Date(), signals: issueSignals },
        });
      } else if (decision.decision === 'send' || decision.decision === 'escalate') {
        await issues.upsert({
          where: { issueKey },
          create: {
            issueKey, email: norm(a.toEmail), userId: a.userId ?? null, ruleId: a.ruleId,
            status: 'notified', count: a.count, signals: issueSignals, notifiedAt: new Date(),
          },
          update: { userId: a.userId ?? undefined, status: 'notified', count: a.count, lastSeenAt: new Date(), notifiedAt: new Date(), resolvedAt: null, signals: issueSignals },
        });
      } else {
        await issues.upsert({
          where: { issueKey },
          create: { issueKey, email: norm(a.toEmail), userId: a.userId ?? null, ruleId: a.ruleId, status: 'open', count: a.count, signals: issueSignals },
          update: { count: a.count, lastSeenAt: new Date(), signals: issueSignals },
        });
      }
    }
  } catch { /* lifecycle bookkeeping never blocks the mail */ }

  await recordDecision({
    ruleId: a.ruleId,
    decision,
    count: a.count,
    threshold: rule.threshold,
    windowMinutes: rule.windowMinutes,
    toEmail,
    userId: a.userId ?? null,
    templateSlug: a.templateSlug,
  });
  if (decision.decision !== 'send' && decision.decision !== 'escalate') return false;
  const mailbox = a.mailbox ? norm(a.mailbox) : await primaryMailbox(a.userId ?? null, toEmail);

  /* One letter per template per half-day. Two scans (the AI sweep and the
     per-user brain) can analyse the same account a second apart, and each
     used to send its own copy of the same help mail — the log has two
     `security_activity_assistance` mails to one address 20ms apart. The rule
     is per template, so a genuine second kind of help still goes out. */
  if (!a.force) {
    const recent = await prisma.email_jobs.count({
      where: {
        templateSlug: a.templateSlug,
        createdAt: { gte: new Date(Date.now() - 12 * 3600_000) },
        status: { notIn: ['failed', 'error'] },
        ...(a.userId ? { userId: a.userId } : { toEmail: mailbox }),
      },
    }).catch(() => 0);
    if (recent > 0) return false;
  }

  if (a.templateSlug === 'onboarding_assistance') {
    a.variables.onboardingBody ??= 'Completing this step takes a moment in settings and makes your account easier to recover.';
    a.variables.actionLabel ??= 'Continue setup';
    a.variables.incompleteItem ??= 'getting started';
  }
  /* Autonomous content: AI writes subject and body for every behavioral
     mail when it is configured. Drafts already made by analysis are
     reused; otherwise generate now from rule facts only. When AI is not
     configured or fails (other than a rate limit, which retries the job
     in 5/10 min), the enriched fixed template goes out instead — a
     complete letter either way, so no behavioral mail ever waits on a
     human or on the model being up. Mandatory transactional mail
     (codes, resets) is a separate path and never held here. */
  const sender = a.sender ?? senderForTemplate(a.templateSlug);
  const sendFixedTemplate = async (reason: string): Promise<boolean> => {
    await recordDecision({
      ruleId: a.ruleId,
      decision: { decision: 'send', confidence: 'low', reason },
      count: a.count, threshold: rule.threshold, windowMinutes: rule.windowMinutes,
      toEmail, userId: a.userId ?? null, templateSlug: a.templateSlug,
    });
    const res = await sendTemplateEmail(mailbox, a.templateSlug, { ...a.variables }, {
      fromEmail: sender.fromEmail, fromName: sender.fromName,
      userId: a.userId ?? undefined,
      metadata: { behavioralRule: a.ruleId, issueKey: `${a.ruleId}:${mailbox}`, count: a.count, aiGenerated: false, fallback: reason },
    }).catch(() => null);
    return !!res?.success;
  };
  let aiCopy = a.aiCopy;
  if (!aiCopy) {
    if (!isEmailAiConfigured()) return sendFixedTemplate('template_fallback_ai_unconfigured');
    try {
      const copy = await generateEmailCopy({
        task: 'generate', effort: 'cheap',
        event: `account help after ${a.ruleId}`,
        instruction: [
          'Write a clear account-help email of 110 to 170 words.',
          'Open with exactly what was noticed, with counts and timeframes.',
          'Then give 2 or 3 bullet steps to take now, one closing line, and a signature block.',
          'Use only these facts:', JSON.stringify({
            pattern: a.ruleId, count: a.count, threshold: rule.threshold,
            windowMinutes: rule.windowMinutes, incompleteItem: a.variables.incompleteItem || null,
            actionUrl: a.variables.actionUrl || null,
          }),
          'Include one button block when an actionUrl is given.',
          'Never claim the account was hacked or that someone else signed in.',
          'Never use "action needed", "urgent" or "act now" in the subject unless a security step is required today — most of these mails describe optional housekeeping.',
          'Never ask for a password or code. Keep the next step obvious.',
        ].join(' '),
      });
      aiCopy = { subject: copy.subject, blocks: copy.blocks };
    } catch (err) {
      /* Every AI failure falls back to the complete fixed template —
         rate limits included. A deterministic letter now beats an
         AI letter after a 5/10-minute retry that may never come
         (quota resets daily; the job would dead-letter). */
      return sendFixedTemplate(
        isRateLimitedError(err) ? 'template_fallback_ai_rate_limited' : 'template_fallback_ai_failed',
      );
    }
  }
    if (aiCopy) {
    /* This path renders the mail itself instead of going through
       sendTemplateEmail, so it must supply the two things that entry point
       normally adds: the signed unsubscribe link for non-essential mail, and
       no "generated by AI" disclaimer on our own account mail (every fact in
       it is ours; the model only wrote the sentences). */
    const unsub = await import('@/features/email/emailPrefs')
      .then((m) => m.buildUnsubscribeUrl(mailbox))
      .catch(() => null);
    const rendered = renderEmailCopy(
      { subject: calmSubject(a.templateSlug, aiCopy.subject), blocks: aiCopy.blocks },
      {
        tone: behavioralToneForTemplate(a.templateSlug, aiCopy.tone),
        actionUrl: a.variables.actionUrl || undefined,
        unsubscribeUrl: unsub || '',
        aiGeneratedNote: false,
        logo: '',
      },
    );
    const res = await sendEmail(mailbox, rendered.subject, rendered.html, {
      fromEmail: sender.fromEmail, fromName: sender.fromName,
      templateName: a.templateSlug,
      userId: a.userId ?? undefined,
      metadata: { behavioralRule: a.ruleId, issueKey: `${a.ruleId}:${mailbox}`, count: a.count, aiGenerated: true },
    });
    return !!res.success;
  }
  return false;
}

/** After a failed password login: failures stacking up with no success between. */
export async function evaluateRepeatedRecoveryFailures(args: {
  email: string;
  userId?: string | null;
}): Promise<void> {
  try {
    const cfg = await getBehavioralConfig();
    const rule = cfg.rules.repeated_recovery_attempts;
    if (!cfg.enabled || !rule.enabled) return;
    const toEmail = norm(args.email);
    const userId = args.userId ?? (await resolveUserId(toEmail));
    const since = new Date(Date.now() - rule.windowMinutes * 60_000);
    const completed = userId
      ? await prisma.activityEvent
          .findFirst({
            where: { userId, kind: 'auth.recovery_login', createdAt: { gte: since } },
            orderBy: { createdAt: 'desc' },
            select: { createdAt: true },
          })
          .catch(() => null)
      : null;
    const floor = completed?.createdAt ?? since;
    const or: Record<string, unknown>[] = [
      { metadata: { path: ['email'], equals: toEmail } },
    ];
    if (userId) or.push({ userId });
    const count = await prisma.activityEvent
      .count({
        where: {
          kind: 'auth.recovery_login_failed',
          createdAt: { gte: floor },
          OR: or,
        },
      })
      .catch(() => 0);
    await consider({
      cfg,
      ruleId: 'repeated_recovery_attempts',
      templateSlug: 'recovery_assistance',
      toEmail,
      userId,
      count,
      resolved: false,
      sender: senderForTemplate('recovery_assistance'),
      variables: { count: String(count), actionUrl: `${getAccountsBaseUrl()}/login` },
    });
  } catch (e) { if (isRateLimitedError(e)) throw e; /* swallow */ }
}

/** After an OTP/code mail goes out: repeated requests, still unverified? */
export async function evaluateRepeatedOtp(args: { email: string; userId?: string | null }): Promise<void> {
  try {
    const cfg = await getBehavioralConfig();
    const rule = cfg.rules.repeated_otp_requests;
    if (!cfg.enabled || !rule.enabled) return;
    const toEmail = norm(args.email);
    const userId = args.userId ?? (await resolveUserId(toEmail));
    const since = new Date(Date.now() - rule.windowMinutes * 60_000);
    const count = await countJobs({
      templates: ['signup_otp', 'login_otp', 'verify_email'],
      toEmail,
      since,
      userId,
    });
    /* Resolved = the address is verified now, or a success landed in-window. */
    let resolved = false;
    if (userId) {
      const verified = await prisma.userEmail
        .findFirst({ where: { userId, verifiedAt: { not: null } }, select: { id: true } })
        .catch(() => null);
      resolved = !!verified;
      if (!resolved) {
        const success = await prisma.activityEvent
          .count({
            where: {
              userId,
              createdAt: { gte: since },
              kind: { in: ['auth.login_otp_success', 'auth.otp_login'] },
            },
          })
          .catch(() => 0);
        resolved = success > 0;
      }
    }
    await consider({
      cfg,
      ruleId: 'repeated_otp_requests',
      templateSlug: 'otp_assistance',
      toEmail,
      userId,
      count,
      resolved,
      sender: senderForTemplate('otp_assistance'),
      variables: { count: String(count), actionUrl: `${getAccountsBaseUrl()}/login` },
    });
    /* Repeated expiration: codes sent in the rule window but older than the
       15-minute life of a fresh code, with no verification since. */
    const expRule = cfg.rules.repeated_otp_expiration;
    if (expRule.enabled) {
      const expSince = new Date(Date.now() - expRule.windowMinutes * 60_000);
      const freshSince = new Date(Date.now() - 15 * 60_000);
      const [inWindow, fresh] = await Promise.all([
        countJobs({ templates: ['signup_otp', 'login_otp', 'verify_email'], toEmail, since: expSince, userId }),
        countJobs({ templates: ['signup_otp', 'login_otp', 'verify_email'], toEmail, since: freshSince, userId }),
      ]);
      const likelyExpired = Math.max(0, inWindow - fresh);
      await consider({
        cfg,
        ruleId: 'repeated_otp_expiration',
        templateSlug: 'otp_assistance',
        toEmail,
        userId,
        count: likelyExpired,
        resolved,
        sender: senderForTemplate('otp_assistance'),
        variables: { count: String(likelyExpired), actionUrl: `${getAccountsBaseUrl()}/login` },
      });
    }
  } catch (e) { if (isRateLimitedError(e)) throw e; /* assistance never breaks the send that triggered it */ }
}

/** After a failed password login: failures stacking up with no success between. */
export async function evaluateFailedLogins(args: { userId: string; email: string }): Promise<void> {
  try {
    const cfg = await getBehavioralConfig();
    const rule = cfg.rules.failed_login_attempts;
    if (!cfg.enabled || !rule.enabled) return;
    const since = new Date(Date.now() - rule.windowMinutes * 60_000);
    const lastSuccess = await prisma.userLogin
      .findFirst({ where: { userId: args.userId, success: true, createdAt: { gte: since } }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } })
      .catch(() => null);
    const floor = lastSuccess?.createdAt ?? since;
    const count = await prisma.userLogin
      .count({ where: { userId: args.userId, success: false, createdAt: { gte: floor } } })
      .catch(() => 0);
    await consider({
      cfg,
      ruleId: 'failed_login_attempts',
      templateSlug: 'login_assistance',
      toEmail: args.email,
      userId: args.userId,
      count,
      resolved: false,
      sender: senderForTemplate('login_assistance'),
      variables: { count: String(count), actionUrl: `${getAccountsBaseUrl()}/login/forgot` },
    });
  } catch (e) { if (isRateLimitedError(e)) throw e; /* swallow */ }
}

/** After a reset mail goes out: repeated requests, still no completed reset. */
export async function evaluateResetRequests(args: { email: string; userId?: string | null }): Promise<void> {
  try {
    const cfg = await getBehavioralConfig();
    const rule = cfg.rules.repeated_password_resets;
    if (!cfg.enabled || !rule.enabled) return;
    const toEmail = norm(args.email);
    const userId = args.userId ?? (await resolveUserId(toEmail));
    const since = new Date(Date.now() - rule.windowMinutes * 60_000);
    const completed = userId
      ? await prisma.activityEvent
          .findFirst({
            where: { userId, kind: 'auth.reset_completed', createdAt: { gte: since } },
            orderBy: { createdAt: 'desc' },
            select: { createdAt: true },
          })
          .catch(() => null)
      : null;
    const floor = completed?.createdAt ?? since;
    const count = await prisma.activityEvent
      .count({
        where: {
          kind: 'auth.reset_requested',
          createdAt: { gte: floor },
          metadata: { path: ['email'], equals: toEmail },
        },
      })
      .catch(() => 0);
    await consider({
      cfg,
      ruleId: 'repeated_password_resets',
      templateSlug: 'password_reset_assistance',
      toEmail,
      userId,
      count,
      resolved: false,
      sender: senderForTemplate('password_reset_assistance'),
      variables: { count: String(count), actionUrl: `${getAccountsBaseUrl()}/login/forgot` },
    });
  } catch (e) { if (isRateLimitedError(e)) throw e; /* swallow */ }
}

export interface SweepResult {
  scanned: number;
  sent: number;
  suppressed: number;
}

/**
 * The unfinished-journey sweep (runs daily via the cron job-gate, and on
 * demand from the admin panel): accounts that registered but never verified,
 * never finished their profile, asked for recovery and never completed it,
 * or kept hitting errors.
 */
export async function runIncompleteJourneySweep(limit = 50): Promise<SweepResult> {
  const cfg = await getBehavioralConfig();
  const result: SweepResult = { scanned: 0, sent: 0, suppressed: 0 };
  if (!cfg.enabled) return result;
  const cutoff = hoursAgo(cfg.incompleteAfterHours);
  const tally = async (sent: boolean) => {
    result.scanned += 1;
    if (sent) result.sent += 1;
    else result.suppressed += 1;
  };

  // 1) Registered but email still unverified.
  if (cfg.rules.incomplete_verification.enabled) {
    const users = await prisma.user
      .findMany({
        where: {
          status: 'active',
          createdAt: { lt: cutoff },
          emails: { some: { verifiedAt: null, OR: [{ kind: 'primary' }, { isDefault: true }] } },
        },
        select: { id: true, email: true, emails: { select: { address: true, verifiedAt: true } } },
        orderBy: { createdAt: 'asc' },
        take: limit,
      })
      .catch(() => []);
    for (const u of users as any[]) {
      const mailbox = u.emails?.find((e: any) => e.verifiedAt)?.address || u.email;
      const sent = await consider({
        cfg,
        ruleId: 'incomplete_verification',
        templateSlug: 'onboarding_assistance',
        toEmail: mailbox,
        userId: u.id,
        count: 1,
        resolved: false,
        sender: senderForTemplate('onboarding_assistance'),
        variables: {
          actionUrl: `${getDashboardBaseUrl()}/settings`,
          incompleteItem: 'email verification',
          onboardingBody: 'Confirm your email address so we can reach you about sign-ins and account recovery. It takes a moment in settings.',
          actionLabel: 'Verify my email',
        },
      }).catch((e) => { if (isRateLimitedError(e)) throw e; return false; });
      await tally(sent);
    }
  }

  // 2) Verified/named profile still effectively empty.
  if (cfg.rules.incomplete_profile.enabled) {
    const users = await prisma.user
      .findMany({
        where: { status: 'active', createdAt: { lt: cutoff } },
        select: { id: true, email: true, profile: { select: { name: true, photoUrl: true } } },
        orderBy: { createdAt: 'asc' },
        take: limit * 3,
      })
      .catch(() => []);
    let done = 0;
    for (const u of users as any[]) {
      if (done >= limit) break;
      const name = (u.profile?.name || '').trim();
      if (name) continue;
      done += 1;
      const sent = await consider({
        cfg,
        ruleId: 'incomplete_profile',
        templateSlug: 'onboarding_assistance',
        toEmail: u.email,
        userId: u.id,
        count: 1,
        resolved: false,
        sender: senderForTemplate('onboarding_assistance'),
        variables: {
          actionUrl: `${getDashboardBaseUrl()}/settings`,
          incompleteItem: 'profile setup',
          onboardingBody: 'Completing this step helps friends find you and keeps your account easier to recover. It only takes a moment in settings.',
          actionLabel: 'Finish profile setup',
        },
      }).catch((e) => { if (isRateLimitedError(e)) throw e; return false; });
      await tally(sent);
    }
  }

  // 3) Recovery asked for, never completed.
  if (cfg.rules.incomplete_recovery.enabled) {
    const events = await prisma.activityEvent
      .findMany({
        where: { kind: 'auth.reset_requested', createdAt: { lt: cutoff, gte: hoursAgo(24 * 7) } },
        select: { userId: true, metadata: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 200,
      })
      .catch(() => []);
    const byEmail = new Map<string, { count: number; userId: string | null; latest: Date }>();
    for (const e of events as any[]) {
      const addr = norm(String(bodyOf(e.metadata).email || ''));
      if (!addr) continue;
      const cur = byEmail.get(addr) ?? { count: 0, userId: e.userId ?? null, latest: e.createdAt };
      cur.count += 1;
      if (e.createdAt > cur.latest) cur.latest = e.createdAt;
      if (!cur.userId && e.userId) cur.userId = e.userId;
      byEmail.set(addr, cur);
    }
    let done = 0;
    for (const [addr, info] of byEmail) {
      if (done >= limit) break;
      const completedAfter = info.userId
        ? await prisma.activityEvent
            .count({ where: { userId: info.userId, kind: 'auth.reset_completed', createdAt: { gte: info.latest } } })
            .catch(() => 0)
        : 0;
      if (completedAfter > 0) continue;
      done += 1;
      const sent = await consider({
        cfg,
        ruleId: 'incomplete_recovery',
        templateSlug: 'password_reset_assistance',
        toEmail: addr,
        userId: info.userId,
        count: info.count,
        resolved: false,
        sender: senderForTemplate('password_reset_assistance'),
        variables: { count: String(info.count), actionUrl: `${getAccountsBaseUrl()}/login/forgot` },
      }).catch((e) => { if (isRateLimitedError(e)) throw e; return false; });
      await tally(sent);
    }
  }

  // 4) Repeated application errors with no success since (support_assistance).
  if (cfg.rules.repeated_errors.enabled) {
    const rule = cfg.rules.repeated_errors;
    const since = new Date(Date.now() - rule.windowMinutes * 60_000);
    const rows = await prisma.activityEvent
      .findMany({
        where: {
          userId: { not: null },
          severity: { in: ['error', 'critical'] },
          kind: { not: DECISION_KIND },
          createdAt: { gte: since },
        },
        select: { userId: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 500,
      })
      .catch(() => []);
    const byUser = new Map<string, { count: number; latest: Date }>();
    for (const e of rows as any[]) {
      if (!e.userId) continue;
      const cur = byUser.get(e.userId) ?? { count: 0, latest: e.createdAt };
      cur.count += 1;
      if (e.createdAt > cur.latest) cur.latest = e.createdAt;
      byUser.set(e.userId, cur);
    }
    let done = 0;
    for (const [uid, info] of byUser) {
      if (done >= limit) break;
      const user = await prisma.user
        .findUnique({ where: { id: uid }, select: { email: true } })
        .catch(() => null);
      if (!user?.email) continue;
      done += 1;
      const sent = await consider({
        cfg,
        ruleId: 'repeated_errors',
        templateSlug: 'support_assistance',
        toEmail: user.email,
        userId: uid,
        count: info.count,
        resolved: false,
        sender: senderForTemplate('support_assistance'),
        variables: { count: String(info.count), actionUrl: `${getAccountsBaseUrl()}/login` },
      }).catch((e) => { if (isRateLimitedError(e)) throw e; return false; });
      await tally(sent);
    }
  }

  // 5) Incomplete registration: OTP/rescue mail went out, no account exists.
  if (cfg.rules.incomplete_registration.enabled) {
    const rows = await prisma.email_jobs
      .findMany({
        where: {
          templateSlug: { in: ['signup_otp', 'verify_email'] },
          status: { notIn: ['failed', 'error'] },
          userId: null,
          createdAt: { lt: cutoff, gte: hoursAgo(24 * 7) },
        },
        select: { toEmail: true, toAddress: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: limit * 2,
      })
      .catch(() => []);
    const byAddr = new Map<string, number>();
    for (const j of rows as any[]) {
      const addr = norm(j.toEmail || j.toAddress || '');
      if (!addr || byAddr.has(addr)) continue;
      byAddr.set(addr, 1);
    }
    let done = 0;
    for (const addr of byAddr.keys()) {
      if (done >= limit) break;
      if (await resolveUserId(addr)) continue; // account exists now — resolved
      done += 1;
      const sent = await consider({
        cfg,
        ruleId: 'incomplete_registration',
        templateSlug: 'onboarding_assistance',
        toEmail: addr,
        userId: null,
        count: 1,
        resolved: false,
        sender: senderForTemplate('onboarding_assistance'),
        variables: { actionUrl: `${getAccountsBaseUrl()}/signup`, incompleteItem: 'creating your account', onboardingBody: 'You asked for a signup code but never finished creating your account. Starting again takes a minute, and your new code will arrive by email.', actionLabel: 'Finish creating your account' },
      }).catch((e) => { if (isRateLimitedError(e)) throw e; return false; });
      await tally(sent);
    }
  }

  return result;
}

/**
 * The time-based pass behind the hourly cron: everyone with very recent
 * trouble signals (failed logins in the last hour, OTP spam in the last
 * half hour) gets re-evaluated, then the unfinished-journey sweep runs.
 * Bounded per run; caps/dedupe inside consider() keep it one-time.
 */
export async function runRecentActivitySweep(limit = 50): Promise<SweepResult> {
  const result: SweepResult = { scanned: 0, sent: 0, suppressed: 0 };
  const seen = new Set<string>();

  const failUsers = await prisma.userLogin
    .findMany({
      where: { success: false, createdAt: { gte: new Date(Date.now() - 60 * 60_000) } },
      select: { userId: true },
      distinct: ['userId'],
      take: limit,
    })
    .catch(() => []);
  for (const row of failUsers as any[]) {
    if (seen.has(row.userId)) continue;
    seen.add(row.userId);
    result.scanned += 1;
    const owner = await prisma.user.findUnique({ where: { id: row.userId }, select: { email: true } }).catch(() => null);
    await evaluateFailedLogins({ userId: row.userId, email: owner?.email || '' }).catch((e) => { if (isRateLimitedError(e)) throw e; });
  }

  const otpJobs = await prisma.email_jobs
    .findMany({
      where: {
        templateSlug: { in: ['signup_otp', 'login_otp', 'verify_email'] },
        status: { notIn: ['failed', 'error'] },
        createdAt: { gte: new Date(Date.now() - 24 * 3600_000) },
      },
      select: { toEmail: true, userId: true },
      orderBy: { createdAt: 'desc' },
      take: limit * 4,
    })
    .catch(() => []);
  for (const job of otpJobs as any[]) {
    const addr = norm(job.toEmail || '');
    if (!addr || seen.has(addr)) continue;
    seen.add(addr);
    result.scanned += 1;
    await evaluateRepeatedOtp({ email: addr, userId: job.userId ?? undefined }).catch((e) => { if (isRateLimitedError(e)) throw e; });
  }

  // Password reset requests in the last day (repeated resets / recovery).
  const resetEvents = await prisma.activityEvent
    .findMany({
      where: { kind: 'auth.reset_requested', createdAt: { gte: new Date(Date.now() - 24 * 3600_000) } },
      select: { userId: true, metadata: true },
      orderBy: { createdAt: 'desc' },
      take: limit * 2,
    })
    .catch(() => []);
  for (const e of resetEvents as any[]) {
    const addr = norm(String(bodyOf(e.metadata).email || ''));
    const key = addr || e.userId || '';
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.scanned += 1;
    await evaluateResetRequests({ email: addr || '', userId: e.userId ?? undefined }).catch((e) => { if (isRateLimitedError(e)) throw e; });
  }

  // Recovery failures in the last day.
  const recEvents = await prisma.activityEvent
    .findMany({
      where: { kind: 'auth.recovery_login_failed', createdAt: { gte: new Date(Date.now() - 24 * 3600_000) } },
      select: { userId: true, metadata: true },
      orderBy: { createdAt: 'desc' },
      take: limit * 2,
    })
    .catch(() => []);
  for (const e of recEvents as any[]) {
    const addr = norm(String(bodyOf(e.metadata).email || ''));
    const key = addr || e.userId || '';
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.scanned += 1;
    await evaluateRepeatedRecoveryFailures({ email: addr || '', userId: e.userId ?? undefined }).catch((e) => { if (isRateLimitedError(e)) throw e; });
  }

  const journeys = await runIncompleteJourneySweep(Math.min(limit, 25)).catch(() => ({ scanned: 0, sent: 0, suppressed: 0 }));
  result.sent += journeys.sent;
  result.suppressed += journeys.suppressed;
  return result;
}

/**
 * Automatic AI scan: collect users with very recent trouble signals (last
 * 24h: failed logins, OTP spam, reset requests, recovery failures, errors)
 * plus unfinished journeys older than `incompleteAfterHours`, re-check
 * each with the deterministic rules, then ask the AI (when configured) to
 * judge send / wait / ignore / escalate over the sendable candidates.
 * AI may only pick among deterministic candidates; caps, cooldowns and
 * resolution inside consider() stay final. The AI verdict is recorded as
 * an `email.behavioral_decision` row with ruleId `ai_scan` so every call
 * is auditable, and a rescan floor stops repeat calls per user. Bounded
 * by cfg.aiScanLimit / cfg.aiScanMaxCalls so a run stays small on any host.
 */
export async function runAiBehavioralScan(limit?: number): Promise<SweepResult & { aiCalls: number; aiSent: number; escalated: number }> {
  const cfg = await getBehavioralConfig();
  const result: SweepResult & { aiCalls: number; aiSent: number; escalated: number } = { scanned: 0, sent: 0, suppressed: 0, aiCalls: 0, aiSent: 0, escalated: 0 };
  if (!cfg.enabled) return result;
  const cap = Math.min(limit ?? cfg.aiScanLimit, cfg.aiScanLimit);
  const now = Date.now();
  const last24h = new Date(now - 24 * 3600_000);
  const emails = new Set<string>();
  const add = (v: unknown) => { const a = norm(String(v || '')); if (a && a.includes('@')) emails.add(a); };

  const [failRows, otpRows, resetRows, recRows, errRows, journeyUsers] = await Promise.all([
    prisma.userLogin.findMany({ where: { success: false, createdAt: { gte: last24h } }, select: { userId: true }, distinct: ['userId'], take: cap }).catch(() => []),
    prisma.email_jobs.findMany({ where: { templateSlug: { in: ['signup_otp', 'login_otp', 'verify_email'] }, status: { notIn: ['failed', 'error'] }, createdAt: { gte: last24h } }, select: { toEmail: true }, orderBy: { createdAt: 'desc' }, take: cap * 2 }).catch(() => []),
    prisma.activityEvent.findMany({ where: { kind: 'auth.reset_requested', createdAt: { gte: last24h } }, select: { metadata: true }, take: cap }).catch(() => []),
    prisma.activityEvent.findMany({ where: { kind: 'auth.recovery_login_failed', createdAt: { gte: last24h } }, select: { metadata: true }, take: cap }).catch(() => []),
    prisma.activityEvent.findMany({ where: { severity: { in: ['error', 'critical'] }, kind: { not: DECISION_KIND }, createdAt: { gte: last24h }, userId: { not: null } }, select: { userId: true }, take: cap }).catch(() => []),
    prisma.user.findMany({ where: { status: 'active', createdAt: { lt: hoursAgo(cfg.incompleteAfterHours) } }, select: { email: true }, orderBy: { createdAt: 'asc' }, take: cap }).catch(() => []),
  ]);
  for (const r of failRows as any[]) {
    const u = await prisma.user.findUnique({ where: { id: r.userId }, select: { email: true } }).catch(() => null);
    add(u?.email);
  }
  for (const r of otpRows as any[]) add(r.toEmail);
  for (const r of [...(resetRows as any[]), ...(recRows as any[])]) add(bodyOf(r.metadata).email);
  for (const r of errRows as any[]) {
    const u = await prisma.user.findUnique({ where: { id: r.userId }, select: { email: true } }).catch(() => null);
    add(u?.email);
  }
  for (const r of journeyUsers as any[]) add(r.email);
  // Bulk-activity users: 3 or more activities in the last 6 hours means the
  // account did something worth a look, even with no trouble signal. This is
  // what keeps the loop covering every active user with no staff trigger.
  const bulkRows = await prisma.$queryRaw<Array<{ user_id: string }>>`
    SELECT "user_id" FROM "public"."activity_events"
    WHERE "user_id" IS NOT NULL AND "kind" <> ${DECISION_KIND}
      AND "created_at" >= NOW() - INTERVAL '6 hours'
    GROUP BY "user_id" HAVING COUNT(*) >= 3 LIMIT ${cap}`.catch(() => []);
  for (const r of bulkRows as any[]) {
    const u = await prisma.user.findUnique({ where: { id: r.user_id }, select: { email: true } }).catch(() => null);
    add(u?.email);
  }
  // Tip candidates: older verified accounts often have zero recent trouble
  // signals but still miss a protection. Include a rotating slice so the
  // tip step runs without any admin action; caps decide the rest.
  const nowDay = Math.floor(now / 86_400_000);
  const tipUsers = await prisma.user.findMany({
    where: { status: 'active' },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
    skip: (nowDay % 7) * cap,
    take: cap,
  }).catch(() => []);
  for (const r of tipUsers as any[]) {
    const u = await prisma.user.findUnique({ where: { id: r.id }, select: { email: true } }).catch(() => null);
    add(u?.email);
  }
  // No-2FA accounts are tip candidates at any age — the tip engine decides
  // spacing and opt-in, the scan just makes sure they are seen.
  const no2faRows = await prisma.userSecurity
    .findMany({ where: { totpEnabled: false, require2FA: false }, select: { userId: true }, take: cap })
    .catch(() => []);
  for (const r of no2faRows as any[]) {
    const u = await prisma.user.findUnique({ where: { id: r.userId }, select: { email: true } }).catch(() => null);
    add(u?.email);
  }

  const aiOn = isEmailAiConfigured();
  const rescanSince = hoursAgo(cfg.aiRescanHours);
  for (const email of emails) {
    if (result.scanned >= cap) break;
    const userId = await resolveUserId(email);
    // Skip users already AI-scanned inside the rescan window (cost guard).
    if (userId) {
      const recentAi = await prisma.activityEvent.count({ where: { userId, kind: DECISION_KIND, detail: 'ai_scan', createdAt: { gte: rescanSince } } }).catch(() => 0);
      if (recentAi > 0) continue;
    }
    result.scanned += 1;
    const analysis = await analyzeEmailActivity(email, { ai: aiOn }).catch((e) => { if (isRateLimitedError(e)) throw e; return null; });
    if (!analysis) continue;
    const sendable = analysis.recommendations.filter((r) => r.action === 'send' && r.decision === 'send' && r.templateSlug);
    let verdict: BehavioralOutcome = sendable.length ? 'send' : 'wait';
    let chosen = sendable[0] ?? null;
    if (aiOn && result.aiCalls < cfg.aiScanMaxCalls && analysis.recommendations.some((r) => r.count > 0)) {
      try {
        result.aiCalls += 1;
        const ai = await analyzeBehavioralSummary(
          {
            account: analysis.account,
            signals: Object.fromEntries(Object.entries(analysis.signals).filter(([, v]) => v > 0)),
            candidates: sendable.map((r) => ({ ruleId: r.ruleId, template: r.templateSlug, count: r.count, threshold: r.threshold })),
          },
          [...new Set(sendable.map((r) => r.templateSlug as string))],
        );
        if (ai) {
          if (ai.verdict === 'send') { const pick = sendable.find((r) => r.templateSlug === ai.template); if (pick) chosen = pick; verdict = 'send'; }
          else if (ai.verdict === 'escalate') verdict = 'escalate';
          else verdict = 'ignore';
        }
      } catch (e) { if (isRateLimitedError(e)) throw e; /* deterministic choice stands */ }
    }
    /* Important deterministic sends survive an AI "ignore": the model
       advises, security rules decide. */
    if (verdict !== 'send' && verdict !== 'escalate') {
      const important = sendable.find((r) => isImportantRule(r.ruleId));
      if (important) { chosen = important; verdict = 'send'; }
    }
    await prisma.activityEvent.create({
      data: {
        userId: analysis.userId,
        kind: DECISION_KIND,
        title: `Behavioral AI scan: ${verdict}`,
        detail: 'ai_scan',
        severity: verdict === 'escalate' ? 'critical' : verdict === 'send' ? 'warning' : 'info',
        metadata: { ruleId: 'ai_scan', decision: verdict, email, signals: analysis.signals, aiConfigured: aiOn, senderFamily: (analysis as any).sender?.family ?? null, rangeMinutes: (analysis as any).activityRange?.minutes ?? null, aiVerdict: (analysis as any).aiAnalysis?.verdict ?? null } as never,
      },
    }).catch(() => {});
    if (verdict === 'escalate') { result.escalated += 1; continue; }
    // Tip step: only when no trouble mail is going out this cycle. Uses the
    // real tips engine (one unsent tip, own 3-21 day spacing, own opt-in
    // prefs) and the scam guard via consider() caps is skipped on purpose:
    // tips already enforce spacing and stop when the setting is fixed.
    if (verdict !== 'send' || !chosen) {
      result.suppressed += 1;
      if (analysis.userId) {
        try {
          const { sendNextTipForUser } = await import('@/features/users/tips');
          const anyRecent = await countJobs({ templates: ASSISTANCE_TEMPLATES, toEmail: email, since: hoursAgo(24), userId: analysis.userId });
          if (anyRecent === 0) {
            const tipped = await sendNextTipForUser(analysis.userId).catch((e) => { if (isRateLimitedError(e)) throw e; return false; });
            if (tipped) result.sent += 1;
          }
        } catch (e) { if (isRateLimitedError(e)) throw e; /* tip step never blocks the scan */ }
      }
      continue;
    }
    const draft: any = (analysis as any).ai?.draft;
    const sentOk = await sendBehavioralRecommendation({
      email,
      recommendation: { ...chosen, variables: { ...chosen.variables, activityRange: (analysis as any).activityRange?.label ?? '' } },
      mailbox: analysis.mailbox,
      sender: (analysis as any).sender ?? undefined,
      aiCopy: draft?.subject && Array.isArray(draft.blocks) ? { subject: draft.subject, blocks: draft.blocks, tone: (analysis as any).aiAnalysis?.tone || urgencyTone((analysis as any).aiAnalysis?.urgency) } : undefined,
    }).catch((e) => { if (isRateLimitedError(e)) throw e; return false; });
    if (sentOk) { result.sent += 1; result.aiSent += 1; } else result.suppressed += 1;
  }
  return result;
}

export interface ActivityRange { minutes: number; label: string }

/** Repeat-spam guard, pure and unit-tested: true when a behavioral mail to
    this address must be held because one went out too recently. The floor
    is 6 hours for any mail and the rule cooldown for the same issue, so an
    unsafe config (zero cooldown, huge weekly cap) can never flood a user. */
export function spamGuardBlocked(args: {
  sentAnyInGuard: number;
  sentSameInGuard: number;
  cooldownHours: number;
}): boolean {
  const guardHours = Math.max(6, args.cooldownHours || 0);
  void guardHours;
  return args.sentAnyInGuard >= 1 || args.sentSameInGuard >= 1;
}

/** Tightest window that still contains the whole counted burst, by oldest signal age. */
export function chooseActivityRange(agesMinutes: number[]): ActivityRange {
  const oldest = agesMinutes.length ? Math.max(...agesMinutes) : Infinity;
  if (oldest <= 15) return { minutes: 15, label: 'last 15 minutes' };
  if (oldest <= 60) return { minutes: 60, label: 'last hour' };
  if (oldest <= 1440) return { minutes: 1440, label: 'last 24 hours' };
  return { minutes: 10080, label: 'last 7 days' };
}

const SENDER_BY_TEMPLATE: Record<string, string> = {
  otp_assistance: 'code',
  login_assistance: 'security',
  password_reset_assistance: 'security',
  recovery_assistance: 'security',
  security_activity_assistance: 'security',
  onboarding_assistance: 'brand',
  support_assistance: 'support',
};

/** The sending mailbox for a mail: AI choice wins when valid, else the
    template's family. Addresses mirror email.ts DOMAIN_FROM env overrides. */
export function senderForTemplate(
  templateSlug: string,
  aiSender?: string | null,
): { fromEmail: string; fromName: string; family: string } {
  const families: Record<string, { env: string; email: string; name: string }> = {
    security: { env: 'EMAIL_SECURITY_FROM', email: 'security@tirbeo.com', name: 'Tirbeo Security' },
    code: { env: 'EMAIL_CODE_FROM', email: 'code@mails.tirbeo.com', name: 'Tirbeo' },
    support: { env: 'EMAIL_SUPPORT_FROM', email: 'support@tirbeo.com', name: 'Tirbeo Support' },
    account: { env: 'EMAIL_ACCOUNT_FROM', email: 'account@users.tirbeo.com', name: 'Tirbeo Accounts' },
    brand: { env: 'EMAIL_HELLO_FROM', email: 'hello@tirbeo.com', name: 'Tirbeo' },
  };
  const family = aiSender && families[aiSender] ? aiSender : (SENDER_BY_TEMPLATE[templateSlug] ?? 'brand');
  const f = families[family];
  return { fromEmail: process.env[f.env] || f.email, fromName: f.name, family };
}

/**
 * The brain pass for one address: full activity analysis (recency-weighted
 * signals + recent events), AI verdict over template/tone/sender/range,
 * AI-written copy when available, then a deterministic-validated send.
 * Falls back to the deterministic top recommendation whenever AI is
 * unconfigured or silent, so alerts never depend on the model being up.
 */
export async function runBehavioralBrainForEmail(
  email: string,
  opts: { force?: boolean } = {},
): Promise<boolean> {
  const analysis: any = await analyzeEmailActivity(email, { ai: true }).catch((e) => { if (isRateLimitedError(e)) throw e; return null; });
  if (!analysis) return false;
  /* Watermark: this pass analyzed everything up to now, so the bulk
     trigger counts only activities after this row. The AI scan's rescan
     guard reads the same row — one analysis, one clock. */
  if (analysis.userId) {
    await prisma.activityEvent.create({
      data: {
        userId: analysis.userId,
        kind: DECISION_KIND,
        title: 'Behavioral AI scan (brain): checked',
        detail: 'ai_scan',
        severity: 'info',
        metadata: { ruleId: 'ai_scan', method: 'brain', needScore: analysis.needScore ?? null, signals: analysis.signals ?? {} } as never,
      },
    }).catch(() => {});
  }
  const aiVerdict = analysis.aiAnalysis?.verdict as string | undefined;
  const aiRec = aiVerdict === 'send' || aiVerdict === 'escalate'
    ? analysis.recommendations.find(
        /* decision must be 'send', not just action: two rules can share a
           template (failed_login_attempts vs failed_logins_then_success
           both ride login_assistance), and the first match by template
           alone can be a below-threshold 'wait' that silently eats the
           sendable pattern behind it. */
        (r: BehavioralRecommendation) => r.templateSlug === analysis.aiAnalysis!.template && r.action === 'send' && r.decision === 'send' && r.count > 0,
      )
    : null;
  const deterministicTop: BehavioralRecommendation | null = analysis.topRecommendation ?? null;
  const rec: BehavioralRecommendation | null =
    aiRec ??
    (analysis.aiAnalysis
      ? deterministicTop && isImportantRule(deterministicTop.ruleId)
        ? deterministicTop
        : null
      : deterministicTop);
  if (!rec?.templateSlug) {
    if (analysis.userId) {
      try {
        const { sendNextTipForUser } = await import('@/features/users/tips');
        return await sendNextTipForUser(analysis.userId).catch(() => false);
      } catch { return false; }
    }
    return false;
  }
  return sendBehavioralRecommendation({
    email,
    urgency: analysis.aiAnalysis?.urgency,
    recommendation: rec,
    force: opts.force,
    mailbox: analysis.mailbox,
    sender: analysis.sender ?? undefined,
    aiCopy: analysis.ai?.draft?.subject && Array.isArray(analysis.ai.draft.blocks)
      ? { subject: analysis.ai.draft.subject, blocks: analysis.ai.draft.blocks, tone: analysis.aiAnalysis?.tone || urgencyTone(analysis.aiAnalysis?.urgency) }
      : undefined,
  }).catch((e) => { if (isRateLimitedError(e)) throw e; return false; });
}

/**
 * Re-check every still-open issue once: resolved ones close (inside
 * analyze), still-broken ones get a fresh brain pass. Bounded per run.
 */
export async function revisitOpenIssues(limit = 25): Promise<{ scanned: number; sent: number }> {
  const out = { scanned: 0, sent: 0 };
  const issues = (prisma as any).behavioralIssue;
  if (!issues) return out;
  const rows = await issues
    .findMany({
      where: { status: { in: ['open', 'notified'] } },
      orderBy: { lastSeenAt: 'asc' },
      select: { email: true },
      take: 200,
    })
    .catch(() => []);
  const emails = [...new Set((rows as any[]).map((r) => norm(r.email || '')).filter(Boolean))].slice(0, limit);
  for (const addr of emails) {
    out.scanned += 1;
    const sent = await runBehavioralBrainForEmail(addr).catch((e) => { if (isRateLimitedError(e)) throw e; return false; });
    if (sent) out.sent += 1;
  }
  return out;
}

export async function behavioralOverview(): Promise<{
  config: BehavioralConfig;
  last24h: { decisions: number; sent: number; suppressed: number };
  queue: { queued: number; running: number; dead: number; failed24h: number };
  issues: { open: number; notified: number; resolved24h: number };
  templates: string[];
}> {
  const since = hoursAgo(24);
  const rows = await prisma.activityEvent
    .findMany({
      where: { kind: DECISION_KIND, createdAt: { gte: since } },
      select: { metadata: true },
      take: 500,
    })
    .catch(() => []);
  let sent = 0;
  let suppressed = 0;
  for (const r of rows as any[]) {
    const d = bodyOf(r.metadata).decision;
    if (d === 'send') sent += 1;
    else if (d === 'suppress') suppressed += 1;
  }
  const jobs = (prisma as any).behavioralJob;
  const issues = (prisma as any).behavioralIssue;
  const [queued, running, dead, failed24h, openIssues, notifiedIssues, resolved24h] = await Promise.all([
    jobs?.count({ where: { status: 'queued' } }).catch(() => 0) ?? 0,
    jobs?.count({ where: { status: 'running' } }).catch(() => 0) ?? 0,
    jobs?.count({ where: { status: 'dead' } }).catch(() => 0) ?? 0,
    jobs?.count({ where: { status: 'dead', updatedAt: { gte: since } } }).catch(() => 0) ?? 0,
    issues?.count({ where: { status: 'open' } }).catch(() => 0) ?? 0,
    issues?.count({ where: { status: 'notified' } }).catch(() => 0) ?? 0,
    issues?.count({ where: { status: 'resolved', resolvedAt: { gte: since } } }).catch(() => 0) ?? 0,
  ]);
  return {
    config: await getBehavioralConfig(),
    last24h: { decisions: (rows as any[]).length, sent, suppressed },
    queue: { queued, running, dead, failed24h },
    issues: { open: openIssues, notified: notifiedIssues, resolved24h },
    templates: [...ASSISTANCE_TEMPLATES],
  };
}

export interface BehavioralRecommendation {
  ruleId: BehavioralRuleId;
  templateSlug: string | null;
  action: 'send' | 'existing' | 'none';
  count: number;
  threshold: number;
  windowMinutes: number;
  decision: BehavioralOutcome;
  confidence: BehavioralConfidence;
  reason: string;
  variables: Record<string, string>;
}

export interface EmailActivityAnalysis {
  email: string;
  userId: string | null;
  account: {
    exists: boolean;
    verified: boolean;
    createdAt: string | null;
    profileComplete: boolean;
    hasRecoveryEmail: boolean;
    has2fa: boolean;
    activeDevices: number;
    activeSessions: number;
  };
  signals: Record<string, number>;
  recommendations: BehavioralRecommendation[];
  topRecommendation: BehavioralRecommendation | null;
  needScore: number;
  templatePerformance: { template: string; sent: number; opened: number }[];
  /** Address analysis settled on (account primary mailbox). */
  mailbox: string;
  recentEvents: { kind: string; title: string; severity: string; at: string }[];
  recentLogins: { method: string; success: boolean; location: string | null; at: string }[];
  recentEmails: { templateSlug: string | null; status: string; at: string }[];
  aiAnalysis: { verdict: string; template: string; tone?: string | null; sender?: string | null; rangeMinutes?: number | null; urgency?: number | null; followUpMinutes?: number | null; rationale: string[]; includeInMail: string[]; risks: string[] } | null;
  /** Newest known activity and how long the account has been quiet since. */
  latestActivityAt: string | null;
  quietForMinutes: number;
  activityRange: ActivityRange;
  sender: { fromEmail: string; fromName: string; family: string } | null;
  ai: {
    configured: boolean;
    provider: string | null;
    draft: { subject: string; blocks: unknown[] } | null;
  };
  generatedAt: string;
}

/**
 * Per-address analysis for the admin test flow: every signal the engines
 * know about, scored against the same thresholds the live hooks use.
 * Deterministic rules decide; the optional AI pass only drafts wording
 * from sanitized aggregate counts (no address, no codes, no secrets).
 */
export async function analyzeEmailActivity(
  rawEmail: string,
  opts: { ai?: boolean } = {},
): Promise<EmailActivityAnalysis> {
  const cfg = await getBehavioralConfig();
  const email = norm(rawEmail);
  const userId = await resolveUserId(email);
  const now = Date.now();
  const since = (mins: number) => new Date(now - mins * 60_000);

  const account = {
    exists: false,
    verified: false,
    createdAt: null as string | null,
    profileComplete: false,
    hasRecoveryEmail: false,
    has2fa: false,
    activeDevices: 0,
    activeSessions: 0,
  };
  if (userId) {
    const u = await prisma.user
      .findUnique({
        where: { id: userId },
        select: {
          createdAt: true,
          profile: { select: { name: true, photoUrl: true } },
          security: { select: { totpEnabled: true, require2FA: true } },
          emails: { select: { kind: true, isDefault: true, verifiedAt: true } },
          devices: { where: { status: 'active' }, select: { id: true } },
          passkeys: { select: { id: true } },
          sessions: { where: { status: 'active' }, select: { id: true } },
        },
      })
      .catch(() => null) as any;
    if (u) {
      account.exists = true;
      account.verified = u.emails?.some((e: any) => e.verifiedAt) ?? false;
      account.createdAt = u.createdAt ? new Date(u.createdAt).toISOString() : null;
      account.profileComplete = !!(u.profile?.name || '').trim();
      account.hasRecoveryEmail = (u.emails || []).some((e: any) => e.kind === 'recovery' && e.verifiedAt);
      account.has2fa = !!(u.security?.totpEnabled || u.security?.require2FA || (u.passkeys || []).length);
      account.activeDevices = (u.devices || []).length;
      account.activeSessions = (u.sessions || []).length;
    }
  }

  const jobs = (templates: string[], mins: number) =>
    countJobs({ templates, toEmail: email, since: since(mins), userId });
  const events = (kinds: string[], mins: number) => {
    const or: Record<string, unknown>[] = [{ metadata: { path: ['email'], equals: email } }];
    if (userId) or.push({ userId });
    return prisma.activityEvent
      .count({ where: { kind: { in: kinds }, createdAt: { gte: since(mins) }, OR: or } })
      .catch(() => 0);
  };

  const [
    otp30, otp24, otp15m, magic24, failed60, failed24, loginOk24, logouts24,
    resetReq24, resetDone24, verifyFails24, recoveryFails24, emailChanges7d,
    secChanges24, errorEvents24, suspicious24,
  ] = await Promise.all([
    jobs(['signup_otp', 'login_otp', 'verify_email'], 30),
    jobs(['signup_otp', 'login_otp', 'verify_email'], 1440),
    jobs(['signup_otp', 'login_otp', 'verify_email'], 15),
    jobs(['magic_link'], 1440),
    userId ? prisma.userLogin.count({ where: { userId, success: false, createdAt: { gte: since(60) } } }).catch(() => 0) : 0,
    userId ? prisma.userLogin.count({ where: { userId, success: false, createdAt: { gte: since(1440) } } }).catch(() => 0) : 0,
    userId ? prisma.userLogin.count({ where: { userId, success: true, createdAt: { gte: since(1440) } } }).catch(() => 0) : 0,
    events(['auth.logout'], 1440),
    events(['auth.reset_requested'], 1440),
    userId ? prisma.activityEvent.count({ where: { kind: 'auth.reset_completed', userId, createdAt: { gte: since(1440) } } }).catch(() => 0) : 0,
    events(['user.email_verify_failed', 'auth.reset_verify_failed', 'auth.otp_login_failed'], 1440),
    events(['auth.recovery_login_failed'], 1440),
    events(['user.email_changed'], 10080),
    userId
      ? prisma.activityEvent
          .count({ where: { userId, createdAt: { gte: since(1440) }, kind: { startsWith: 'security.' } } })
          .catch(() => 0)
      : 0,
    userId
      ? prisma.activityEvent
          .count({ where: { userId, createdAt: { gte: since(1440) }, severity: { in: ['error', 'critical'] } } })
          .catch(() => 0)
      : 0,
    jobs(['suspicious_login'], 1440),
  ]);

  const loginRows = userId
    ? await prisma.userLogin
        .findMany({ where: { userId, createdAt: { gte: since(1440) } }, select: { ipAddress: true, userAgent: true }, take: 200 })
        .catch(() => [])
    : [];
  const distinctIps = new Set((loginRows as any[]).map((r) => r.ipAddress).filter(Boolean)).size;
  const distinctUas = new Set((loginRows as any[]).map((r) => r.userAgent).filter(Boolean)).size;
  const allEvents24 = userId
    ? await prisma.activityEvent.count({ where: { userId, createdAt: { gte: since(1440) } } }).catch(() => 0)
    : 0;

  const failedPrev5h = userId
    ? await prisma.userLogin
        .count({ where: { userId, success: false, createdAt: { gte: since(360), lt: since(60) } } })
        .catch(() => 0)
    : 0;
  const assistanceJobs30 = await prisma.email_jobs
    .findMany({
      where: { templateSlug: { in: [...ASSISTANCE_TEMPLATES] }, toEmail: email, createdAt: { gte: since(43200) }, status: { notIn: ['failed', 'error'] } },
      select: { id: true, templateSlug: true },
      take: 50,
    })
    .catch(() => []);
  const assistanceJobs30Full = assistanceJobs30 as any[];
  const openedJobIds = new Set<string>();
  if (assistanceJobs30Full.length) {
    const dels = await prisma.email_deliveries
      .findMany({ where: { jobId: { in: assistanceJobs30Full.map((j) => j.id) }, openedAt: { not: null } }, select: { jobId: true } })
      .catch(() => []);
    for (const d of dels as any[]) openedJobIds.add(d.jobId);
  }
  const templatePerformance: { template: string; sent: number; opened: number }[] = [];
  {
    const byTemplate = new Map<string, { sent: number; opened: number }>();
    for (const j of assistanceJobs30Full) {
      const t = j.templateSlug || 'unknown';
      const cur = byTemplate.get(t) ?? { sent: 0, opened: 0 };
      cur.sent += 1;
      if (openedJobIds.has(j.id)) cur.opened += 1;
      byTemplate.set(t, cur);
    }
    for (const [template, v] of byTemplate) templatePerformance.push({ template, ...v });
  }
  const assistanceOpened30d = openedJobIds.size;

  const signals: Record<string, number> = {
    otpRequests30m: otp30,
    otpRequests24h: otp24,
    otpLikelyExpired: Math.max(0, otp24 - otp15m),
    magicLinkRequests24h: magic24,
    failedLogins60m: failed60,
    failedLogins24h: failed24,
    successfulLogins24h: loginOk24,
    logouts24h: logouts24,
    resetRequests24h: resetReq24,
    resetCompleted24h: resetDone24,
    verificationFailures24h: verifyFails24,
    recoveryFailures24h: recoveryFails24,
    emailChanges7d,
    securityChanges24h: secChanges24,
    errorEvents24h: errorEvents24,
    suspiciousAlerts24h: suspicious24,
    distinctIps24h: distinctIps,
    distinctDevices24h: distinctUas,
    activityEvents24h: allEvents24,
    failedLoginsPrev5h: failedPrev5h,
    assistanceOpened30d,
  };

  const accounts = getAccountsBaseUrl();
  const dashboard = getDashboardBaseUrl();
  const sentCache = new Map<string, { inCooldown: number; same7d: number }>();
  const sentFor = async (template: string, cooldownHours: number) => {
    const key = `${template}:${cooldownHours}`;
    const hit = sentCache.get(key);
    if (hit) return hit;
    const [inCooldown, same7d] = await Promise.all([
      countJobs({ templates: [template], toEmail: email, since: hoursAgo(cooldownHours), userId }),
      countJobs({ templates: [template], toEmail: email, since: hoursAgo(24 * 7), userId }),
    ]);
    const v = { inCooldown, same7d };
    sentCache.set(key, v);
    return v;
  };
  const global7d = await countJobs({ templates: ASSISTANCE_TEMPLATES, toEmail: email, since: hoursAgo(24 * 7), userId });

  const recommendations: BehavioralRecommendation[] = [];
  const push = async (
    ruleId: BehavioralRuleId,
    templateSlug: string | null,
    count: number,
    resolved: boolean,
    variables: Record<string, string>,
    action: BehavioralRecommendation['action'] = 'send',
  ) => {
    const rule = cfg.rules[ruleId];
    if (!templateSlug || action !== 'send') {
      recommendations.push({
        ruleId, templateSlug, action, count, threshold: rule.threshold, windowMinutes: rule.windowMinutes,
        decision: action === 'existing' ? 'ignore' : 'wait',
        confidence: action === 'existing' ? 'high' : 'low',
        reason: action === 'existing' ? 'existing_coverage' : 'below_threshold',
        variables,
      });
      return;
    }
    const sent = await sentFor(templateSlug, rule.cooldownHours);
    const d = decideBehavioral({
      enabled: cfg.enabled && rule.enabled,
      count, threshold: rule.threshold, resolved,
      sentInCooldown: sent.inCooldown, sentSame7d: sent.same7d, sentGlobal7d: global7d,
      maxPer7Days: rule.maxPer7Days, globalPer7Days: cfg.globalPer7Days,
    });
    recommendations.push({
      ruleId, templateSlug, action, count, threshold: rule.threshold, windowMinutes: rule.windowMinutes,
      decision: d.decision, confidence: d.confidence, reason: d.reason, variables,
    });
  };

  const otpResolved = account.verified || loginOk24 > 0;
  const aged = account.createdAt
    ? new Date(account.createdAt).getTime() < Date.now() - cfg.incompleteAfterHours * 3600_000
    : false;
  const firstSignupOtp = !userId
    ? await prisma.email_jobs
        .findFirst({
          where: { templateSlug: 'signup_otp', OR: [{ toEmail: email }, { toAddress: email }] },
          orderBy: { createdAt: 'asc' },
          select: { createdAt: true },
        })
        .catch(() => null)
    : null;
  const registrationAged = !!firstSignupOtp && firstSignupOtp.createdAt.getTime() < Date.now() - cfg.incompleteAfterHours * 3600_000;
  await push('repeated_otp_requests', 'otp_assistance', otp30, otpResolved, { count: String(otp30), actionUrl: `${accounts}/login` });
  await push('otp_after_verification', 'security_activity_assistance', account.verified ? otp24 : 0, false, { count: String(otp24), actionUrl: `${dashboard}/settings/security` });
  await push('repeated_otp_expiration', 'otp_assistance', Math.max(0, otp24 - otp15m), otpResolved, { count: String(Math.max(0, otp24 - otp15m)), actionUrl: `${accounts}/login` });
  await push('repeated_verification_attempts', 'otp_assistance', verifyFails24, otpResolved, { count: String(verifyFails24), actionUrl: `${accounts}/login` });
  await push('failed_login_attempts', 'login_assistance', failed60, false, { count: String(failed60), actionUrl: `${accounts}/login/forgot` });
  await push('failed_logins_then_success', 'login_assistance', loginOk24 > 0 ? failed24 : 0, false, { count: String(failed24), actionUrl: `${accounts}/login/forgot` });
  await push('repeated_password_resets', 'password_reset_assistance', resetReq24, resetDone24 > 0, { count: String(resetReq24), actionUrl: `${accounts}/login/forgot` });
  await push('repeated_expiring_reset_links', 'password_reset_assistance', resetDone24 === 0 ? resetReq24 : 0, false, { count: String(resetReq24), actionUrl: `${accounts}/login/forgot` });
  await push('repeated_login_logout', 'security_activity_assistance', Math.min(loginOk24, logouts24), false, { count: String(Math.min(loginOk24, logouts24)), actionUrl: `${dashboard}/settings/security` });
  await push('unfamiliar_device_login', 'suspicious_login', suspicious24, false, {}, suspicious24 > 0 ? 'existing' : 'none');
  await push('incomplete_registration', 'onboarding_assistance', !userId && registrationAged ? 1 : 0, !!userId, { actionUrl: `${accounts}/signup`, incompleteItem: 'creating your account', onboardingBody: 'You asked for a signup code but never finished creating your account. Starting again takes a minute, and your new code will arrive by email.', actionLabel: 'Finish creating your account' });
  await push('incomplete_verification', 'onboarding_assistance', userId && aged && !account.verified ? 1 : 0, account.verified, { actionUrl: `${dashboard}/settings`, incompleteItem: 'email verification', onboardingBody: 'Confirm your email address so we can reach you about sign-ins and account recovery. It takes a moment in settings.', actionLabel: 'Verify my email' });
  await push('incomplete_profile', 'onboarding_assistance', userId && aged && !account.profileComplete ? 1 : 0, account.profileComplete, { actionUrl: `${dashboard}/settings`, incompleteItem: 'profile setup', onboardingBody: 'Completing this step helps friends find you and keeps your account easier to recover. It only takes a moment in settings.', actionLabel: 'Finish profile setup' });
  await push('incomplete_security_setup', 'security_tip', userId && account.verified && !account.has2fa ? 1 : 0, account.has2fa, { tipTitle: 'Turn on two-step verification', tipBody: 'Your password is currently the only thing protecting your account. Adding two-step verification takes about a minute and needs an authenticator app on your phone.', actionUrl: `${dashboard}/settings/security`, actionLabel: 'Turn on two-step verification', count: '1' });
  await push('incomplete_recovery', 'password_reset_assistance', resetReq24 > 0 && resetDone24 === 0 ? resetReq24 : 0, resetDone24 > 0, { count: String(resetReq24), actionUrl: `${accounts}/login/forgot` });
  const abandoned = Math.max(otp24, resetReq24);
  await push('repeated_abandoned_process', 'security_activity_assistance', abandoned, otpResolved || resetDone24 > 0, { count: String(abandoned), actionUrl: `${accounts}/login` });
  const unusualCount = (distinctIps >= 4 ? 1 : 0) + (distinctUas >= 4 ? 1 : 0) + (failed24 >= 3 ? 1 : 0);
  await push('unusual_account_activity', 'security_activity_assistance', unusualCount, false, { count: String(unusualCount), actionUrl: `${dashboard}/settings/security` });
  await push('multiple_device_activity', 'security_activity_assistance', Math.max(account.activeDevices, distinctUas), false, { count: String(Math.max(account.activeDevices, distinctUas)), actionUrl: `${dashboard}/settings/security` });
  await push('repeated_security_changes', 'security_activity_assistance', secChanges24 + emailChanges7d, false, { count: String(secChanges24 + emailChanges7d), actionUrl: `${dashboard}/settings/security` });
  await push('unusual_email_change_attempts', 'security_activity_assistance', emailChanges7d, false, { count: String(emailChanges7d), actionUrl: `${dashboard}/settings/security` });
  await push('repeated_recovery_attempts', 'recovery_assistance', recoveryFails24, false, { count: String(recoveryFails24), actionUrl: `${accounts}/login` });
  const compromiseSignals = [failed24 >= 3, suspicious24 > 0, secChanges24 >= 3, recoveryFails24 >= 3, distinctIps >= 4].filter(Boolean).length;
  await push('potential_compromise', 'security_activity_assistance', compromiseSignals, false, { count: String(compromiseSignals), actionUrl: `${dashboard}/settings/security` });
  await push('personalized_onboarding', 'onboarding_assistance', userId && aged && account.verified && !account.profileComplete && allEvents24 > 0 ? 1 : 0, account.profileComplete, { actionUrl: `${dashboard}/settings`, incompleteItem: 'profile setup', onboardingBody: 'Your account is ready to use. Add your name and photo to finish setup — it only takes a moment in settings.', actionLabel: 'Finish setting up' });
  await push('repeated_errors', 'support_assistance', errorEvents24, false, { count: String(errorEvents24), actionUrl: `${accounts}/login` });
  await push('inactive_session', 'onboarding_assistance', userId && abandoned > 0 ? 1 : 0, otpResolved || resetDone24 > 0, { actionUrl: `${accounts}/login`, incompleteItem: 'an unfinished sign-in', onboardingBody: 'You started signing in but did not finish. Open sign-in and request a fresh code when you are ready — nothing is locked.', actionLabel: 'Continue sign-in' });
  await push('activity_summary', 'notification_digest', allEvents24, false, {}, 'none');

  const deterministicTop = recommendations.find((r) => r.action === 'send' && r.decision === 'send') ?? null;
  let topRecommendation = deterministicTop;

  const mailbox = await primaryMailbox(userId, email);
  const [recentEventRows, recentLoginRows, recentMailRows] = userId
    ? await Promise.all([
        prisma.activityEvent
          .findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 15, select: { kind: true, title: true, severity: true, createdAt: true } })
          .catch(() => []),
        prisma.userLogin
          .findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 10, select: { method: true, success: true, location: true, createdAt: true } })
          .catch(() => []),
        prisma.email_jobs
          .findMany({ where: { OR: [{ toEmail: email }, ...(userId ? [{ userId }] : [])] }, orderBy: { createdAt: 'desc' }, take: 10, select: { templateSlug: true, status: true, createdAt: true } })
          .catch(() => []),
      ])
    : [[], [], await prisma.email_jobs
        .findMany({ where: { OR: [{ toEmail: email }, { toAddress: email }] }, orderBy: { createdAt: 'desc' }, take: 10, select: { templateSlug: true, status: true, createdAt: true } })
        .catch(() => [])];
  const recentEvents = (recentEventRows as any[]).map((e) => ({
    kind: e.kind, title: e.title, severity: String(e.severity), at: e.createdAt ? new Date(e.createdAt).toISOString() : '',
  }));
  const recentLogins = (recentLoginRows as any[]).map((l) => ({
    method: l.method, success: !!l.success, location: l.location ?? null, at: l.createdAt ? new Date(l.createdAt).toISOString() : '',
  }));
  const recentEmails = (recentMailRows as any[]).map((m) => ({
    templateSlug: m.templateSlug ?? null, status: String(m.status), at: m.createdAt ? new Date(m.createdAt).toISOString() : '',
  }));

  /* AI pass (Gemini first, per email-ai provider order): aggregate counts
     only. It may choose among the deterministic sendable candidates; it can
     never invent a template or override a resolved/disabled rule. */
  let aiAnalysis: EmailActivityAnalysis['aiAnalysis'] = null;
  let aiConfigured = false;
  let aiProvider: string | null = null;
  const aiWanted = opts.ai !== false && shouldRunAiAnalysis(signals);
  if (aiWanted) {
    try {
      aiConfigured = isEmailAiConfigured();
      aiProvider = emailAiProvider();
      const candidates = [...new Set(
        recommendations.filter((r) => r.action === 'send' && r.templateSlug && r.count > 0).map((r) => r.templateSlug as string),
      )];
      if (candidates.length) {
        const analysis = await analyzeBehavioralSummary(
          {
            account: { verified: account.verified, profileComplete: account.profileComplete, hasRecoveryEmail: account.hasRecoveryEmail, has2fa: account.has2fa, activeDevices: account.activeDevices, activeSessions: account.activeSessions },
            signals: Object.fromEntries(Object.entries(signals).filter(([, v]) => v > 0)),
            candidates: recommendations.filter((r) => r.action === 'send' && r.templateSlug && r.count > 0)
              .map((r) => ({ ruleId: r.ruleId, template: r.templateSlug, count: r.count, threshold: r.threshold, windowMinutes: r.windowMinutes, reason: r.reason })),
            recentEventKinds: recentEvents.map((e) => e.kind),
            trend: {
              failedLoginsLastHour: signals.failedLogins60m ?? 0,
              failedLoginsPrev5h: failedPrev5h,
              assistanceOpened30d,
            },
            needScore: compositeNeedScore(signals),
            templatePerformance,
          },
          candidates,
        );
        if (analysis) {
          aiAnalysis = analysis;
          if (analysis.verdict === 'send') {
            const chosen = recommendations.find((r) => r.templateSlug === analysis.template && r.action === 'send' && r.decision === 'send');
            if (chosen) topRecommendation = chosen;
          }
        }
      }
    } catch (e) { if (isRateLimitedError(e)) throw e; /* AI analysis unavailable: deterministic recommendations stand */ }
  }

  // Optional AI draft: aggregate counts only — no address, no secrets.
  let aiDraft: { subject: string; blocks: unknown[] } | null = null;
  const draftTarget =
    topRecommendation ??
    (aiAnalysis?.verdict === 'send'
      ? recommendations.find((r) => r.templateSlug === aiAnalysis!.template && r.action === 'send' && r.count >= r.threshold) ?? null
      : recommendations.find((r) => r.action === 'send' && r.templateSlug && r.count >= r.threshold) ?? null);
  if (aiWanted && draftTarget) {
    try {
      aiConfigured = isEmailAiConfigured();
      aiProvider = emailAiProvider();
      if (aiConfigured) {
        const toneForSignoff = aiAnalysis?.tone || behavioralToneForTemplate(draftTarget.templateSlug || '');
        const signOff = toneForSignoff === 'security' || toneForSignoff === 'warning'
          ? 'The Tirbeo Security team'
          : toneForSignoff === 'otp' ? 'The Tirbeo Accounts team'
          : toneForSignoff === 'support' ? 'Tirbeo Support'
          : 'The Tirbeo Team';
        const copy = await generateEmailCopy({
          task: 'generate',
          effort: 'strong',
          event: `account assistance after ${draftTarget.ruleId}`,
          instruction: 'Draft a clear account-help email of 110-170 words using ONLY the facts in the source JSON. Structure: (1) one opening line with exactly what was noticed, with counts and timeframes from includeInMail; (2) one short paragraph on what it likely means — never claim the account was hacked or that someone else signed in; (3) 2-3 bullet steps to take now; (4) a button block: its text introduces the next step and its label is that action; (5) one closing line plus a signature block containing exactly the signOff provided. Plain sentences, no hype, no emoji, no HTML. Never invent dates, times, IP addresses or device names — refer to timeframes only as given (for example \'in the last 24 hours\').',
          source: JSON.stringify({
            pattern: draftTarget.ruleId,
            count: draftTarget.count,
            threshold: draftTarget.threshold,
            windowMinutes: draftTarget.windowMinutes,
            includeInMail: aiAnalysis?.includeInMail ?? [],
            risks: aiAnalysis?.risks ?? [],
            urgency: aiAnalysis?.urgency ?? null,
            needScore: compositeNeedScore(signals),
            account: {
              verified: account.verified,
              has2fa: account.has2fa,
              hasRecoveryEmail: account.hasRecoveryEmail,
              profileComplete: account.profileComplete,
            },
            signals: Object.fromEntries(Object.entries(signals).filter(([, v]) => v > 0)),
            recentKinds: recentEvents.slice(0, 8).map((e) => e.kind),
            signOff,
          }),
        });
        aiDraft = { subject: copy.subject, blocks: copy.blocks as unknown[] };
      }
    } catch (e) { if (isRateLimitedError(e)) throw e; /* draft unavailable: the deterministic recommendation stands */ }
  }

  /* Resolution-based closing: any analysis that finds an issue resolved
     closes its row, so reminders stop without waiting for a lucky event. */
  try {
    const issues = (prisma as any).behavioralIssue;
    if (issues) {
      for (const r of recommendations) {
        if (r.reason !== 'issue_resolved') continue;
        await issues.updateMany({
          where: { issueKey: `${email}:${r.ruleId}`, status: { in: ['open', 'notified'] } },
          data: { status: 'resolved', resolvedAt: new Date() },
        }).catch(() => {});
      }
    }
  } catch { /* bookkeeping never blocks analysis */ }

  const ages = [...recentEvents.map((e) => (now - new Date(e.at).getTime()) / 60_000), ...recentLogins.map((l) => (now - new Date(l.at).getTime()) / 60_000)]
    .filter((n) => Number.isFinite(n) && n >= 0);
  const activityRange = chooseActivityRange(ages);
  const chosenSender = topRecommendation ? senderForTemplate(topRecommendation.templateSlug || '', aiAnalysis?.sender) : null;

  const latestMs = Math.max(
    0,
    ...recentEvents.map((e) => new Date(e.at).getTime()),
    ...recentLogins.map((l) => new Date(l.at).getTime()),
  );
  const latestActivityAt = latestMs > 0 ? new Date(latestMs).toISOString() : null;
  const quietForMinutes = latestMs > 0 ? Math.max(0, Math.round((now - latestMs) / 60_000)) : 0;

  return {
    email,
    userId,
    account,
    signals,
    latestActivityAt,
    quietForMinutes,
    recommendations,
    topRecommendation,
    needScore: compositeNeedScore(signals),
    templatePerformance,
    activityRange,
    sender: chosenSender,
    mailbox,
    recentEvents,
    recentLogins,
    recentEmails,
    aiAnalysis,
    ai: { configured: aiConfigured, provider: aiProvider, draft: aiDraft },
    generatedAt: new Date().toISOString(),
  };
}

/** Send the approved template for one analyzed recommendation (admin test flow). */
export async function sendBehavioralRecommendation(args: {
  email: string;
  recommendation: BehavioralRecommendation;
  force?: boolean;
  mailbox?: string;
  aiCopy?: { subject: string; blocks: EmailBlock[]; tone?: string };
  sender?: { fromEmail: string; fromName: string };
  urgency?: number;
}): Promise<boolean> {
  const cfg = await getBehavioralConfig();
  const userId = await resolveUserId(args.email);
  return consider({
    cfg,
    force: args.force,
    urgency: args.urgency,
    mailbox: args.mailbox ?? args.email,
    aiCopy: args.aiCopy,
    sender: args.sender,
    ruleId: args.recommendation.ruleId,
    templateSlug: args.recommendation.templateSlug as string,
    toEmail: args.email,
    userId,
    count: args.recommendation.count,
    resolved: false,
    variables: args.recommendation.variables,
  });
}
