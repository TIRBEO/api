import { NextRequest, NextResponse } from 'next/server';
import { requireSession } from '@/features/auth/http-guards';
import { subscribeToPush, subscribeFcmToken, isPushConfigured, getVapidPublicKey, getPushProviders } from '@/infrastructure/push/push-notifications';
import { fcmWebConfig } from '@/infrastructure/push/fcm';
import { isSafeExternalUrl } from '@/infrastructure/push/endpoint-guard';

export const runtime = 'nodejs';

export async function GET() {
  try {
    const providers = getPushProviders();
    return NextResponse.json({
      configured: isPushConfigured(),
      // `publicKey` is kept for existing web-push clients.
      publicKey: getVapidPublicKey(),
      providers,
      // Firebase web config the client needs to call getToken().
      fcm: providers.fcm ? fcmWebConfig() : null,
    });
  } catch {
    return NextResponse.json({ error: 'Failed to check push config' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await requireSession(request);
    if (session instanceof NextResponse) return session;

    if (!isPushConfigured()) {
      return NextResponse.json({ error: 'Push notifications not configured' }, { status: 503 });
    }

    // Consent gate: the notification-settings push switch owns this decision.
    const { loadNotificationPrefs } = await import('@/features/notifications/notifications');
    const prefs = await loadNotificationPrefs(session.userId);
    if (prefs.push === false) {
      return NextResponse.json({ error: 'Push notifications are turned off in your notification settings' }, { status: 403 });
    }

    const body: any = await request.json();

    // FCM device token path: { fcmToken } or { token }. This is the free
    // Firebase channel and needs no endpoint or VAPID keys.
    const fcmToken = body?.fcmToken || body?.token;
    if (fcmToken) {
      const userAgent = request.headers.get('user-agent') || undefined;
      const registered = await subscribeFcmToken(session.userId, String(fcmToken), userAgent);
      return NextResponse.json({ ok: true, provider: 'fcm', subscription: { id: registered.id } });
    }

    // Accept both { endpoint, p256dh, auth } and the standard
    // PushSubscriptionJSON { endpoint, keys: { p256dh, auth } } shape.
    const keys = body?.keys || body || {};
    const endpoint = body?.endpoint;
    const p256dh = keys.p256dh;
    const auth = keys.auth;

    if (!endpoint || !p256dh || !auth) {
      return NextResponse.json({ error: 'Missing subscription keys' }, { status: 400 });
    }

    // SEC/SSRF: reject endpoints pointing at private/loopback/metadata hosts
    // before storing — otherwise a compromised user could exfiltrate internal
    // data through the push delivery pipeline.
    if (!(await isSafeExternalUrl(endpoint))) {
      return NextResponse.json({ error: 'Invalid push endpoint URL' }, { status: 400 });
    }

    const userAgent = request.headers.get('user-agent') || undefined;

    const subscription = await subscribeToPush(
      session.userId,
      { endpoint, p256dh, auth },
      userAgent
    );

    return NextResponse.json({ ok: true, provider: 'web_push', subscription: { id: subscription.id } });
  } catch (err: any) {
    console.error('[PUSH] Subscribe error:', err?.message || err);
    return NextResponse.json({ error: 'Failed to subscribe' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const session = await requireSession(request);
    if (session instanceof NextResponse) return session;

    const { endpoint } = (await request.json()) as any;
    if (!endpoint) {
      return NextResponse.json({ error: 'Missing endpoint' }, { status: 400 });
    }

    const { unsubscribeFromPush } = await import('@/infrastructure/push/push-notifications');
    await unsubscribeFromPush(session.userId, endpoint);

    return NextResponse.json({ ok: true });
  } catch (err: any) {
    console.error('[PUSH] Unsubscribe error:', err?.message || err);
    return NextResponse.json({ error: 'Failed to unsubscribe' }, { status: 500 });
  }
}
