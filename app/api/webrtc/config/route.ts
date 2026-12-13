import { NextRequest, NextResponse } from 'next/server';
import { requireSession } from '@/features/auth/http-guards';
import { realtimeConfigured, realtimePublicConfig } from '@/features/realtime/cloudflare-realtime';

/* GET /api/webrtc/config — what the browser needs to start a call.

   Only the app id and a yes/no. The API token stays on this server, so a
   client can open sessions but never act as the account itself. */

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const session = await requireSession(request);
  if (session instanceof NextResponse) return session;

  if (!realtimeConfigured()) {
    return NextResponse.json({ enabled: false });
  }
  return NextResponse.json({ enabled: true, ...realtimePublicConfig() });
}
