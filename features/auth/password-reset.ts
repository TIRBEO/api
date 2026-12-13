import { prisma } from '@/infrastructure/db/prisma';
import { hashOtpCode, verifyOtpCode } from '@/features/auth/password';
import { signPasswordResetToken, verifyPasswordResetToken, consumePasswordResetToken } from '@/features/auth/jwt';
import { addMinutes } from 'date-fns';
import { randomInt } from 'crypto';
import { enforceResendCooldown } from '@/features/auth/resend-cooldown';
import { getAccountsBaseUrl } from '@/config/app-urls';
import { fetchLoginUserByEmail, fetchLoginUserById } from '@/features/identity/tirbeo';
import { verifiedRecoveryAddress } from '@/features/auth/recovery-email';
import { blockFactsFor, blockWireFields } from '@/features/auth/blockFacts';

const RESET_TTL_MINUTES = 15;
const MAX_OTP_ATTEMPTS = 5;
const RESET_OTP_KIND = 'email';

/**
 * Fetch the latest live reset/login OTP for a user, enforcing the
 * 5-attempt cap (mirrors signup-otp.ts). A code that has been guessed wrong
 * MAX_OTP_ATTEMPTS times is invalidated so a fresh code is required.
 *
 * Only mailbox-bound rows (address set) qualify: the reauth and recovery
 * flows keep their emailed codes in the same `kind` with no address, and
 * reading across that line would let a reauth code answer for a password
 * reset — an elevation the reauth contract never promised.
 */
async function findLiveResetOtp(userId: string) {
  const otp = await prisma.otp.findFirst({
    where: { userId, kind: RESET_OTP_KIND, address: { not: null } },
    orderBy: { createdAt: 'desc' },
  });
  if (!otp) return null;
  if (otp.expiresAt < new Date()) {
    await prisma.otp.delete({ where: { id: otp.id } }).catch(() => {});
    return null;
  }
  if ((otp.attempts ?? 0) >= MAX_OTP_ATTEMPTS) {
    await prisma.otp.delete({ where: { id: otp.id } }).catch(() => {});
    return null;
  }
  return otp;
}

/** Register a failed guess; invalidates the code once the cap is hit. Returns
 *  the attempts now burned, read off the row we just wrote rather than off a
 *  value we read before — concurrent guesses must not share one slot. */
async function registerResetFailedAttempt(otpId: string): Promise<number> {
  const burned = await prisma.otp
    .update({ where: { id: otpId }, data: { attempts: { increment: 1 } }, select: { attempts: true } })
    .catch(() => null);
  const used = burned?.attempts ?? MAX_OTP_ATTEMPTS;
  if (used >= MAX_OTP_ATTEMPTS) {
    await prisma.otp.deleteMany({ where: { id: otpId } }).catch(() => {});
  }
  return used;
}

/**
 * Send through the features/email pipeline and WAIT for the result.
 * Callers turn a false result into a real error response — the old
 * fire-and-forget pattern reported "reset code sent" even when the
 * provider rejected the mail outright.
 */
async function sendInline(
  to: string,
  templateName: string,
  variables: Record<string, string>,
  logTag: string,
): Promise<{ success: boolean; error?: string }> {
  const { sendTemplateEmail } = await import('@/features/email/email');
  try {
    const result = await sendTemplateEmail(to, templateName, variables);
    if (result.success) return result;

    // Local development has no mail provider, and a reset flow that dies at
    // the send step cannot be tested. Print the mail to the console instead
    // and let the flow finish. Strictly non-production and strictly when no
    // provider is configured: production must keep failing loudly.
    const noProvider = !process.env.RESEND_API_KEY && !process.env.BREVO_API_KEY && !process.env.SMTP_HOST;
    if (process.env.NODE_ENV !== 'production' && noProvider) {
      console.warn(`[${logTag}] DEV mail sink — nothing was sent. to=${to} template=${templateName}`);
      for (const [key, value] of Object.entries(variables)) {
        console.warn(`[${logTag}] DEV   ${key} = ${value}`);
      }
      return { success: true };
    }

    console.error(`[${logTag}] Email send failed: ${result.error}`);
    return result;
  } catch (err: any) {
    console.error(`[${logTag}] Email send threw:`, err?.message || err);
    return { success: false, error: String(err?.message || err) };
  }
}

