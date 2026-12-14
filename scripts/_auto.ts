import { enqueueBehavioralJob, runBehavioralWorkerOnce } from '../features/email/behavioral-worker';
import { prisma } from '../infrastructure/db/prisma';
const before = await prisma.email_jobs.count();
console.log('mails before', before);
await enqueueBehavioralJob('sweep_all_users', {}, { dedupeKey: 'sweep:all:verify-' + Date.now() });
await enqueueBehavioralJob('recent_scan', {}, { dedupeKey: 'sweep:recent:verify-' + Date.now() });
for (let i = 0; i < 3; i++) {
  const s = await runBehavioralWorkerOnce({ limit: 25 });
  console.log('pass', i + 1, JSON.stringify(s));
  await new Promise((r) => setTimeout(r, 1500));
}
const after = await prisma.email_jobs.count();
console.log('mails after', after, 'new', after - before);
const recent = await prisma.email_jobs.findMany({ orderBy: { createdAt: 'desc' }, take: 6, select: { templateSlug: true, status: true, toEmail: true, createdAt: true } });
console.log(JSON.stringify(recent.map((r) => ({ t: r.templateSlug, s: r.status, at: r.createdAt.toISOString().slice(11, 19) }))));
process.exit(0);
