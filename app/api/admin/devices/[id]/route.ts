import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/features/auth/http-guards';
import { getDevice } from '@/features/admin/devices';

/* GET /api/admin/devices/{id} — one device row, shaped like a list row. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await requirePermission(request, 'security.read');
  if (session instanceof NextResponse) return session;
  const { id } = await params;
  const row = await getDevice(id);
  if (!row) return NextResponse.json({ error: 'No such device.' }, { status: 404 });
  return NextResponse.json({ device: row });
}
