import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/infrastructure/db/prisma';
import { requirePermission } from '@/features/auth/http-guards';

/* GET /api/admin/appeals/{id} — one appeal with its account and the restriction
   it argues with, shaped exactly like a row of the list so the console maps it
   through the same mapper. */

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await requirePermission(request, 'appeals.read');
  if (session instanceof NextResponse) return session;

  const { id } = await params;
  const a = await prisma.userAppeal.findUnique({
    where: { id },
    include: {
      user: { select: { id: true, email: true, profile: { select: { name: true } } } },
      restriction: { select: { id: true, title: true, guideline: true, severity: true, startedAt: true, endsAt: true } },
    },
  });
  if (!a) return NextResponse.json({ error: 'No such appeal.' }, { status: 404 });

  return NextResponse.json({
    appeal: {
      id: a.id,
      decision: a.decision ?? 'pending',
      note: a.note,
      createdAt: a.createdAt,
      decidedAt: a.decidedAt,
      user: a.user ? { id: a.user.id, email: a.user.email, name: a.user.profile?.name ?? null } : null,
      restriction: a.restriction
        ? {
            id: a.restriction.id,
            title: a.restriction.title,
            guideline: a.restriction.guideline,
            severity: a.restriction.severity,
            startedAt: a.restriction.startedAt,
            endsAt: a.restriction.endsAt,
          }
        : null,
    },
  });
}
