/**
 * The two families of mail, named once.
 *
 *   fixed     — the same words every time, because the words are the point:
 *               a sign-in code, a password reset, a security alert, a receipt.
 *               No AI ever touches these. A model that rewords "your code is
 *               842913" is a model that can break a sign-in.
 *
 *   variable  — a message whose wording depends on the day: a product note, a
 *               digest, a one-off announcement. This is where AI copy belongs,
 *               and it always ships inside the same branded shell as the rest.
 *
 * Anything not listed as fixed is variable. That default is deliberate: a new
 * template nobody classified is safe to send with AI copy, while a new code
 * template would already have been added to ESSENTIAL_TEMPLATES to skip the
 * unsubscribe link.
 */

import { BREVO_TEMPLATES, ESSENTIAL_TEMPLATES } from '@/features/email/email-classification';

export type MailKind = 'fixed' | 'variable';

/** Templates whose copy must not change between sends. */
export const FIXED_TEMPLATES: ReadonlySet<string> = new Set<string>([
  ...ESSENTIAL_TEMPLATES,
  // Not in the essential set because they may be muted, but they still carry
  // codes or references a person copies: the words have to stay stable.
  'magic_link',
  'reauth_otp',
  'admin_test',
]);

export function mailKind(templateName?: string): MailKind {
  if (!templateName) return 'variable';
  // Generated mail is named `ai:<event>`; it is variable by definition.
  if (templateName.startsWith('ai:')) return 'variable';
  return FIXED_TEMPLATES.has(templateName) ? 'fixed' : 'variable';
}

export function isFixedMail(templateName?: string): boolean {
  return mailKind(templateName) === 'fixed';
}

/** True when a template belongs to the marketing/digest family — the ones an
    account may switch off, and the ones that go out through Brevo. */
export function isMarketingMail(templateName?: string): boolean {
  return !!templateName && BREVO_TEMPLATES.has(templateName);
}
