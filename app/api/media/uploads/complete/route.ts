import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/features/auth/http-guards';
import { completeUpload } from '@/features/media/uploads';

/* POST /api/media/uploads/complete — after the browser PUT succeeded, prove
   the object exists and matches the authorization before it becomes a URL. */

export const runtime = 'nodejs';

const schema = z.object({ uploadId: z.string().uuid() });

export async function POST(request: NextRequest) {
  const session = await getSession(request);
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });

  const result = await completeUpload(session.userId, parsed.data.uploadId);
  if (result.status === 'error') {
    return NextResponse.json({ error: result.message, code: result.code }, { status: result.code === 'too_large' || result.code === 'size_mismatch' ? 413 : result.code === 'expired' ? 410 : 404 });
  }
  return NextResponse.json({ status: 'ready', url: result.url, sizeBytes: result.sizeBytes, contentType: result.contentType });
}
