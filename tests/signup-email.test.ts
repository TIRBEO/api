import { describe, it, expect } from 'vitest';
import { isAllowedSignupEmailDomain, signupEmailDomainError } from '@/features/auth/signup-email';

describe('signup email provider rule', () => {
  it('allows Tirbeo and the major providers it promises', () => {
    for (const email of ['ada@tirbeo.com', 'ada@tirbeo.app', 'ada@gmail.com', 'ada@proton.me', 'ada@icloud.com']) {
      expect(isAllowedSignupEmailDomain(email)).toBe(true);
    }
  });

  it('normalizes case and surrounding space', () => {
    expect(isAllowedSignupEmailDomain('  ADA@GMAIL.COM ')).toBe(true);
  });

  it('refuses a domain the create step would reject', () => {
    expect(isAllowedSignupEmailDomain('ada@example.com')).toBe(false);
    expect(signupEmailDomainError()).toMatch(/major email provider/i);
  });
});