const SEND_FAILED = 'Could not send the email. Please try again.';

// Request password reset with OTP only — sends to primary email ONLY
export async function requestPasswordResetOtp(email: string): Promise<{ success: boolean; error?: string; code?: string }> {
  const user = await fetchLoginUserByEmail(email);
  if (!user) return { success: true };

  const code = (randomInt as Function)(100000, 1000000).toString();
  const otpHash = hashOtpCode(code);
  const expiresAt = addMinutes(new Date(), RESET_TTL_MINUTES);

  // otps has UNIQUE(kind, address) — a resend to the same mailbox must replace
  // the old row, not collide with it.
  await prisma.otp.deleteMany({ where: { kind: RESET_OTP_KIND, address: email.toLowerCase() } });
  await prisma.otp.create({
    data: { userId: user.id, kind: RESET_OTP_KIND, address: email.toLowerCase(), otpHash, expiresAt },
  });

  const send = await sendInline(email, 'password_reset_otp', { OTP: code, otp: code, name: user.name || 'there' }, 'PASSWORD RESET OTP');
  if (!send.success) return { success: false, error: SEND_FAILED };

  return { success: true, code };
}

// Request password reset with magic link ONLY — sends to primary email ONLY
export async function requestPasswordResetMagicLink(email: string): Promise<{ success: boolean; error?: string; resetUrl?: string }> {
  const user = await fetchLoginUserByEmail(email);
  if (!user) {
    return { success: true };
  }

  const resetToken = await signPasswordResetToken(user.id);
  const resetUrl = `${getAccountsBaseUrl()}/reset-password?token=${resetToken}`;
  const send = await sendInline(email, 'password_reset_link', { resetUrl, name: user.name || 'there' }, 'PASSWORD RESET MAGIC LINK');
  if (!send.success) return { success: false, error: SEND_FAILED };

  return { success: true, resetUrl };
}

// Request password reset — send the OTP to the user's recovery (secondary) email ONLY
export async function requestPasswordResetRecovery(email: string): Promise<{ success: boolean; error?: string; code?: string; retryAfterMs?: number }> {
  const user = await fetchLoginUserByEmail(email);
  if (!user) {
    // Don't reveal if user exists or has recovery email
    return { success: true };
  }
  // Banning lives in the status enum now: UserStatusKind includes 'banned'.
  // Only compare statuses the enum can actually hold.
  if (user.status === 'banned' || user.status === 'suspended' || user.status === 'deleted') {
    return { success: true };
  }
  // The login address may itself be the recovery address somebody typed into
  // the forgot-password field — deliver to the recovery row, never to itself.
  const recoveryEmail = await verifiedRecoveryAddress(user.id);
  if (!recoveryEmail || recoveryEmail.toLowerCase() === (user.email || '').toLowerCase()) {
    // Nothing proven to deliver to. Say nothing, send nothing: a code posted to
    // an unverified mailbox is a reset handed to whoever reads that inbox.
    return { success: true };
  }

  const cooldown = await enforceResendCooldown(`password-reset-recovery:${recoveryEmail.toLowerCase()}`);
  if (!cooldown.allowed) {
    return { success: false, error: 'Please wait before requesting another code.', retryAfterMs: cooldown.remainingMs };
  }

  const code = (randomInt as Function)(100000, 1000000).toString();
  const otpHash = hashOtpCode(code);
  const expiresAt = addMinutes(new Date(), RESET_TTL_MINUTES);

  // Recorded against the mailbox it was actually posted to; verification looks
  // the code up by account, so the person can confirm with either address.
  await prisma.otp.deleteMany({ where: { kind: RESET_OTP_KIND, address: recoveryEmail.toLowerCase() } });
  await prisma.otp.create({
    data: { userId: user.id, kind: RESET_OTP_KIND, address: recoveryEmail.toLowerCase(), otpHash, expiresAt },
  });

  const send = await sendInline(
    recoveryEmail,
    'password_reset_otp_recovery',
    {
      OTP: code, otp: code, name: user.name || 'there',
      primaryEmail: (user.email || email).toLowerCase(), targetEmail: recoveryEmail, recoveryEmail,
    },
    'PASSWORD RESET RECOVERY',
  );
  if (!send.success) return { success: false, error: SEND_FAILED };

  return { success: true, code };
}

