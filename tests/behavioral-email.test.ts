/**
 * Engine 02 decision policy: pure threshold/cap/resolution logic and config
 * merging. Prisma and the mail sender are stubbed so the suite stays
 * hermetic — the DB-backed evaluators ride on the same decide() core.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('@/infrastructure/db/prisma', () => ({
  prisma: {
    appConfig: { findUnique: vi.fn(async () => null), upsert: vi.fn(async () => ({})) },
    activityEvent: { create: vi.fn(async () => ({})), count: vi.fn(async () => 0), findMany: vi.fn(async () => []) },
    email_jobs: { count: vi.fn(async () => 0) },
    userEmail: { findFirst: vi.fn(async () => null) },
    user: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
    userLogin: { count: vi.fn(async () => 0), findFirst: vi.fn(async () => null) },
  },
}));
vi.mock('@/features/email/email', () => ({
  sendTemplateEmailAfter: vi.fn(() => {}),
  sendTemplateEmail: vi.fn(async () => ({ success: true })),
}));

import {
  decideBehavioral,
  chooseActivityRange,
  compositeNeedScore,
  isQuietTime,
  isImportantRule,
  shouldRunAiAnalysis,
  shouldQueueBulkAnalysis,
  BULK_ACTIVITY_THRESHOLD,
  senderForTemplate,
  mergeBehavioralConfig,
  DEFAULT_BEHAVIORAL_CONFIG,
} from '../features/email/behavioral-email';
import { behavioralBackoffMs, behavioralIssueKey } from '../features/email/behavioral-worker';
import { tipTone } from '../features/users/tips';

const base = {
  enabled: true,
  count: 5,
  threshold: 4,
  resolved: false,
  sentInCooldown: 0,
  sentSame7d: 0,
  sentGlobal7d: 0,
  maxPer7Days: 2,
  globalPer7Days: 3,
};

describe('decideBehavioral', () => {
  it('sends when the pattern is over threshold and unresolved', () => {
    expect(decideBehavioral(base).decision).toBe('send');
  });

  it('waits below threshold', () => {
    const d = decideBehavioral({ ...base, count: 2 });
    expect(d.decision).toBe('wait');
    expect(d.reason).toBe('below_threshold');
  });

  it('ignores a resolved issue even over threshold', () => {
    expect(decideBehavioral({ ...base, resolved: true }).decision).toBe('ignore');
  });

  it('suppresses inside the cooldown window', () => {
    const d = decideBehavioral({ ...base, sentInCooldown: 1 });
    expect(d.decision).toBe('suppress');
    expect(d.reason).toBe('cooldown_active');
  });

  it('suppresses at the same-issue and global weekly caps', () => {
    expect(decideBehavioral({ ...base, sentSame7d: 2 }).reason).toBe('same_issue_weekly_cap');
    expect(decideBehavioral({ ...base, sentGlobal7d: 3 }).reason).toBe('global_weekly_cap');
  });

  it('ignores when the rule is disabled', () => {
    expect(decideBehavioral({ ...base, enabled: false }).decision).toBe('ignore');
  });

  it('escalates confidence as the pattern intensifies', () => {
    expect(decideBehavioral({ ...base, count: 4 }).confidence).toBe('medium');
    expect(decideBehavioral({ ...base, count: 9 }).confidence).toBe('high');
  });
});

describe('one-time alert defaults', () => {
  it('caps every sendable rule at one assistance mail per issue per week', () => {
    for (const rule of Object.values(DEFAULT_BEHAVIORAL_CONFIG.rules)) {
      expect(rule.maxPer7Days).toBeLessThanOrEqual(1);
    }
  });
});

describe('mergeBehavioralConfig', () => {
  it('returns defaults for junk input', () => {
    expect(mergeBehavioralConfig(null)).toEqual(DEFAULT_BEHAVIORAL_CONFIG);
    expect(mergeBehavioralConfig('nope')).toEqual(DEFAULT_BEHAVIORAL_CONFIG);
  });

  it('clamps thresholds and windows to sane ranges', () => {
    const merged = mergeBehavioralConfig({
      globalPer7Days: 999,
      rules: { repeated_otp_requests: { threshold: 0, windowMinutes: -5, cooldownHours: 9999 } },
    });
    expect(merged.globalPer7Days).toBe(10);
    expect(merged.rules.repeated_otp_requests.threshold).toBe(1);
    expect(merged.rules.repeated_otp_requests.windowMinutes).toBe(1);
    expect(merged.rules.repeated_otp_requests.cooldownHours).toBe(720);
    // Untouched rules keep their defaults.
    expect(merged.rules.failed_login_attempts).toEqual(DEFAULT_BEHAVIORAL_CONFIG.rules.failed_login_attempts);
  });

  it('honours explicit enabled flags', () => {
    const merged = mergeBehavioralConfig({
      enabled: false,
      rules: { failed_login_attempts: { enabled: false } },
    });
    expect(merged.enabled).toBe(false);
    expect(merged.rules.failed_login_attempts.enabled).toBe(false);
    expect(merged.rules.repeated_otp_requests.enabled).toBe(true);
  });
});

describe('worker retry policy', () => {
  it('backs off exponentially and caps at one hour', () => {
    expect(behavioralBackoffMs(1)).toBe(30_000);
    expect(behavioralBackoffMs(2)).toBe(60_000);
    expect(behavioralBackoffMs(3)).toBe(120_000);
    expect(behavioralBackoffMs(99)).toBe(3_600_000);
  });

  it('keys issues by normalized address + rule', () => {
    expect(behavioralIssueKey('  User@Example.COM ', 'failed_login_attempts'))
      .toBe('user@example.com:failed_login_attempts');
  });
});

describe('brain helpers', () => {
  it('picks the tightest window containing the burst', () => {
    expect(chooseActivityRange([3, 40, 900]).minutes).toBe(1440);
    expect(chooseActivityRange([45]).minutes).toBe(60);
    expect(chooseActivityRange([800]).minutes).toBe(1440);
    expect(chooseActivityRange([]).minutes).toBe(10080);
  });

  it('maps templates to sender families and honours a valid AI choice', () => {
    expect(senderForTemplate('login_assistance').family).toBe('security');
    expect(senderForTemplate('otp_assistance').family).toBe('code');
    expect(senderForTemplate('login_assistance', 'support').family).toBe('support');
    expect(senderForTemplate('login_assistance', 'bogus').family).toBe('security');
    expect(senderForTemplate('login_assistance').fromEmail).toContain('@');
  });
});

describe('need score + quiet hours', () => {
  it('scores live bursts above slow accumulation', () => {
    expect(compositeNeedScore({ failedLogins60m: 8 })).toBeGreaterThan(compositeNeedScore({ failedLogins24h: 8 }));
    expect(compositeNeedScore({})).toBe(0);
    expect(compositeNeedScore({ suspiciousAlerts24h: 99 })).toBeLessThanOrEqual(100);
  });

  it('detects quiet windows from sparse history', () => {
    const hours = Array.from({ length: 30 }, (_, i) => 9 + (i % 8)); // 09-16 activity
    expect(isQuietTime(hours, 3)).toBe(true);
    expect(isQuietTime(hours, 10)).toBe(false);
    expect(isQuietTime(hours, 3, 5)).toBe(false); // urgency bypass
    expect(isQuietTime([10, 11], 3)).toBe(false); // too little history
  });
});

describe('important-mail guard', () => {
  it('protects security-critical rules from AI suppression', () => {
    expect(isImportantRule('failed_login_attempts')).toBe(true);
    expect(isImportantRule('potential_compromise')).toBe(true);
    expect(isImportantRule('incomplete_profile')).toBe(false);
  });
});

describe('AI gating', () => {
  it('stays quiet until at least 2 signal points accumulate', () => {
    expect(shouldRunAiAnalysis({})).toBe(false);
    expect(shouldRunAiAnalysis({ failedLogins24h: 1 })).toBe(false);
    expect(shouldRunAiAnalysis({ failedLogins24h: 1, resetRequests24h: 1 })).toBe(true);
  });
});

describe('per-need mail bands', () => {
  it('tip band follows the tip kind, never brand-blue for everything', () => {
    expect(tipTone('set-password')).toBe('security');
    expect(tipTone('review-security-events')).toBe('security');
    expect(tipTone('enable-2fa')).toBe('warning');
    expect(tipTone('add-passkey')).toBe('warning');
    expect(tipTone('backup-codes')).toBe('warning');
    expect(tipTone('recovery-email')).toBe('warning');
    expect(tipTone('add-phone')).toBe('warning');
    expect(tipTone('verify-email')).toBe('warning');
    expect(tipTone('review-sessions')).toBe('info');
  });
});

describe('bulk-activity trigger', () => {
  it('queues an analysis only once a bulk of unanalyzed activities accumulates', () => {
    expect(BULK_ACTIVITY_THRESHOLD).toBe(3);
    expect(shouldQueueBulkAnalysis(0)).toBe(false);
    expect(shouldQueueBulkAnalysis(1)).toBe(false);
    expect(shouldQueueBulkAnalysis(2)).toBe(false);
    expect(shouldQueueBulkAnalysis(3)).toBe(true);
    expect(shouldQueueBulkAnalysis(25)).toBe(true);
    expect(shouldQueueBulkAnalysis(Number.NaN)).toBe(false);
  });

  it('respects an explicit threshold override', () => {
    expect(shouldQueueBulkAnalysis(2, 2)).toBe(true);
    expect(shouldQueueBulkAnalysis(4, 5)).toBe(false);
  });
});
