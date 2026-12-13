/**
 * Firebase Cloud Messaging (HTTP v1) — the free, no-credit-card push channel.
 *
 * FCM v1 has no multicast endpoint, so tokens are sent one at a time with a
 * small concurrency cap. The free tier allows this; it only limits request
 * rate, not count.
 *
 * Tokens are stored in `push_subscriptions.endpoint` with the prefix `fcm:` so
 * the existing table, pruning job and API shapes keep working without a
 * migration. A row is an FCM token iff its endpoint starts with that prefix.
 */
import { firebaseProjectId, getFirebaseAccessToken, isFirebaseConfigured } from '@/infrastructure/firebase/service-account';

export const FCM_PREFIX = 'fcm:';
const MAX_PARALLEL = 8;

export function isFcmConfigured(): boolean {
  return isFirebaseConfigured() && !!firebaseProjectId();
}

export function isFcmToken(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(FCM_PREFIX);
}

export function toFcmToken(endpointOrToken: string): string {
  return isFcmToken(endpointOrToken) ? endpointOrToken.slice(FCM_PREFIX.length) : endpointOrToken;
}

export type FcmPayload = {
  title: string;
  body?: string;
  icon?: string;
  url?: string;
  tag?: string;
};

export type FcmResult = { sent: number; failed: number; invalidTokens: string[] };

function messageFor(token: string, payload: FcmPayload) {
  const link = payload.url || '/settings/notifications';
  return {
    message: {
      token,
      notification: {
        title: payload.title || 'Tirbeo',
        body: payload.body || '',
        ...(payload.icon ? { image: payload.icon } : {}),
      },
      data: {
        url: link,
        tag: payload.tag || 'tirbeo-notification',
        // The web client reads `url` from the data payload on click.
      },
      webpush: {
        headers: { Urgency: 'high', TTL: '3600' },
        notification: {
          icon: payload.icon || undefined,
          tag: payload.tag || 'tirbeo-notification',
          ...(payload.url ? { click_action: payload.url } : {}),
        },
        fcm_options: { link: payload.url || undefined },
      },
      apns: { payload: { aps: { sound: 'default' } } },
      android: { priority: 'HIGH' as const },
    },
  };
}

/** Send one payload to many device tokens. Unregistered tokens are reported back. */
export async function sendFcmToTokens(tokens: string[], payload: FcmPayload): Promise<FcmResult> {
  const result: FcmResult = { sent: 0, failed: 0, invalidTokens: [] };
  if (!isFcmConfigured() || tokens.length === 0) return result;

  const projectId = firebaseProjectId();
  const accessToken = await getFirebaseAccessToken();
  if (!projectId || !accessToken) return result;

  const pid: string = projectId;
  const url = `https://fcm.googleapis.com/v1/projects/${pid}/messages:send`;
  const queue = [...new Set(tokens)];
  let cursor = 0;

  async function worker() {
    while (cursor < queue.length) {
      const token = queue[cursor++];
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(messageFor(toFcmToken(token), payload)),
        });
        if (res.ok) {
          result.sent++;
          continue;
        }
        result.failed++;
        const text = await res.text();
        // 404 UNREGISTERED / 400 INVALID_ARGUMENT => token is dead, prune it.
        if (res.status === 404 || /UNREGISTERED|INVALID_ARGUMENT/.test(text)) {
          result.invalidTokens.push(toFcmToken(token));
        } else {
          console.warn('[FCM] send failed:', res.status, text.slice(0, 300));
        }
      } catch (err: any) {
        result.failed++;
        console.warn('[FCM] send threw:', err?.message || err);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, queue.length) }, () => worker()));
  return result;
}

/**
 * Browser-side config. Public by design: these values ship in the client
 * bundle, exactly like the VAPID public key did.
 */
export function fcmWebConfig(): {
  apiKey: string;
  authDomain?: string;
  projectId: string;
  messagingSenderId?: string;
  appId?: string;
  vapidKey?: string;
} | null {
  const projectId = firebaseProjectId();
  const apiKey = process.env.NEXT_PUBLIC_FIREBASE_API_KEY || process.env.FIREBASE_API_KEY;
  if (!projectId || !apiKey) return null;
  return {
    apiKey,
    projectId,
    authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || `${projectId}.firebaseapp.com`,
    messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
    appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
    vapidKey: process.env.NEXT_PUBLIC_FIREBASE_VAPID_KEY,
  };
}
