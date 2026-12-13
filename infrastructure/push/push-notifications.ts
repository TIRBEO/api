// ═══ PUSH NOTIFICATIONS — FCM (free) with Web Push / VAPID fallback ═══
// Two providers share one table: a row whose `endpoint` starts with `fcm:` is
// a Firebase Cloud Messaging device token; anything else is a Web Push
// subscription. FCM is free with no credit card, so it is preferred when
// configured, and VAPID keeps working untouched when it is not.
import { isSafePushEndpointAtSendTime } from '@/infrastructure/push/endpoint-guard';
import { FCM_PREFIX, isFcmConfigured, isFcmToken, sendFcmToTokens, toFcmToken } from '@/infrastructure/push/fcm';

const PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY || '';
const PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const SUBJECT = process.env.VAPID_SUBJECT || 'mailto:support@tirbeo.com';

let configured = false;
if (PUBLIC_KEY && PRIVATE_KEY) {
  try {
    const webpush = require('web-push');
    webpush.setVapidDetails(SUBJECT, PUBLIC_KEY, PRIVATE_KEY);
    configured = true;
  } catch (err) {
    console.error('[PUSH] Failed to configure web-push:', (err as any)?.message);
  }
} else {
  console.warn('[PUSH] VAPID keys missing — push disabled. Set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY');
}

// In-memory fallback if DB is unavailable (dev / migration pending)
const memByEndpoint = new Map<string, { id: string; userId: string; endpoint: string; p256dh: string; auth: string; userAgent: string | null; createdAt: Date; lastUsedAt: Date }>();
let memNextId = 1;
function memMakeId() { return `push_${memNextId++}_${Date.now()}`; }

// Resolve an app path (or absolute URL) against the dashboard origin so the
// service worker always opens a canonical link on click.
function getAppUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const { getDashboardBaseUrl } = require('@/config/app-urls');
  const base = getDashboardBaseUrl().replace(/\/$/, '');
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

export function isPushConfigured(): boolean { return configured || isFcmConfigured(); }
export function isVapidConfigured(): boolean { return configured; }
export function getVapidPublicKey(): string | null { return configured ? PUBLIC_KEY : null; }
export function getPushProviders(): { fcm: boolean; webPush: boolean } {
  return { fcm: isFcmConfigured(), webPush: configured };
}

async function getPrisma() {
  try { const { prisma } = await import('@/infrastructure/db/prisma'); return prisma; } catch { return null; }
}

export async function getUserPushSubscriptions(userId: string) {
  const prisma = await getPrisma();
  if (prisma && (prisma as any).pushSubscription) {
    try {
      const rows = await (prisma as any).pushSubscription.findMany({ where: { userId }, orderBy: { createdAt: 'desc' } });
      return rows.map((r: any) => ({ id: r.id, userId: r.userId, endpoint: r.endpoint, p256dh: r.p256dh, auth: r.auth, userAgent: r.userAgent, createdAt: r.createdAt, lastUsedAt: r.lastUsedAt }));
    } catch (e: any) {
      if (!e.message?.includes('does not exist')) console.error('[PUSH] DB read failed, falling back to memory:', e.message);
    }
  }
  // Fallback: in-memory
  const out: typeof memByEndpoint extends Map<any, infer V> ? V[] : never = [] as any;
  for (const v of memByEndpoint.values()) if (v.userId === userId) out.push(v);
  return (out as any).sort((a: any, b: any) => b.createdAt.getTime() - a.createdAt.getTime());
}

export async function subscribeToPush(userId: string, subscription: { endpoint: string; p256dh: string; auth: string }, userAgent?: string) {
  if (!subscription.endpoint || !subscription.p256dh || !subscription.auth) throw new Error('Missing subscription keys');

  // The opt-in that governs push is the notification-settings push switch
  // (prefs.push). This used to consult the analytics-tracking consent — a
  // different decision nobody made about push, default off — so turning push
  // on registered nothing until an unrelated privacy switch flipped too.
  try {
    const { loadNotificationPrefs } = await import('@/features/notifications/notifications');
    const prefs = await loadNotificationPrefs(userId);
    if (prefs.push === false) {
      console.log(`[PUSH] Subscription blocked — push is off in notification settings for ${userId}`);
      throw new Error('Push notifications are turned off in your notification settings');
    }
  } catch (err: any) {
    // Re-throw the settings error, ignore import errors
    if (err?.message?.includes('turned off')) throw err;
  }
  const prisma = await getPrisma();
  if (prisma && (prisma as any).pushSubscription) {
    try {
      const rec = await (prisma as any).pushSubscription.upsert({
        where: { endpoint: subscription.endpoint },
        update: { userId, p256dh: subscription.p256dh, auth: subscription.auth, userAgent: userAgent || null, lastUsedAt: new Date() },
        create: { userId, endpoint: subscription.endpoint, p256dh: subscription.p256dh, auth: subscription.auth, userAgent: userAgent || null },
      });
      return { id: rec.id };
    } catch (e: any) {
      console.error('[PUSH] DB upsert failed, using memory:', e.message);
    }
  }
  const now = new Date();
  const existing = memByEndpoint.get(subscription.endpoint);
  if (existing) {
    existing.userId = userId; existing.p256dh = subscription.p256dh; existing.auth = subscription.auth; existing.userAgent = userAgent || null; existing.lastUsedAt = now;
    return { id: existing.id };
  }
  const id = memMakeId();
  memByEndpoint.set(subscription.endpoint, { id, userId, endpoint: subscription.endpoint, p256dh: subscription.p256dh, auth: subscription.auth, userAgent: userAgent || null, createdAt: now, lastUsedAt: now });
  return { id };
}

