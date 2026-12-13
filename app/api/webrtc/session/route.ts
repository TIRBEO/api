import { NextRequest, NextResponse } from 'next/server';
import { requireSession } from '@/features/auth/http-guards';
import { RealtimeError, createRealtimeSession, realtimeConfigured } from '@/features/realtime/cloudflare-realtime';

/* POST /api/webrtc/session — open a Cloudflare Realtime session.
   Body: { sdp: string }  (the browser's first offer)
   Reply: { sessionId, sessionDescription }

   The app API token is used here and never leaves this process. */

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  const session = await requireSession(request);
  if (session instanceof NextResponse) return session;

  if (!realtimeConfigured()) {
    return NextResponse.json({ error: 'Realtime is not configured' }, { status: 503 });
  }

  const body = await request.json().catch(() => null);
  const sdp = typeof body?.sdp === 'string' ? body.sdp : '';
  if (!sdp) {
    return NextResponse.json({ error: 'An offer SDP is required.' }, { status: 400 });
  }

  try {
    const result = await createRealtimeSession(sdp);
    return NextResponse.json(result);
  } catch (err: any) {
    const status = err instanceof RealtimeError ? err.status : 502;
    console.error('[WEBRTC/SESSION]', err?.message || err);
    return NextResponse.json({ error: 'Could not open a call session' }, { status });
  }
}
