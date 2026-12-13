/* Cloudflare Realtime (WebRTC SFU) — server half.

   A call has two parts that must stay apart:

     - media: browsers exchange SDP and ICE directly with Cloudflare, and the
       audio/video never touches this server;
     - control: "new session", "share these tracks", "renegotiate" are HTTPS
       calls that need the app API token.

   The token is never sent to a browser. The client asks these routes, and the
   routes talk to Cloudflare with the secret. Every route is session-gated, so
   an anonymous caller cannot open sessions on the account.

   Env: REALTIMEKIT_APP_ID, REALTIMEKIT_API_TOKEN.
   Docs: https://developers.cloudflare.com/realtime/ */

import { realtimeKitConfig } from './webrtc-credentials';

const REALTIME_API = 'https://rtc.live.cloudflare.com/v1';
const TIMEOUT_MS = 10_000;

/** A track either lives on this peer (we publish it) or on another session
    (we pull it). `mid` is the media id the local peer connection gave it. */
export type RealtimeTrack =
  | { location: 'local'; mid: string; trackName: string }
  | { location: 'remote'; sessionId: string; trackName: string };

export interface SessionDescription {
  type: 'offer' | 'answer';
  sdp: string;
}

export interface NewSessionResult {
  sessionId: string;
  sessionDescription: SessionDescription;
}

export interface NewTracksResult {
  sessionDescription?: SessionDescription;
  requiresImmediateRenegotiation?: boolean;
  tracks?: Array<{ mid?: string; trackName?: string; errorCode?: string; errorDescription?: string }>;
  errorCode?: string;
  errorDescription?: string;
}

/** The reply a route can pass straight to the client, or throw to answer 502. */
export class RealtimeError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.name = 'RealtimeError';
    this.status = status;
  }
}

export function realtimeConfigured(): boolean {
  return realtimeKitConfig() !== null;
}

/** Public values the browser may see: the app id and nothing else. Sharing a
    half-valid config is worse than sharing none, so this is all-or-nothing. */
export function realtimePublicConfig(): { appId: string } | null {
  const cfg = realtimeKitConfig();
  return cfg ? { appId: cfg.appId } : null;
}

async function call<T>(path: string, method: 'POST' | 'PUT', body: unknown): Promise<T> {
  const cfg = realtimeKitConfig();
  if (!cfg) throw new RealtimeError('Realtime is not configured', 503);

  let res: Response;
  try {
    res = await fetch(`${REALTIME_API}/apps/${cfg.appId}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${cfg.apiToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err: any) {
    throw new RealtimeError(`Realtime request failed: ${err?.message || 'network error'}`);
  }

  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* Cloudflare answered something that is not JSON; the status carries it. */
  }

  if (!res.ok) {
    const reason = data?.errorDescription || data?.errorCode || `HTTP ${res.status}`;
    // 401/403 here means our own token is wrong — that is a server problem,
    // not the caller's fault, so it is reported as a bad gateway, not 4xx.
    throw new RealtimeError(`Realtime refused the request: ${reason}`, res.status === 429 ? 429 : 502);
  }
  if (data?.errorCode) {
    throw new RealtimeError(`Realtime error: ${data.errorDescription || data.errorCode}`);
  }
  return data as T;
}

/** Session ids come back from Cloudflare; reject anything that is not one
    before it reaches a URL path. */
export function isValidSessionId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(value);
}

/** Open a session with the caller's first offer. The id is the key to every
    later call, so the client must keep it for the whole call. */
export async function createRealtimeSession(offerSdp: string): Promise<NewSessionResult> {
  const result = await call<NewSessionResult>('/sessions/new', 'POST', {
    sessionDescription: { type: 'offer', sdp: offerSdp },
  });
  if (!isValidSessionId(result?.sessionId)) throw new RealtimeError('Realtime returned no session id');
  return result;
}

/** Publish local tracks, or pull tracks that another session published. */
export async function addRealtimeTracks(
  sessionId: string,
  tracks: RealtimeTrack[],
  offerSdp?: string,
): Promise<NewTracksResult> {
  const body: Record<string, unknown> = { tracks };
  if (offerSdp) body.sessionDescription = { type: 'offer', sdp: offerSdp };
  return call<NewTracksResult>(`/sessions/${sessionId}/tracks/new`, 'POST', body);
}

/** Hand Cloudflare our answer when the last request needed a renegotiation. */
export async function sendRealtimeAnswer(sessionId: string, answerSdp: string): Promise<void> {
  await call<Record<string, unknown>>(`/sessions/${sessionId}/renegotiate`, 'PUT', {
    sessionDescription: { type: 'answer', sdp: answerSdp },
  });
}