/**
 * Register a browser FCM token. Stored in `endpoint` as `fcm:<token>` so the
 * existing table, prefs gate and pruning job keep working unchanged.
 */
export async function subscribeFcmToken(userId: string, token: string, userAgent?: string) {
  if (!token || token.length < 20) throw new Error('Missing FCM token');
  if (!isFcmConfigured()) throw new Error('Firebase Cloud Messaging not configured');

  try {
    const { loadNotificationPrefs } = await import('@/features/notifications/notifications');
    const prefs = await loadNotificationPrefs(userId);
    if (prefs.push === false) throw new Error('Push notifications are turned off in your notification settings');
  } catch (err: any) {
    if (err?.message?.includes('turned off')) throw err;
  }

  const endpoint = `${FCM_PREFIX}${toFcmToken(token)}`;
  const prisma = await getPrisma();
  if (prisma && (prisma as any).pushSubscription) {
    try {
      const rec = await (prisma as any).pushSubscription.upsert({
        where: { endpoint },
        update: { userId, userAgent: userAgent || null, lastUsedAt: new Date() },
        create: { userId, endpoint, p256dh: '', auth: '', userAgent: userAgent || null },
      });
      return { id: rec.id, provider: 'fcm' as const };
    } catch (e: any) {
      console.error('[PUSH] FCM token upsert failed, using memory:', e.message);
    }
  }
  const now = new Date();
  const existing = memByEndpoint.get(endpoint);
  if (existing) {
    existing.userId = userId; existing.lastUsedAt = now; existing.userAgent = userAgent || null;
    return { id: existing.id, provider: 'fcm' as const };
  }
  const id = memMakeId();
  memByEndpoint.set(endpoint, { id, userId, endpoint, p256dh: '', auth: '', userAgent: userAgent || null, createdAt: now, lastUsedAt: now });
  return { id, provider: 'fcm' as const };
}

export async function unsubscribeFromPush(userId: string, endpoint: string) {
  const prisma = await getPrisma();
  if (prisma && (prisma as any).pushSubscription) {
    try { await (prisma as any).pushSubscription.deleteMany({ where: { userId, endpoint } }); } catch {}
  }
  const mem = memByEndpoint.get(endpoint);
  if (mem && mem.userId === userId) memByEndpoint.delete(endpoint);
  return { ok: true };
}

