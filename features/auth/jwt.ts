import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import { getRedis } from '@/features/auth/redis';

function getSecret(): Uint8Array {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('JWT_SECRET environment variable is required');
  }
  // HS256 security is exactly the secret's entropy. A short or placeholder value
  // is crackable offline from any captured token, and a captured token is a
  // session cookie a user pastes into a support thread. Refuse it loudly in
  // production rather than sign something an attacker can brute-force.
  if (
    process.env.NODE_ENV === 'production' &&
    (secret.length < 32 || PLACEHOLDER_SECRETS.has(secret.toLowerCase()))
  ) {
    throw new Error('JWT_SECRET is too weak for production: use a 32+ character random value that is not a placeholder');
  }
  return new TextEncoder().encode(secret);
}

const PLACEHOLDER_SECRETS = new Set([
  'secret',
  'changeme',
  'change-me',
  'your-secret-key',
  'yoursecretkey',
  'jwt-secret',
  'jwtsecret',
  'test',
  'dev',
  'password',
  'tirbeo',
]);

const COOKIE_NAME = '__session';

interface SessionPayload extends JWTPayload {
  sub: string;
  sid: string;
  adminRole?: string;
}

export async function signToken(userId: string, sessionId: string, adminRole?: string): Promise<string> {
  const payload: Record<string, any> = { sub: userId, sid: sessionId };
  if (adminRole) payload.adminRole = adminRole;
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
     .setExpirationTime('15m')
     .sign(getSecret());
}

export async function verifyToken(token: string): Promise<SessionPayload | null> {
  try {
    const { payload } = await jwtVerify(token, getSecret(), { algorithms: ['HS256'] });
    if (!payload.sub || !payload.sid) return null;
    return payload as SessionPayload;
  } catch {
    return null;
  }
}

export async function signTemp2faToken(userId: string): Promise<string> {
  return new SignJWT({ sub: userId, purpose: '2fa' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(getSecret());
}

export async function verifyTemp2faToken(token: string): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, getSecret(), { algorithms: ['HS256'] });
    if (payload.sub && payload.purpose === '2fa') return payload.sub as string;
    return null;
  } catch {
    return null;
  }
}

/**
 * Short-lived re-authentication proof (sensitive actions like passkey removal).
 * Issued only after a successful passkey assertion with userVerification, and
 * checked by destructive handlers so a stolen session cookie alone cannot
 * revoke credentials.
 */
export async function signReauthToken(userId: string): Promise<string> {
  return new SignJWT({ sub: userId, purpose: 'passkey-reauth' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(getSecret());
}

export async function verifyReauthToken(token: string): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, getSecret(), { algorithms: ['HS256'] });
    if (payload.sub && payload.purpose === 'passkey-reauth') return payload.sub as string;
    return null;
  } catch {
    return null;
  }
}

export async function signTempPasswordChangeToken(userId: string): Promise<string> {
  return new SignJWT({ sub: userId, purpose: 'password-change' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(getSecret());
}

export async function verifyTempPasswordChangeToken(token: string): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, getSecret(), { algorithms: ['HS256'] });
    if (payload.sub && payload.purpose === 'password-change') return payload.sub as string;
    return null;
  } catch {
    return null;
  }
}

const RESET_TOKEN_TTL_MS = 15 * 60 * 1000;

function redisSafe(): any {
  try { return getRedis() || null; } catch { return null; }
}

/**
 * A reset link is good for one password change.
 *
 * The `jti` is the handle: minted into Redis with the token's own lifetime, and
 * deleted by the first request that spends it. `verifyPasswordResetToken` stays
 * a pure read — the audit trail and the "is this link still live" step both ask
 * it without consuming — and only `consumePasswordResetToken` burns the link.
 * Without that split, merely checking a token would destroy the reset it is for.
 */
