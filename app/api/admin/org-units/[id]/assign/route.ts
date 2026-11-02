import { NextRequest } from 'next/server';
import { assignAccounts } from '@/features/admin/orgUnits';

type Ctx = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, { params }: Ctx) {
  const { id } = await params;
  return assignAccounts(request, id);
}
