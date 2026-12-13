import { NextRequest, NextResponse } from 'next/server';
import { requireSession } from '@/features/auth/http-guards';
import {
  RealtimeError,
  isValidSessionId,
  realtimeConfigured,
  sendRealtimeAnswer,
} from '@/features/realtime/cloudflare-realtime';

/* PUT /api/webrtc/session/[sessionId]/renegotiate — hand over the answer.
   Body: { sdp: string }

   Needed only when the last tracks request answered with
   `requiresImmediateRenegotiation` and an offer. */

export const runtime = 'nodejs';

type Ctx = { params: Promise<{ sessionId: string }> };

export async function PUT(request: NextRequest, ctx: Ctx) {
  const session = await requireSession(request);
  if (session instanceof NextResponse) return session;

  if (!realtimeConfigured()) {
    return NextResponse.json({ error: 'Realtime is not configured' }, { status: 503 });
  }

  const { sessionId } = await ctx.params;
  if (!isValidSessionId(sessionId)) {
    return NextResponse.json({ error: 'Unknown call session.' }, { status: 400 });
  }

  const body = await request.json().catch(() => null);
  const sdp = typeof body?.sdp === 'string' ? body.sdp : '';
  if (!sdp) {
    return NextResponse.json({ error: 'An answer SDP is required.' }, { status: 400 });
  }

  try {
    await sendRealtimeAnswer(sessionId, sdp);
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    const status = err instanceof RealtimeError ? err.status : 502;
    console.error('[WEBRTC/RENEGOTIATE]', err?.message || err);
    return NextResponse.json({ error: 'Could not finish the call setup' }, { status });
  }
}
