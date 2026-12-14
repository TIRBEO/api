/**
 * Offline-milestone reactivation: one mail at 1 week, one at 1 month,
 * one at 1 year — never a repeat, never a catch-up burst. The pure
 * chooser is the whole policy; the claim table in jobs.ts enforces it
 * against the database.
 */
import { describe, it, expect } from 'vitest';
import { nextReactivationMilestone, REACTIVATION_MILESTONES } from '../jobs/jobs';

const NOW = Date.parse('2026-12-14T00:00:00Z');
const daysAgo = (d: number) => NOW - d * 86_400_000;

describe('nextReactivationMilestone', () => {
  it('stays silent before a week of silence', () => {
    expect(nextReactivationMilestone(daysAgo(0), new Set(), NOW)).toBeNull();
    expect(nextReactivationMilestone(daysAgo(6.99), new Set(), NOW)).toBeNull();
  });

  it('mails once at the one-week mark', () => {
    expect(nextReactivationMilestone(daysAgo(7), new Set(), NOW)).toBe('week');
    expect(nextReactivationMilestone(daysAgo(29), new Set(), NOW)).toBe('week');
  });

  it('escalates to the month mark at 30 days — highest due wins', () => {
    expect(nextReactivationMilestone(daysAgo(30), new Set(), NOW)).toBe('month');
    expect(nextReactivationMilestone(daysAgo(40), new Set(['week']), NOW)).toBe('month');
  });

  it('escalates to the year mark at 365 days', () => {
    expect(nextReactivationMilestone(daysAgo(365), new Set(['week', 'month']), NOW)).toBe('year');
    expect(nextReactivationMilestone(daysAgo(800), new Set(['week', 'month']), NOW)).toBe('year');
  });

  it('never repeats a milestone and never catches up missed ones', () => {
    // week already went out; at day 40 the month mail is due, exactly once
    expect(nextReactivationMilestone(daysAgo(40), new Set(['week', 'month']), NOW)).toBeNull();
    // month went out at day 40; the skipped week mail is NOT sent late
    expect(nextReactivationMilestone(daysAgo(40), new Set(['month']), NOW)).toBeNull();
    // everything sent: silence forever, however long the absence
    expect(nextReactivationMilestone(daysAgo(2000), new Set(['week', 'month', 'year']), NOW)).toBeNull();
    expect(nextReactivationMilestone(daysAgo(2000), new Set(['year']), NOW)).toBeNull();
  });

  it('ignores nonsense timestamps', () => {
    expect(nextReactivationMilestone(Number.NaN, new Set(), NOW)).toBeNull();
    expect(nextReactivationMilestone(0, new Set(), NOW)).toBeNull();
    expect(nextReactivationMilestone(-5, new Set(), NOW)).toBeNull();
  });

  it('milestone order and thresholds are week < month < year', () => {
    expect(REACTIVATION_MILESTONES.map((m) => m.days)).toEqual([7, 30, 365]);
    expect(REACTIVATION_MILESTONES.map((m) => m.template)).toEqual([
      'reactivation',
      'reactivation_month',
      'reactivation_year',
    ]);
  });
});
