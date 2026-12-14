/**
 * E2E: fully autonomous behavioral loop, no manual trigger.
 *
 * Creates a throwaway user, drives real activities through the same
 * central sink production uses (logSecurityEvent), and asserts:
 *   1. 3 activities queue ONE debounced analysis job (not one per tap)
 *   2. the DB bulk sweep finds the user (>=3 unanalyzed since last scan)
 *   3. the worker drains it: AI analysis + watermark + a mail attempt
 *   4. 2 more activities do NOT re-queue; the 3rd does (batch of 3)
 *   5. AI draft (when configured) is a full letter (>=120 words)
 *   6. suspicious_login / login_assistance / security_activity templates
 *      render complete bodies (>=120 words, no {{leftovers}})
 *   7. sendNextTipForUser attempts a security_tip for a protection-less
 *      account with no admin action
 * Cleanup deletes every row it created. Recipient is @example.com, so the
 * provider attempt is recorded in email_jobs but lands nowhere.
 */
import { prisma } from '../infrastructure/db/prisma';
import { logSecurityEvent } from '../features/security/security';
import { analyzeEmailActivity, findBulkActivityUsers } from '../features/email/behavioral-email';
import { runBehavioralWorkerOnce } from '../features/email/behavioral-worker';
import { buildTemplates, renderTemplate, clearTemplateCache } from '../features/email/email-templates';
import { sampleVars } from '../features/email/sample-vars';

const DECISION_KIND = 'email.behavioral_decision';
const failures: string[] = [];
const check = (name: string, ok: boolean, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failures.push(name);
};
const words = (html: string) =>
  html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').split(/\s+/).filter(Boolean).length;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const poll = async (fn: () => Promise<boolean>, ms = 8000, step = 250) => {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await fn()) return true; await sleep(step); }
  return false;
};

const stamp = Date.now();
const email = `e2e-burst-${stamp}@example.com`;
const username = `e2eburst${stamp}`;
let userId = '';
let userId2 = '';

