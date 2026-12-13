/**
 * Firebase service-account credentials + OAuth2 access tokens, without the
 * firebase-admin SDK. A plain signed JWT (RS256) exchanged at Google's token
 * endpoint works on Node, Vercel and Cloudflare Workers alike.
 *
 * Credentials come from either:
 *   - FIREBASE_SERVICE_ACCOUNT_JSON  (the whole service-account file, one line)
 *   - FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY
 *
 * Nothing here throws at import time: an unconfigured project simply reports
 * itself as unconfigured so every caller can no-op like the old VAPID code.
 */
import { SignJWT, importPKCS8 } from 'jose';

type Credentials = {
  projectId: string;
  clientEmail: string;
  privateKey: string;
};

let cachedCreds: Credentials | null | undefined;
let cachedToken: { value: string; expiresAt: number } | null = null;
let inFlightToken: Promise<string | null> | null = null;

function normaliseKey(raw: string): string {
  // Vercel / .env files store newlines as the two characters \n.
  return raw.includes('\\n') ? raw.replace(/\\n/g, '\n') : raw;
}

export function firebaseCredentials(): Credentials | null {
  if (cachedCreds !== undefined) return cachedCreds;

  const json = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (json) {
    try {
      const parsed = JSON.parse(json);
      if (parsed.project_id && parsed.client_email && parsed.private_key) {
        cachedCreds = {
          projectId: parsed.project_id,
          clientEmail: parsed.client_email,
          privateKey: normaliseKey(parsed.private_key),
        };
        return cachedCreds;
      }
      console.error('[FIREBASE] FIREBASE_SERVICE_ACCOUNT_JSON is missing project_id/client_email/private_key');
    } catch (err: any) {
      console.error('[FIREBASE] FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON:', err?.message || err);
    }
  }

  const projectId = process.env.FIREBASE_PROJECT_ID || '';
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL || '';
  const privateKey = normaliseKey(process.env.FIREBASE_PRIVATE_KEY || '');
  cachedCreds = projectId && clientEmail && privateKey ? { projectId, clientEmail, privateKey } : null;
  return cachedCreds;
}

export function firebaseProjectId(): string | null {
  return firebaseCredentials()?.projectId || process.env.FIREBASE_PROJECT_ID || null;
}

export function isFirebaseConfigured(): boolean {
  return firebaseCredentials() !== null;
}

/**
 * A cached OAuth2 access token for the given scopes. The token is shared
 * across scopes through the cloud-platform scope, which covers FCM, Firestore
 * and the Realtime Database REST surfaces used in this project.
 */
export async function getFirebaseAccessToken(): Promise<string | null> {
  const creds = firebaseCredentials();
  if (!creds) return null;

  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.expiresAt - 60 > now) return cachedToken.value;
  if (inFlightToken) return inFlightToken;

  inFlightToken = (async () => {
    try {
      const key = await importPKCS8(creds.privateKey, 'RS256');
      const assertion = await new SignJWT({
        scope: [
          'https://www.googleapis.com/auth/firebase.messaging',
          'https://www.googleapis.com/auth/datastore',
          'https://www.googleapis.com/auth/cloud-platform',
        ].join(' '),
      })
        .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
        .setIssuer(creds.clientEmail)
        .setSubject(creds.clientEmail)
        .setAudience('https://oauth2.googleapis.com/token')
        .setIssuedAt(now)
        .setExpirationTime(now + 3600)
        .sign(key);

      const res = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }).toString(),
      });
      if (!res.ok) {
        console.error('[FIREBASE] token exchange failed:', res.status, (await res.text()).slice(0, 300));
        return null;
      }
      const data: any = await res.json();
      if (!data?.access_token) return null;
      const ttl = Number(data.expires_in) || 3600;
      cachedToken = { value: data.access_token, expiresAt: now + ttl };
      return cachedToken.value;
    } catch (err: any) {
      console.error('[FIREBASE] token mint failed:', err?.message || err);
      return null;
    } finally {
      inFlightToken = null;
    }
  })();

  return inFlightToken;
}

/**
 * A short-lived Firebase custom token for one user. The browser exchanges it
 * with signInWithCustomToken, and the Realtime Database rules can then say
 * `auth.uid === $uid`. Without this, the client would need public read access
 * to the event path, which would leak every user's notifications.
 *
 * The token proves identity only. It carries no administrative power, and it
 * expires within an hour.
 */
export async function createFirebaseCustomToken(
  uid: string,
  claims?: Record<string, unknown>,
  ttlSeconds = 3600,
): Promise<string | null> {
  if (!uid) return null;
  const creds = firebaseCredentials();
  if (!creds) return null;
  try {
    const key = await importPKCS8(creds.privateKey, 'RS256');
    const now = Math.floor(Date.now() / 1000);
    return await new SignJWT({ uid, ...(claims ?? {}) })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(creds.clientEmail)
      .setSubject(creds.clientEmail)
      .setAudience('https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit')
      .setIssuedAt(now)
      .setExpirationTime(now + Math.min(Math.max(ttlSeconds, 60), 3600))
      .sign(key);
  } catch (err: any) {
    console.error('[FIREBASE] custom token mint failed:', err?.message || err);
    return null;
  }
}

/** Test hook: drop cached credentials and token. */
export function resetFirebaseCache(): void {
  cachedCreds = undefined;
  cachedToken = null;
  inFlightToken = null;
}