type ResetMethod = 'otp' | 'magic_link';

// Request password reset — generates OTP code OR magic link based on method
// Sends to PRIMARY email ONLY (not secondary/recovery)
export async function requestPasswordReset(
  email: string,
  method: ResetMethod = 'otp'
): Promise<{ success: boolean; error?: string; resetUrl?: string; code?: string; retryAfterMs?: number }> {
  const cooldown = await enforceResendCooldown(`password-reset:${email.toLowerCase()}`);
  if (!cooldown.allowed) {
    return { success: false, error: 'Please wait before requesting another code.', retryAfterMs: cooldown.remainingMs };
  }

  const user = await fetchLoginUserByEmail(email);
  if (!user) {
    // Don't reveal if user exists
    return { success: true };
  }

  if (method === 'magic_link') {
    const resetToken = await signPasswordResetToken(user.id);
    const resetUrl = `${getAccountsBaseUrl()}/reset-password?token=${resetToken}`;
    const send = await sendInline(email, 'password_reset_link', { resetUrl, name: user.name || 'there' }, 'PASSWORD RESET');
    if (!send.success) return { success: false, error: SEND_FAILED };

    return { success: true, resetUrl };
  } else {
    // OTP method (default)
    const code = (randomInt as Function)(100000, 1000000).toString();
    const otpHash = hashOtpCode(code);
    const expiresAt = addMinutes(new Date(), RESET_TTL_MINUTES);

    await prisma.otp.deleteMany({ where: { kind: RESET_OTP_KIND, address: email.toLowerCase() } });
    await prisma.otp.create({
      data: { userId: user.id, kind: RESET_OTP_KIND, address: email.toLowerCase(), otpHash, expiresAt },
    });

    const send = await sendInline(email, 'password_reset_otp', { OTP: code, otp: code, name: user.name || 'there' }, 'PASSWORD RESET OTP');
    if (!send.success) return { success: false, error: SEND_FAILED };

    return { success: true, code };
  }
}

