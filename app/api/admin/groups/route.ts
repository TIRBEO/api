import { NextRequest } from 'next/server';
import { listGroups, createGroup } from '@/features/admin/groups';

export const GET = (request: NextRequest) => listGroups(request);
export const POST = (request: NextRequest) => createGroup(request);