export async function sendPushNotification(userIdOrSubscription: string | { endpoint: string; p256dh: string; auth: string }, payload?: { title: string; body?: string; icon?: string; url?: string; tag?: string }): Promise<{ sent: number; failed: number }> {
  if (!isPushConfigured()) return { sent: 0, failed: 0 };
  let subs: { endpoint: string; p256dh: string; auth: string; id?: string }[];
  if (typeof userIdOrSubscription === 'string') {
    // The push switch in notification settings is the gate — the same prefs
    // value createNotification already consults. Analytics consent used to
    // decide here, which is a different question entirely.
    try {
      const { loadNotificationPrefs } = await import('@/features/notifications/notifications');
      const prefs = await loadNotificationPrefs(userIdOrSubscription);
      if (prefs.push === false) {
        if (process.env.NODE_ENV === 'production') {
          console.log(`[PUSH] Send skipped — push is off in notification settings for ${userIdOrSubscription}`);
        }
        return { sent: 0, failed: 0 };
      }
    } catch {}
    subs = (await getUserPushSubscriptions(userIdOrSubscription)).map((s: { id: string; endpoint: string; p256dh: string; auth: string }) => ({ endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth, id: s.id }));
  } else {
    subs = [userIdOrSubscription];
  }
  if (subs.length === 0) return { sent: 0, failed: 0 };

  let sent = 0, failed = 0;

  // ── FCM leg (free tier, no credit card) ──
  const fcmSubs = subs.filter((s) => isFcmToken(s.endpoint));
  if (fcmSubs.length > 0 && isFcmConfigured()) {
    const url = payload?.url ? getAppUrl(payload.url) : getAppUrl('/settings/notifications');
    const fcm = await sendFcmToTokens(fcmSubs.map((s) => s.endpoint), {
      title: payload?.title || 'Tirbeo',
      body: payload?.body || '',
      icon: payload?.icon || getAppUrl('/icons/notification.png'),
      url,
      tag: payload?.tag || 'tirbeo-notification',
    });
    sent += fcm.sent;
    failed += fcm.failed;
    if (fcm.sent > 0) {
      const prisma = await getPrisma();
      for (const sub of fcmSubs) {
        if (prisma && (prisma as any).pushSubscription && sub.id) {
          try { await (prisma as any).pushSubscription.update({ where: { id: sub.id }, data: { lastUsedAt: new Date() } }); } catch {}
        } else {
          const mem = memByEndpoint.get(sub.endpoint);
          if (mem) mem.lastUsedAt = new Date();
        }
      }
    }
    // Dead tokens are deleted so they are not retried forever.
    for (const dead of fcm.invalidTokens) {
      const prisma = await getPrisma();
      if (prisma && (prisma as any).pushSubscription) {
        try { await (prisma as any).pushSubscription.deleteMany({ where: { endpoint: `${FCM_PREFIX}${dead}` } }); } catch {}
      }
      memByEndpoint.delete(`${FCM_PREFIX}${dead}`);
    }
  }

  // ── Web Push / VAPID leg (kept as a fallback) ──
  let webpush: any = null;
  if (configured) { try { webpush = require('web-push'); } catch { webpush = null; } }
  if (!webpush) return { sent, failed };
  const vapidSubs = subs.filter((s) => !isFcmToken(s.endpoint));
  if (vapidSubs.length === 0) return { sent, failed };
  await Promise.all(vapidSubs.map(async (sub) => {
    try {
      if (!(await isSafePushEndpointAtSendTime(sub.endpoint))) {
        failed++;
        console.warn('[PUSH] send refused — endpoint no longer resolves to a public address:', sub.endpoint);
        return;
      }
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, JSON.stringify({
        title: payload?.title || 'Tirbeo',
        body: payload?.body || '',
        icon: payload?.icon || getAppUrl('/icons/notification.png'),
        badge: getAppUrl('/icons/badge.png'),
        url: payload?.url ? getAppUrl(payload.url) : getAppUrl('/settings/notifications'),
        tag: payload?.tag || 'tirbeo-notification',
        timestamp: Date.now(),
      }), { TTL: 3600 });
      sent++;
      // Update lastUsedAt in DB or memory
      const prisma = await getPrisma();
      if (prisma && (prisma as any).pushSubscription && sub.id) {
        try { await (prisma as any).pushSubscription.update({ where: { id: sub.id }, data: { lastUsedAt: new Date() } }); } catch {}
      } else {
        const mem = memByEndpoint.get(sub.endpoint);
        if (mem) mem.lastUsedAt = new Date();
      }
    } catch (err: any) {
      failed++;
      const status = err?.statusCode;
      if (status === 404 || status === 410) {
        // Prune stale endpoint
        const prisma = await getPrisma();
        if (prisma && (prisma as any).pushSubscription) try { await (prisma as any).pushSubscription.deleteMany({ where: { endpoint: sub.endpoint } }); } catch {}
        memByEndpoint.delete(sub.endpoint);
      } else {
        console.warn('[PUSH] send failed:', err?.message || err);
      }
    }
  }));
  return { sent, failed };
}

/** Nightly prune: delete push subscriptions not used in 60 days. Runs hourly check + daily Vercel cron. */
export async function pruneStalePushSubscriptions(maxAgeDays = 60): Promise<number> {
  const cutoff = new Date(Date.now() - maxAgeDays * 86_400_000);
  let deleted = 0;
  const prisma = await getPrisma();
  if (prisma && (prisma as any).pushSubscription) {
    try {
      const res = await (prisma as any).pushSubscription.deleteMany({ where: { lastUsedAt: { lt: cutoff } } });
      deleted += res.count || 0;
    } catch (e: any) {
      console.error('[PUSH] prune DB failed:', e.message);
    }
  }
  for (const [ep, rec] of Array.from(memByEndpoint.entries())) {
    if (rec.lastUsedAt < cutoff) { memByEndpoint.delete(ep); deleted++; }
  }
  if (deleted > 0) console.log(`[PUSH] pruned ${deleted} stale push subscriptions (> ${maxAgeDays}d)`);
  return deleted;
}
