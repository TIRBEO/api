import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/features/auth/http-guards';
import { getSession } from '@/features/admin/devices';

/* GET /api/admin/sessions/{id} — one session row (with live/endedBy computed),
   shaped like a list row. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await requirePermission(request, 'security.read');
  if (session instanceof NextResponse) return session;
  const { id } = await params;
  const row = await getSession(id);
  if (!row) return NextResponse.json({ error: 'No such session.' }, { status: 404 });
  return NextResponse.json({ session: row });
}
