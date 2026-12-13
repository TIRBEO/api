/**
 * Firebase Realtime Database delivery (free Spark plan, no credit card).
 *
 * Writes the same notification event the WebSocket / Pusher layers carry, at
 *   /users/{userId}/notifications/{notificationId}
 *   /users/{userId}/lastEvent
 * so a client can subscribe with the Firebase JS SDK and fall back to that
 * when the socket is down. REST PUT/PATCH means no SDK and no bundle change on
 * the server.
 *
 * Fire and forget by contract: a broken RTDB must never fail a notification.
 */
import { firebaseProjectId, getFirebaseAccessToken, isFirebaseConfigured } from '@/infrastructure/firebase/service-account';

export function rtdbBaseUrl(): string | null {
  const explicit = process.env.FIREBASE_DATABASE_URL;
  if (explicit) return explicit.replace(/\/$/, '');
  const projectId = firebaseProjectId();
  if (!projectId) return null;
  // New projects get the <project>-default-rtdb.<region>.firebasedatabase.app
  // host; the legacy firebaseio.com host still works for older projects.
  return process.env.FIREBASE_RTDB_HOST
    ? `https://${process.env.FIREBASE_RTDB_HOST.replace(/^https?:\/\//, '').replace(/\/$/, '')}`
    : `https://${projectId}-default-rtdb.firebaseio.com`;
}

export function isRtdbConfigured(): boolean {
  return isFirebaseConfigured() && !!rtdbBaseUrl();
}

function safePath(path: string): string {
  // A user id or notification id must never escape `/users/<id>`.
  return path.replace(/[.#$/\[\]]/g, '_');
}

async function write(path: string, value: unknown, method: 'PUT' | 'PATCH'): Promise<boolean> {
  if (!isRtdbConfigured()) return false;
  const base = rtdbBaseUrl();
  const token = await getFirebaseAccessToken();
  if (!base || !token) return false;
  try {
    const res = await fetch(`${base}/${path}.json?access_token=${encodeURIComponent(token)}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    });
    if (!res.ok) {
      console.warn('[RTDB] write failed:', res.status, (await res.text()).slice(0, 200));
      return false;
    }
    return true;
  } catch (err: any) {
    console.warn('[RTDB] write threw:', err?.message || err);
    return false;
  }
}

/** Mirror a user-scoped realtime event. Never throws. */
export async function rtdbNotifyUser(
  userId: string,
  data: { type?: string; data?: unknown; notificationId?: string },
): Promise<boolean> {
  if (!isRtdbConfigured() || !userId) return false;
  const uid = safePath(userId);
  const event = {
    type: data.type || 'notification',
    payload: data.data ?? null,
    at: new Date().toISOString(),
  };
  const ok = await write(`users/${uid}/lastEvent`, event, 'PUT');
  const id = data.notificationId;
  if (id) {
    await write(`users/${uid}/notifications/${safePath(id)}`, event, 'PUT');
  }
  return ok;
}

/** Remove a notification from the realtime mirror (called on delete). */
export async function rtdbRemoveNotification(userId: string, notificationId: string): Promise<boolean> {
  if (!isRtdbConfigured() || !userId || !notificationId) return false;
  return write(`users/${safePath(userId)}/notifications/${safePath(notificationId)}`, null, 'PUT');
}
