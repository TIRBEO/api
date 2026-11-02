import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/features/auth/http-guards';
import { getPush } from '@/features/admin/devices';

/* GET /api/admin/push/{id} — one push subscription (provider host only; the
   endpoint credential never leaves the server), shaped like a list row. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await requirePermission(request, 'security.read');
  if (session instanceof NextResponse) return session;
  const { id } = await params;
  const row = await getPush(id);
  if (!row) return NextResponse.json({ error: 'No such subscription.' }, { status: 404 });
  return NextResponse.json({ push: row });
}
