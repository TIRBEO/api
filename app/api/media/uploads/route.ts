import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/features/auth/http-guards';
import { authorizeUpload } from '@/features/media/uploads';

/* POST /api/media/uploads — ask for a signed PUT slot (PRD §9). The response
   URL carries the authorization; the bytes go browser → R2 directly. */

export const runtime = 'nodejs';

const KINDS = ['avatar', 'post', 'reel', 'story', 'chat', 'thumbnail'] as const;

const schema = z.object({
  kind: z.enum(KINDS),
  contentType: z.string().min(3).max(100),
  sizeBytes: z.number().int().positive(),
});

export async function POST(request: NextRequest) {
  const session = await getSession(request);
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });

  const result = await authorizeUpload({ userId: session.userId, kind: parsed.data.kind, contentType: parsed.data.contentType, sizeBytes: parsed.data.sizeBytes });
  if ('error' in result) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json(result, { status: 201 });
}
