import { NextRequest } from 'next/server';
import { getOrgUnit, updateOrgUnit, deleteOrgUnit } from '@/features/admin/orgUnits';

type Ctx = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, { params }: Ctx) {
  const { id } = await params;
  return getOrgUnit(request, id);
}

export async function PUT(request: NextRequest, { params }: Ctx) {
  const { id } = await params;
  return updateOrgUnit(request, id);
}

export async function DELETE(request: NextRequest, { params }: Ctx) {
  const { id } = await params;
  return deleteOrgUnit(request, id);
}