async function readResetClaims(token: string): Promise<{ userId: string; jti: string } | null> {
  try {
    const { payload } = await jwtVerify(token, getSecret(), { algorithms: ['HS256'] });
    if (!payload.sub || payload.purpose !== 'password-reset') return null;
    return { userId: payload.sub as string, jti: (payload.jti as string) || '' };
  } catch {
    return null;
  }
}

async function spendResetJti(jti: string): Promise<'live' | 'spent' | 'untracked'> {
  const r = redisSafe();
  if (!r) return 'untracked';
  try {
    const v = await r.eval(
      "local x = redis.call('GET', KEYS[1]) if x then redis.call('DEL', KEYS[1]) end return x or ''",
      1, `reset:${jti}`,
    );
    return typeof v === 'string' && v ? 'live' : 'spent';
  } catch {
    // Redis answered badly, which is not evidence of a replay. The 15-minute
    // expiry and the session revocation that follows a change still apply.
    return 'untracked';
  }
}

export async function signPasswordResetToken(userId: string): Promise<string> {
  const jti = crypto.randomUUID();
  const token = await new SignJWT({ sub: userId, purpose: 'password-reset' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setJti(jti)
    .setExpirationTime('15m')
    .sign(getSecret());
  const r = redisSafe();
  if (r && jti) await r.set(`reset:${jti}`, userId, 'PX', RESET_TOKEN_TTL_MS).catch(() => {});
  return token;
}

export async function verifyPasswordResetToken(token: string): Promise<string | null> {
  return (await readResetClaims(token))?.userId ?? null;
}

/** Verify and consume: the answer is the subject only for the first caller. */
export async function consumePasswordResetToken(token: string): Promise<string | null> {
  const claims = await readResetClaims(token);
  if (!claims) return null;
  if (!claims.jti) return claims.userId;
  const state = await spendResetJti(claims.jti);
  if (state === 'spent') {
    console.warn('[RESET-TOKEN] replay refused', { jti: claims.jti.slice(0, 8) });
    return null;
  }
  return claims.userId;
}

export async function signSuspiciousLoginToken(userId: string): Promise<string> {
  return new SignJWT({ sub: userId, purpose: 'suspicious-login' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('15m')
    .sign(getSecret());
}

export async function verifySuspiciousLoginToken(token: string): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, getSecret(), { algorithms: ['HS256'] });
    if (payload.sub && payload.purpose === 'suspicious-login') return payload.sub as string;
    return null;
  } catch {
    return null;
  }
}

export { COOKIE_NAME };

export async function signSessionRevokeToken(sessionId: string): Promise<string> {
  return new SignJWT({ sub: sessionId, purpose: 'session-revoke' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('24h')
    .sign(getSecret());
}

export async function verifySessionRevokeToken(token: string): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, getSecret(), { algorithms: ['HS256'] });
    if (payload.sub && payload.purpose === 'session-revoke') return payload.sub as string;
    return null;
  } catch {
    return null;
  }
}

export interface MagicLinkPayload {
  userId: string;
  jti: string;
  expiresAt: number;
}

export async function signMagicLinkToken(userId: string): Promise<string> {
  return new SignJWT({ sub: userId, purpose: 'magic-link' })
    .setProtectedHeader({ alg: 'HS256' })
    .setJti(crypto.randomUUID())
    .setIssuedAt()
    .setExpirationTime('15m')
    .sign(getSecret());
}

export async function verifyMagicLinkToken(token: string): Promise<MagicLinkPayload | null> {
  try {
    const { payload } = await jwtVerify(token, getSecret(), { algorithms: ['HS256'] });
    if (payload.sub && payload.purpose === 'magic-link' && payload.jti) {
      const exp = typeof payload.exp === 'number' ? payload.exp : 0;
      return { userId: payload.sub as string, jti: payload.jti as string, expiresAt: exp };
    }
    return null;
  } catch {
    return null;
  }
}

export async function signOauthStateToken(nonce: string, redirect?: string, link?: boolean): Promise<string> {
  return new SignJWT({ purpose: 'oauth-state', nonce, redirect: redirect || '', link: !!link })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(getSecret());
}