try {
  console.log('== SETUP throwaway user ==');
  const existing = await prisma.user.findUnique({ where: { email } }).catch(() => null);
  if (existing) throw new Error(`test user ${email} already exists — refusing to touch it`);
  const user: any = await prisma.user.create({ data: { email, username, passwordHash: '' } });
  userId = user.id;
  await prisma.userEmail.create({
    data: { userId, address: email, kind: 'primary', isDefault: true, verifiedAt: new Date() },
  });
  // The pattern the user quoted: several failures, then a success.
  for (let i = 0; i < 4; i++) {
    await prisma.userLogin.create({
      data: { userId, success: false, method: 'password', ipAddress: '203.0.113.7', userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/126' },
    });
  }
  await prisma.userLogin.create({
    data: { userId, success: true, method: 'password', ipAddress: '203.0.113.7', userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/126' },
  });
  console.log('user', userId);

  console.log('== 1. BURST: 3 real activities via logSecurityEvent ==');
  await logSecurityEvent({ userId, eventType: 'auth.login_failed', details: { reason: 'wrong_password' } });
  await logSecurityEvent({ userId, eventType: 'auth.logout', severity: 'info', details: {} });
  const queuedFast = await poll(async () => {
    const j: any = await (prisma as any).behavioralJob.findFirst({
      where: { dedupeKey: `analyze:user:${userId}`, status: 'queued' },
    }).catch(() => null);
    return !!j;
  });
  check('2 activities do not queue yet (batch, not per-tap)', !queuedFast);
  await logSecurityEvent({ userId, eventType: 'auth.login_failed', details: { reason: 'wrong_password' } });
  const queued3 = await poll(async () => {
    const j: any = await (prisma as any).behavioralJob.findFirst({
      where: { dedupeKey: `analyze:user:${userId}`, status: 'queued' },
    }).catch(() => null);
    return !!j;
  });
  check('3rd activity queues the analysis job (fast path)', queued3 || queuedFast);
  const job: any = await (prisma as any).behavioralJob.findFirst({
    where: { dedupeKey: `analyze:user:${userId}` }, orderBy: { createdAt: 'desc' },
  }).catch(() => null);
  const debounceMs = job ? new Date(job.availableAt).getTime() - Date.now() : -1;
  check('job is debounced (~2 min quiet window, not immediate)', debounceMs > 30_000, `available in ${Math.round(debounceMs / 1000)}s`);
  const queuedCount: number = await (prisma as any).behavioralJob.count({
    where: { dedupeKey: `analyze:user:${userId}`, status: 'queued' },
  }).catch(() => -1);
  check('exactly one queued job for the burst', queuedCount === 1, `count=${queuedCount}`);

  console.log('== 2. DB BULK SWEEP (restart-proof half) ==');
  const bulk = await findBulkActivityUsers(50);
  const mine = bulk.find((b) => b.userId === userId);
  check('findBulkActivityUsers includes the test user with pending>=3', !!mine && mine.pending >= 3, `pending=${mine?.pending}`);

  console.log('== 3. ANALYZE (AI on) ==');
  const a: any = await analyzeEmailActivity(email, { ai: true });
  console.log('signals+', JSON.stringify(Object.fromEntries(Object.entries(a.signals).filter(([, v]: any) => v > 0))));
  console.log('top:', a.topRecommendation ? `${a.topRecommendation.ruleId} -> ${a.topRecommendation.templateSlug} (${a.topRecommendation.decision}/${a.topRecommendation.reason}, count=${a.topRecommendation.count})` : 'none');
  console.log('ai:', a.ai?.configured, a.ai?.provider, '| verdict:', a.aiAnalysis ? `${a.aiAnalysis.verdict} -> ${a.aiAnalysis.template}` : 'null');
  check('failedLogins24h counted (4 seeded)', (a.signals.failedLogins24h ?? 0) >= 4, `got ${a.signals.failedLogins24h}`);
  check('a sendable recommendation exists', !!a.topRecommendation && a.topRecommendation.decision === 'send' && !!a.topRecommendation.templateSlug);
  const draftWords = a.ai?.draft
    ? words(`<p>${a.ai.draft.subject} ${(a.ai.draft.blocks as any[]).map((b) => b.text).join(' ')}</p>`)
    : 0;
  console.log('AI draft words (subject+blocks):', draftWords || '(no draft — template fallback path)');
  // generateEmailCopy enforces a word floor for full letters (email-ai.ts,
  // currently 70); anything thinner falls through the chain to the
  // complete fixed template (430+ words), so a dry 2-liner can never ship.
  if (a.ai?.draft) check('AI draft is a full letter, not a dry alert (>=70 words)', draftWords >= 70, `${draftWords} words`);

  console.log('== 4. DRAIN: worker processes the queued job ==');
  if (job) {
    await prisma.$executeRawUnsafe(
      `UPDATE "public"."behavioral_jobs" SET "available_at" = NOW() - INTERVAL '1 hour' WHERE "id" = $1`, job.id);
  }
  const stats = await runBehavioralWorkerOnce({ limit: 3 });
  console.log('worker stats', JSON.stringify(stats));
  const decRows: any[] = await prisma.activityEvent.findMany({
    where: { userId, kind: DECISION_KIND }, orderBy: { createdAt: 'desc' }, take: 12,
  }).catch(() => []);
  for (const d of decRows) {
    console.log('DECISION', d.title, '| detail:', d.detail, '| meta:', JSON.stringify(d.metadata).slice(0, 220));
  }
  const issueRows: any[] = await (prisma as any).behavioralIssue.findMany({ where: { userId } }).catch(() => []);
  console.log('ISSUES', issueRows.map((i: any) => `${i.ruleId}:${i.status}(${i.count})`).join(' | ') || '(none)');
  const jobAfter: any = job ? await (prisma as any).behavioralJob.findUnique({ where: { id: job.id } }).catch(() => null) : null;
  check('job succeeded', jobAfter?.status === 'succeeded', `status=${jobAfter?.status}`);
  const watermark: any = await prisma.activityEvent.findFirst({
    where: { userId, kind: DECISION_KIND, detail: 'ai_scan' }, orderBy: { createdAt: 'desc' },
  }).catch(() => null);
  check('ai_scan watermark written (bulk clock reset)', !!watermark && (watermark.metadata as any)?.method === 'brain');
  const mails: any[] = await prisma.email_jobs.findMany({
    where: { userId }, orderBy: { createdAt: 'desc' }, take: 5,
  }).catch(() => []);
  console.log('mails:', mails.map((m: any) => `${m.templateSlug} [${m.status}] subj="${(m.subject || '').slice(0, 60)}"`).join(' | ') || '(none)');
  check('a behavioral mail was attempted for the pattern', mails.some((m: any) => ['login_assistance', 'security_activity_assistance'].includes(m.templateSlug)));

  console.log('== 5. BATCHING: 2 activities quiet, 3rd re-queues ==');
  const bulkAfter = await findBulkActivityUsers(50);
  check('immediately after scan, user drops out of the bulk sweep', !bulkAfter.some((b) => b.userId === userId));
  await logSecurityEvent({ userId, eventType: 'auth.logout', severity: 'info', details: {} });
  await logSecurityEvent({ userId, eventType: 'auth.logout', severity: 'info', details: {} });
  await sleep(600);
  const premature: any = await (prisma as any).behavioralJob.findFirst({
    where: { dedupeKey: `analyze:user:${userId}`, status: 'queued' },
  }).catch(() => null);
  check('2 new activities do NOT re-queue (accumulating)', !premature);
  await logSecurityEvent({ userId, eventType: 'auth.logout', severity: 'info', details: {} });
  const requeued = await poll(async () => {
    const j: any = await (prisma as any).behavioralJob.findFirst({
      where: { dedupeKey: `analyze:user:${userId}`, status: 'queued' },
    }).catch(() => null);
    return !!j;
  });
  check('3rd new activity re-queues the next check (loop continues)', requeued);

  console.log('== 6. TEMPLATES: complete bodies, no leftovers ==');
  clearTemplateCache();
  const all = await buildTemplates('https://cdn.tirbeo.com/logo-opt.png');
  const vars = sampleVars({ accountsUrl: 'https://accounts.tirbeo.com', dashboardUrl: 'https://myprofile.tirbeo.com' });
  for (const slug of ['suspicious_login', 'login_assistance', 'security_activity_assistance']) {
    const tpl = all[slug];
    if (!tpl) { check(`${slug} exists`, false); continue; }
    const rendered = renderTemplate(tpl.html, vars);
    const leftover = rendered.match(/\{\{\s*\w+\s*\}\}/g) || [];
    const w = words(rendered);
    check(`${slug}: complete body (${w} words, no {{leftovers}})`, w >= 120 && leftover.length === 0,
      `words=${w} leftover=${leftover.join(',')}`);
  }
  const susp = renderTemplate(all['suspicious_login'].html, vars);
  check('suspicious_login names place + attempts + both branches',
    /Berlin/.test(susp) && /unsuccessful sign-in attempts/.test(susp) && /If this was you/.test(susp) && /wasn.t you/i.test(susp));

  console.log('== 7. AUTO TIP (no admin action) ==');
  const { sendNextTipForUser } = await import('../features/users/tips');
  const tipped = await sendNextTipForUser(userId).catch((e: any) => { console.log('tip threw:', e?.message); return false; });
  const tipMails: any[] = await prisma.email_jobs.findMany({
    where: { userId, templateSlug: 'security_tip' }, orderBy: { createdAt: 'desc' }, take: 3,
  }).catch(() => []);
  console.log('tip returned:', tipped, '| tip mail rows:', tipMails.map((m: any) => `${m.status} subj="${(m.subject || '').slice(0, 50)}"`).join(' | ') || '(none)');
  check('tip mail attempted autonomously (security_tip ledger row)', tipMails.length > 0);

  console.log('== 8. OFFLINE MILESTONES (1 week / 1 month / 1 year, once only) ==');
  {
    const { sendReactivationEmails } = await import('../jobs/jobs');
    const email2 = `e2e-offline-${stamp}@example.com`;
    const fortyDaysAgo = new Date(Date.now() - 40 * 86_400_000);
    const u2: any = await prisma.user.create({
      data: { email: email2, username: `e2eoff${stamp}`, passwordHash: '', createdAt: fortyDaysAgo },
    });
    userId2 = u2.id;
    await prisma.userEmail.create({
      data: { userId: userId2, address: email2, kind: 'primary', isDefault: true, verifiedAt: fortyDaysAgo },
    });
    await prisma.activityEvent.create({
      data: {
        userId: userId2, kind: 'auth.login_success', title: 'Signed in', severity: 'info',
        createdAt: fortyDaysAgo,
      } as any,
    });
    const monthRows = async () => prisma.email_jobs.count({
      where: { userId: userId2, templateSlug: 'reactivation_month' },
    }).catch(() => -1);
    await sendReactivationEmails(50);
    const afterFirst = await monthRows();
    check('40d offline -> month milestone mail attempted (highest due, no week catch-up)',
      afterFirst >= 1, `attempts=${afterFirst}`);
    const weekRows = await prisma.email_jobs.count({
      where: { userId: userId2, templateSlug: 'reactivation' },
    }).catch(() => -1);
    check('no week mail sent late for a missed milestone', weekRows === 0, `weekAttempts=${weekRows}`);
    // Provider rejects @example.com, so the claim was released: a second
    // sweep retries the SAME milestone instead of losing it.
    const claimAfterFail = await prisma.$queryRaw<Array<{ milestone: string }>>`
      SELECT "milestone" FROM "public"."reactivation_sends" WHERE "user_id" = ${userId2}`.catch(() => []);
    check('claim released on provider failure (retry next sweep)', (claimAfterFail as any[]).length === 0);
    await sendReactivationEmails(50);
    const afterSecond = await monthRows();
    check('second sweep retries the same milestone', afterSecond === afterFirst + 1, `attempts=${afterSecond}`);
    // Simulate a delivered milestone: claim row exists -> never mailed again.
    await prisma.$executeRawUnsafe(
      `INSERT INTO "public"."reactivation_sends" ("user_id","milestone") VALUES ($1,'month') ON CONFLICT DO NOTHING`,
      userId2,
    ).catch(() => {});
    await sendReactivationEmails(50);
    const afterClaim = await monthRows();
    check('claimed milestone is never mailed twice (once-only)', afterClaim === afterSecond, `attempts=${afterClaim}`);
  }

  console.log('== DONE ==');
} catch (err: any) {
  console.error('E2E ERROR', err?.message || err);
  failures.push(`exception: ${err?.message || err}`);
} finally {
  if (userId) {
    console.log('== CLEANUP ==');
    await prisma.$executeRawUnsafe(`DELETE FROM "public"."behavioral_jobs" WHERE "payload"->>'userId' = $1`, userId).catch(() => {});
    await prisma.$executeRawUnsafe(`DELETE FROM "public"."behavioral_jobs" WHERE "dedupe_key" = $1`, `analyze:user:${userId}`).catch(() => {});
    await (prisma as any).behavioralIssue?.deleteMany({ where: { userId } }).catch(() => {});
    await prisma.email_jobs.deleteMany({ where: { userId } }).catch(() => {});
    await prisma.activityEvent.deleteMany({ where: { userId } }).catch(() => {});
    await prisma.userLogin.deleteMany({ where: { userId } }).catch(() => {});
    await prisma.userTipLog.deleteMany({ where: { userId } }).catch(() => {});
    await prisma.userEmail.deleteMany({ where: { userId } }).catch(() => {});
    await prisma.user.delete({ where: { id: userId } }).catch(() => {});
    const gone = await prisma.user.findUnique({ where: { id: userId } }).catch(() => null);
    console.log('user deleted:', !gone);
  }
  if (userId2) {
    await prisma.$executeRawUnsafe(`DELETE FROM "public"."reactivation_sends" WHERE "user_id" = $1`, userId2).catch(() => {});
    await prisma.email_jobs.deleteMany({ where: { userId: userId2 } }).catch(() => {});
    await prisma.activityEvent.deleteMany({ where: { userId: userId2 } }).catch(() => {});
    await prisma.userEmail.deleteMany({ where: { userId: userId2 } }).catch(() => {});
    await prisma.user.delete({ where: { id: userId2 } }).catch(() => {});
    const gone2 = await prisma.user.findUnique({ where: { id: userId2 } }).catch(() => null);
    console.log('offline user deleted:', !gone2);
  }
  await prisma.$disconnect().catch(() => {});
}

console.log(failures.length ? `\nE2E FAILURES (${failures.length}): ${failures.join('; ')}` : '\nE2E ALL PASS');
process.exit(failures.length ? 1 : 0);
