import { NextRequest } from 'next/server';
import { revokeApiKey } from '@/features/admin/apiKeys';

type Ctx = { params: Promise<{ id: string }> };

export async function DELETE(request: NextRequest, { params }: Ctx) {
  const { id } = await params;
  return revokeApiKey(request, id);
}
