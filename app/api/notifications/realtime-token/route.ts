import { NextRequest, NextResponse } from 'next/server';
import { requireSession } from '@/features/auth/http-guards';
import { createFirebaseCustomToken, firebaseProjectId } from '@/infrastructure/firebase/service-account';
import { isRtdbConfigured, rtdbBaseUrl } from '@/infrastructure/realtime/rtdb-deliver';

export const runtime = 'nodejs';

/**
 * A short-lived Firebase custom token so the browser can listen to its own
 * Realtime Database path. The token names the caller's own user id and nothing
 * else; database rules must still enforce `auth.uid === $uid`.
 *
 * Returns 503 when Firebase is not configured, so clients keep using the
 * WebSocket path without any change.
 */
export async function GET(request: NextRequest) {
  try {
    const session = await requireSession(request);
    if (session instanceof NextResponse) return session;

    if (!isRtdbConfigured()) {
      return NextResponse.json(
        { error: 'Realtime Database not configured', configured: false },
        { status: 503 },
      );
    }

    const token = await createFirebaseCustomToken(session.userId);
    if (!token) {
      return NextResponse.json({ error: 'Could not mint realtime token' }, { status: 500 });
    }

    return NextResponse.json({
      configured: true,
      token,
      uid: session.userId,
      projectId: firebaseProjectId(),
      databaseURL: rtdbBaseUrl(),
      expiresIn: 3600,
    }, {
      // Never cache: each response is scoped to one session for one hour.
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err: any) {
    console.error('[RTDB] token error:', err?.message || err);
    return NextResponse.json({ error: 'Failed to issue realtime token' }, { status: 500 });
  }
}
