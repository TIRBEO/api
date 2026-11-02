import { NextRequest } from 'next/server';
import { getGroup, updateGroup, deleteGroup, addMembers } from '@/features/admin/groups';

type Ctx = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, { params }: Ctx) {
  const { id } = await params;
  return getGroup(request, id);
}

export async function PUT(request: NextRequest, { params }: Ctx) {
  const { id } = await params;
  return updateGroup(request, id);
}

export async function DELETE(request: NextRequest, { params }: Ctx) {
  const { id } = await params;
  return deleteGroup(request, id);
}

/** POST adds members (userIds and/or groupIds) to this group. */
export async function POST(request: NextRequest, { params }: Ctx) {
  const { id } = await params;
  return addMembers(request, id);
}
