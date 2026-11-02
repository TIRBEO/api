import { NextRequest } from 'next/server';
import { removeMember } from '@/features/admin/groups';

type Ctx = { params: Promise<{ id: string; memberId: string }> };

export async function DELETE(request: NextRequest, { params }: Ctx) {
  const { id, memberId } = await params;
  return removeMember(request, id, memberId);
}