export async function verifyOauthStateToken(
  token: string,
): Promise<{ nonce: string; redirect: string; link: boolean } | null> {
  try {
    const { payload } = await jwtVerify(token, getSecret(), { algorithms: ['HS256'] });
    if (payload.purpose !== 'oauth-state' || !payload.nonce) return null;
    return { nonce: payload.nonce as string, redirect: (payload.redirect as string) || '', link: !!payload.link };
  } catch {
    return null;
  }
}

export async function signMergeToken(data: {
  provider: string;
  providerId: string;
  email: string;
  name: string;
  photoUrl?: string;
  existingUserId: string;
}): Promise<string> {
  return new SignJWT({ purpose: 'merge-account', ...data })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(getSecret());
}

export async function verifyMergeToken(
  token: string,
): Promise<{ provider: string; providerId: string; email: string; name: string; photoUrl?: string; existingUserId: string } | null> {
  try {
    const { payload } = await jwtVerify(token, getSecret(), { algorithms: ['HS256'] });
    if (payload.purpose !== 'merge-account') return null;
    return {
      provider: payload.provider as string,
      providerId: payload.providerId as string,
      email: payload.email as string,
      name: payload.name as string,
      photoUrl: (payload.photoUrl as string) || undefined,
      existingUserId: payload.existingUserId as string,
    };
  } catch { return null; }
}

// ═══ PENDING OAUTH SIGNUP ═══
// Signed, short-lived token carrying the provider profile while the user
// reviews the account-creation screen. No account exists until they accept.

export async function signPendingSignupToken(data: {
  provider: string;
  providerId: string;
  email: string;
  name?: string;
  photoUrl?: string;
  /** Optional post-signup redirect target (validated by isAllowedRedirect). */
  redirect?: string;
}): Promise<string> {
  return new SignJWT({ purpose: 'pending-oauth-signup', ...data })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('15m')
    .sign(getSecret());
}

export async function verifyPendingSignupToken(
  token: string,
): Promise<{ provider: string; providerId: string; email: string; name?: string; photoUrl?: string; redirect?: string } | null> {
  try {
    const { payload } = await jwtVerify(token, getSecret(), { algorithms: ['HS256'] });
    if (payload.purpose !== 'pending-oauth-signup') return null;
    if (!payload.provider || !payload.providerId || !payload.email) return null;
    return {
      provider: payload.provider as string,
      providerId: payload.providerId as string,
      email: payload.email as string,
      name: (payload.name as string) || undefined,
      photoUrl: (payload.photoUrl as string) || undefined,
      redirect: (payload.redirect as string) || undefined,
    };
  } catch {
    return null;
  }
}

// ── OAuth consent token (5 min, purpose: 'oauth-consent') ──
// Used when SameSite=Lax cookies aren't sent on cross-origin POST from dashboard to API.
export async function signConsentToken(userId: string): Promise<string> {
  return new SignJWT({ sub: userId, purpose: 'oauth-consent' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(getSecret());
}

export async function verifyConsentToken(token: string): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, getSecret(), { algorithms: ['HS256'] });
    if (payload.sub && payload.purpose === 'oauth-consent') return payload.sub as string;
    return null;
  } catch {
    return null;
  }
}

// ── Email proof (10 min, purpose: 'email-proof') ──
// Issued by /api/auth/email-exists after an address is confirmed. The send
// endpoints read it back so a request can only target the address that was
// checked on the page before it, not one typed into a later field.
export async function signEmailProof(email: string): Promise<string> {
  return new SignJWT({ email: email.toLowerCase(), purpose: 'email-proof' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(getSecret());
}

export async function verifyEmailProof(token: string): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, getSecret(), { algorithms: ['HS256'] });
    if (payload.purpose !== 'email-proof' || typeof payload.email !== 'string') return null;
    return payload.email.toLowerCase();
  } catch {
    return null;
  }
}
