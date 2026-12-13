/**
 * Backfill the `notifications` Firestore collection from Postgres.
 *
 * Stage 1 of the database shift: this copies existing rows so a client can
 * read history from Firestore immediately, and the free Spark write quota can
 * be measured on real data before any cutover.
 *
 * Usage:
 *   cd apps/api
 *   npx tsx --env-file=.env.local scripts/firestore-backfill.ts
 *   npx tsx --env-file=.env.local scripts/firestore-backfill.ts --user=<userId>
 *   npx tsx --env-file=.env.local scripts/firestore-backfill.ts --since=2026-01-01
 *
 * Safe to re-run: every write is an idempotent document replace by id.
 * Requires the FIREBASE_* credentials (see .env.example). Postgres is not
 * modified in any way.
 */
import { prisma } from '@/infrastructure/db/prisma';
import { fsSet, isFirestoreConfigured } from '@/infrastructure/firebase/firestore-rest';

const PAGE = 200;

function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
}

async function main() {
  if (!isFirestoreConfigured()) {
    console.error('[BACKFILL] Firebase is not configured. Set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY (or FIREBASE_SERVICE_ACCOUNT_JSON).');
    process.exit(1);
  }

  const userId = arg('user');
  const since = arg('since') ? new Date(String(arg('since'))) : undefined;
  if (since && Number.isNaN(since.getTime())) {
    console.error('[BACKFILL] --since is not a valid date');
    process.exit(1);
  }

  const where: Record<string, unknown> = {};
  if (userId) where.userId = userId;
  if (since) where.createdAt = { gte: since };

  let cursor: string | undefined;
  let copied = 0;
  let failed = 0;
  let scanned = 0;

  for (;;) {
    const rows = await prisma.notification.findMany({
      where,
      take: PAGE,
      orderBy: { id: 'asc' },
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (rows.length === 0) break;

    for (const row of rows) {
      scanned++;
      const ok = await fsSet('notifications', row.id, {
        userId: row.userId,
        type: row.type,
        title: row.title,
        body: row.body ?? '',
        icon: (row.metadata as any)?.icon ?? '',
        link: row.link ?? '',
        isRead: row.isRead ?? false,
        metadata: (row.metadata ?? {}) as Record<string, unknown>,
        createdAt: row.createdAt,
      });
      if (ok) copied++;
      else failed++;
    }

    cursor = rows[rows.length - 1].id;
    console.log(`[BACKFILL] scanned=${scanned} copied=${copied} failed=${failed}`);
    if (rows.length < PAGE) break;
  }

  console.log(`[BACKFILL] done. scanned=${scanned} copied=${copied} failed=${failed}`);
  if (failed > 0) process.exitCode = 1;
}

main()
  .catch((e) => {
    console.error('[BACKFILL] fatal:', e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
