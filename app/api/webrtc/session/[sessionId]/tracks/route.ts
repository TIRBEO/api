import { NextRequest, NextResponse } from 'next/server';
import { requireSession } from '@/features/auth/http-guards';
import {
  RealtimeError,
  addRealtimeTracks,
  isValidSessionId,
  realtimeConfigured,
  type RealtimeTrack,
} from '@/features/realtime/cloudflare-realtime';

/* POST /api/webrtc/session/[sessionId]/tracks — share or pull media tracks.
   Body: { tracks: [{ location: 'local', mid, trackName } | { location: 'remote', sessionId, trackName }],
           sdp?: string }
   Reply: { sessionDescription?, requiresImmediateRenegotiation?, tracks? }

   A call is two of these: first with `local` tracks to send, then with the
   same names as `remote` to hear them back. */

export const runtime = 'nodejs';

const MAX_TRACKS = 8;

function clean(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, 200) : '';
}

/** Mirrors the shape Cloudflare accepts; anything else is dropped, not repaired. */
function parseTracks(input: unknown): RealtimeTrack[] {
  if (!Array.isArray(input)) return [];
  const out: RealtimeTrack[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue;
    const track = raw as Record<string, unknown>;
    const trackName = clean(track.trackName);
    if (!trackName) continue;
    if (track.location === 'local') {
      const mid = clean(track.mid);
      if (mid) out.push({ location: 'local', mid, trackName });
    } else if (track.location === 'remote') {
      const source = clean(track.sessionId);
      if (isValidSessionId(source)) out.push({ location: 'remote', sessionId: source, trackName });
    }
    if (out.length >= MAX_TRACKS) break;
  }
  return out;
}

type Ctx = { params: Promise<{ sessionId: string }> };

export async function POST(request: NextRequest, ctx: Ctx) {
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
  const tracks = parseTracks(body?.tracks);
  if (tracks.length === 0) {
    return NextResponse.json({ error: 'At least one track is required.' }, { status: 400 });
  }
  const sdp = typeof body?.sdp === 'string' && body.sdp ? body.sdp : undefined;

  try {
    const result = await addRealtimeTracks(sessionId, tracks, sdp);
    const failed = result.tracks?.find((track) => track?.errorCode);
    if (failed) {
      return NextResponse.json(
        { error: failed.errorDescription || failed.errorCode },
        { status: 502 },
      );
    }
    return NextResponse.json(result);
  } catch (err: any) {
    const status = err instanceof RealtimeError ? err.status : 502;
    console.error('[WEBRTC/TRACKS]', err?.message || err);
    return NextResponse.json({ error: 'Could not share those tracks' }, { status });
  }
}