// Verify code OR token — returns a new session-ready reset token
export async function verifyPasswordReset(
  email: string,
  params: { code?: string; token?: string }
): Promise<{ success: boolean; error?: string; resetToken?: string }> {
  const user = await fetchLoginUserByEmail(email);
  if (!user) return { success: false, error: 'Invalid or expired reset request' };

  let verified = false;
  /* Every failure used to answer the same sentence, so a mistyped code, an
     expired one, one replaced by a newer email, and an attempt-capped one were
     indistinguishable — and the reader, holding four code emails from a testing
     afternoon, could not tell which one to type. */
  let codeError: string | null = null;

  // Try code verification
  if (params.code) {
    const otp = await findLiveResetOtp(user.id);
    if (!otp) {
      codeError = 'That code has expired, or a newer code replaced it. Please request a new one.';
    } else {
      const ok = await verifyOtpCode(otp.otpHash, params.code);
      if (ok) {
        // The delete of that one row is the spend: two concurrent verifies of
        // one code answer once, not twice.
        const spent = await prisma.otp.deleteMany({ where: { id: otp.id } });
        if (spent.count === 1) {
          verified = true;
          // Expire the sibling mailbox codes (the other method's live code).
          await prisma.otp.deleteMany({ where: { userId: user.id, kind: RESET_OTP_KIND, address: { not: null } } });
        } else {
          codeError = 'That code has already been used. Please request a new one.';
        }
      } else {
        const used = await registerResetFailedAttempt(otp.id);
        const left = MAX_OTP_ATTEMPTS - used;
        codeError = left > 0
          ? `That code is not right. ${left} ${left === 1 ? 'attempt' : 'attempts'} left before it expires.`
          : 'Too many wrong attempts. Please request a new code.';
      }
    }
  }

  // Try token verification
  if (params.token) {
    const tokenUserId = await verifyPasswordResetToken(params.token);
    if (tokenUserId === user.id) {
      verified = true;
      // Expire every mailbox code — but only the mailbox-bound ones: reauth
      // and recovery codes live in this same kind without an address.
      await prisma.otp.deleteMany({ where: { userId: user.id, kind: RESET_OTP_KIND, address: { not: null } } });
    }
  }

  if (!verified) return { success: false, error: codeError || 'Invalid or expired reset code/link' };

  // Generate a short-lived token for the password set step
  const { signPasswordResetToken: sign } = await import('@/features/auth/jwt');
  const confirmToken = await sign(user.id);
  return { success: true, resetToken: confirmToken };
}

// Password strength check
function checkPasswordStrength(pw: string): { ok: boolean; error?: string } {
  if (pw.length < 8) return { ok: false, error: 'Password must be at least 8 characters.' };
  if (pw.length > 128) return { ok: false, error: 'Password must be at most 128 characters.' };
  if (!/[a-z]/.test(pw)) return { ok: false, error: 'Password must contain at least one lowercase letter.' };
  if (!/[A-Z]/.test(pw)) return { ok: false, error: 'Password must contain at least one uppercase letter.' };
  if (!/[0-9]/.test(pw)) return { ok: false, error: 'Password must contain at least one number.' };
  // Check for common weak passwords
  const weak = ['password', 'password1', 'qwerty', '12345678', 'abc12345', 'letmein', 'admin', 'welcome', 'monkey', 'dragon'];
  if (weak.includes(pw.toLowerCase())) return { ok: false, error: 'This password is too common. Please choose a stronger one.' };
  return { ok: true };
}

// Actually set the new password — doesn't need email, token encodes userId
export async function confirmPasswordReset(
  resetToken: string,
  newPassword: string
): Promise<{ success: boolean; error?: string }> {
  const strength = checkPasswordStrength(newPassword);
  if (!strength.ok) return { success: false, error: strength.error };

  // Check HIBP breach database
  try {
    const { checkPasswordBreach } = await import('@/features/auth/breach');
    const breach = await checkPasswordBreach(newPassword);
    if (breach.breached) {
      return { success: false, error: `This password has appeared in ${breach.count.toLocaleString()} data breaches. Please choose a different one.` };
    }
  } catch {
    // Non-blocking: if HIBP check fails, allow the reset
  }

  // The password change is the spend: a link that has already set one
  // password sets no second one.
  const userId = await consumePasswordResetToken(resetToken);
  if (!userId) return { success: false, error: 'Invalid or expired reset token' };

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) return { success: false, error: 'User not found' };

  // Don't allow the same password
  if (user.passwordHash) {
    const { verifyPassword } = await import('@/features/auth/password');
    const same = await verifyPassword(user.passwordHash, newPassword);
    if (same) return { success: false, error: 'New password must be different from your current password.' };
  }

  const { hashPassword } = await import('@/features/auth/password');
  const hash = await hashPassword(newPassword);
  // One transaction: a password that changed while its sessions kept working
  // (or the reverse) is the half-state this step used to be able to ship.
  await prisma.$transaction([
    prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: hash },
    }),
    prisma.userSecurity.upsert({
      where: { userId: user.id },
      create: { userId: user.id, mustChangePw: false },
      update: { mustChangePw: false },
    }),
    // Invalidate all sessions (they need to re-authenticate with new password)
    prisma.userSession.deleteMany({ where: { userId: user.id } }),
  ]);

  // Clean up any remaining mailbox-bound reset/login codes
  await prisma.otp.deleteMany({ where: { userId: user.id, kind: RESET_OTP_KIND, address: { not: null } } });

  // Notify user that their password was changed (skipEmail — Email Brain sends dedicated template)
  try {
    const { createNotification } = await import('@/features/notifications/notifications');
    createNotification({
      userId: user.id,
      type: 'security',
      title: 'Password changed',
      body: 'Your password has been successfully changed. All other sessions have been signed out.',
      link: '/settings/security',
      skipEmail: true,
    }).catch(() => {});
  } catch {
    // Non-blocking
  }

  // Notify the user their password changed (non-blocking; the reset itself
  // already succeeded, so a failed courtesy mail must not fail the request).
  const loginUser = await fetchLoginUserById(user.id).catch(() => null);
  if (loginUser?.email) {
    void sendInline(
      loginUser.email,
      'password_changed',
      { name: loginUser.name || 'there', changedAt: new Date().toISOString(), ipAddress: '' },
      'PASSWORD CHANGED',
    );
  }

  return { success: true };
}

