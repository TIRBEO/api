import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/features/auth/http-guards';
import { getPasskey } from '@/features/admin/devices';

/* GET /api/admin/passkeys/{id} — one passkey row (counter as string), shaped
   like a list row. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await requirePermission(request, 'security.read');
  if (session instanceof NextResponse) return session;
  const { id } = await params;
  const row = await getPasskey(id);
  if (!row) return NextResponse.json({ error: 'No such passkey.' }, { status: 404 });
  return NextResponse.json({ passkey: row });
}
