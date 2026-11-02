import { NextRequest } from 'next/server';
import { listApiKeys, createApiKey } from '@/features/admin/apiKeys';

export const GET = (request: NextRequest) => listApiKeys(request);
export const POST = (request: NextRequest) => createApiKey(request);