// Quick login via OTP — verify code and create session directly (no password change)
export async function quickLoginWithOtp(
  email: string,
  code: string
): Promise<{ success: boolean; error?: string; sessionToken?: string; refreshToken?: string; userId?: string; requiresMfa?: boolean }> {
  const user = await fetchLoginUserByEmail(email);
  if (!user) return { success: false, error: 'Invalid or expired code' };
  const emailRow = await prisma.userEmail.findFirst({
    where: { userId: user.id, address: email.toLowerCase() },
    select: { verifiedAt: true },
  });
  if (!emailRow?.verifiedAt) return { success: false, error: 'Please verify your email before signing in' };

  // Find the latest OTP for this user (attempt-capped, mirror signup-otp).
  const otp = await findLiveResetOtp(user.id);
  if (!otp) {
    return { success: false, error: 'Invalid or expired code' };
  }

  const ok = await verifyOtpCode(otp.otpHash, code);
  if (!ok) {
    await registerResetFailedAttempt(otp.id);
    return { success: false, error: 'Invalid or expired code' };
  }
  // The delete of that one row is the spend: two concurrent logins carrying
  // one code open one session, not two.
  const spent = await prisma.otp.deleteMany({ where: { id: otp.id } });
  if (spent.count !== 1) return { success: false, error: 'Invalid or expired code' };

  /* The account's lifecycle state is spoken only to someone who just produced
     the code that its verified mailbox received. Answering here before the
     code was checked made this endpoint an oracle: post an email address,
     read out whether the person behind it is banned, and get the ban's
     reference code for free. */
  const block = await blockFactsFor(user.id, user.status);
  if (block) {
    const { error } = blockWireFields(block.kind);
    return { success: false, error, block, userId: user.id, email: user.email } as any;
  }

  // Delete the account's other mailbox-bound codes (spent or superseded)
  await prisma.otp.deleteMany({ where: { userId: user.id, kind: RESET_OTP_KIND, address: { not: null } } });

  // The reset code proves the mailbox. It does not prove the authenticator, and
  // every other mailbox-proven door (password login, login OTP, recovery-email
  // login) stops here for a 2FA account instead of signing it straight in.
  if (user.is2FAEnabled) {
    return { success: true, requiresMfa: true, userId: user.id };
  }

  // Create a session (short-term session, same as login OTP / magic link)
  const { createSession } = await import('@/features/auth/session');
  const session = await createSession(user.id, undefined, undefined, undefined, true);

  return { success: true, sessionToken: session.token, refreshToken: session.refreshToken, userId: user.id };
}
