import { TIRBEO_MAIL_DOMAIN } from '@/features/identity/tirbeo-domain';

/* Signup is open to Tirbeo's own domains plus major email providers — enough
   for real users, while rejecting throwaway/unknown domains (anti-abuse). The
   account's login email is the user's real address; a username@tirbeo.com
   identity alias is always provisioned alongside it.

   This lives on its own so the signup handler and the signup-OTP sender ask
   the same question. Sending a code to an address the create step will refuse
   spends a send, starts a cooldown, and only tells the person at the very end
   that their provider was never allowed. */
export const ALLOWED_SIGNUP_EMAIL_DOMAINS = new Set([
  TIRBEO_MAIL_DOMAIN, 'tirbeo.com', 'tirbeo.app',
  'gmail.com', 'googlemail.com',
  'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'office.com',
  'yahoo.com', 'ymail.com', 'rocketmail.com', 'yahoo.co.in',
  'icloud.com', 'me.com', 'mac.com',
  'aol.com', 'proton.me', 'protonmail.com', 'pm.me',
  'zoho.com', 'gmx.com', 'mail.com', 'yandex.com', 'yandex.ru',
  'fastmail.com', 'hey.com',
]);

export function signupEmailDomain(email: string): string {
  return email.toLowerCase().trim().split('@')[1] || '';
}

export function isAllowedSignupEmailDomain(email: string): boolean {
  return ALLOWED_SIGNUP_EMAIL_DOMAINS.has(signupEmailDomain(email));
}

/** One message for the create step and the early checks, so the person sees
    the same sentence whether the refusal came from the field, the code send,
    or the final submit. */
export function signupEmailDomainError(): string {
  return `Please use your @${TIRBEO_MAIL_DOMAIN} address or a major email provider (Gmail, Outlook, Yahoo, iCloud, Proton, etc.).`;
}
