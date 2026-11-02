import { NextRequest } from 'next/server';
import { listOrgUnits, createOrgUnit } from '@/features/admin/orgUnits';

export const GET = (request: NextRequest) => listOrgUnits(request);
export const POST = (request: NextRequest) => createOrgUnit(request);
