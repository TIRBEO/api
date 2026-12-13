/**
 * Firestore mirror for notifications — stage 1 of the database shift.
 *
 * Postgres via Prisma stays the source of truth for now. Every notification
 * written by `createNotification` is also copied to the `notifications`
 * Firestore collection, so:
 *   - the free Spark quota (50k reads / 20k writes per day) is measured
 *     against real traffic before any cutover,
 *   - a client can already read history from Firestore,
 *   - a rollback is a single env flag.
 *
 * Enable with FIREBASE_FIRESTORE_MIRROR=true. Dual-write is fire-and-forget:
 * a Firestore outage must never fail a notification.
 */
import { fsDelete, fsSet, isFirestoreConfigured } from '@/infrastructure/firebase/firestore-rest';

export const NOTIFICATIONS_COLLECTION = 'notifications';

export function isFirestoreMirrorEnabled(): boolean {
  return isFirestoreConfigured() && process.env.FIREBASE_FIRESTORE_MIRROR === 'true';
}

type MirrorableNotification = {
  id: string;
  userId: string;
  type: string;
  title: string;
  body?: string | null;
  icon?: string | null;
  link?: string | null;
  isRead?: boolean | null;
  metadata?: unknown;
  createdAt: Date | string;
};

function toDoc(notif: MirrorableNotification) {
  return {
    userId: notif.userId,
    type: notif.type,
    title: notif.title,
    body: notif.body ?? '',
    icon: notif.icon ?? '',
    link: notif.link ?? '',
    isRead: notif.isRead ?? false,
    metadata: (notif.metadata ?? {}) as Record<string, unknown>,
    createdAt: notif.createdAt instanceof Date ? notif.createdAt : new Date(notif.createdAt),
  };
}

/** Mirror one notification. Returns false when the mirror is off. */
export async function mirrorNotification(notif: MirrorableNotification): Promise<boolean> {
  if (!isFirestoreMirrorEnabled()) return false;
  return fsSet(NOTIFICATIONS_COLLECTION, notif.id, toDoc(notif));
}

export async function mirrorNotificationRead(notificationId: string, isRead: boolean): Promise<boolean> {
  if (!isFirestoreMirrorEnabled()) return false;
  return fsSet(NOTIFICATIONS_COLLECTION, notificationId, { isRead });
}

export async function mirrorNotificationDelete(notificationId: string): Promise<boolean> {
  if (!isFirestoreMirrorEnabled()) return false;
  return fsDelete(NOTIFICATIONS_COLLECTION, notificationId);
}
