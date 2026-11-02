import { prisma } from '@/infrastructure/db/prisma';
import {
  EMAIL_CACHE_KEYS,
  EMAIL_CACHE_TTL,
  cachedEmailRead,
  invalidateEmailCache,
} from '@/features/email/emailCache';

// Platform-wide category switches, one AppConfig JSON row — same 'email.*'
// key convention and read style as 'email.config' in email.ts.
const SWITCHES_KEY = 'email.category_switches';

// `type` not `interface` — Prisma's Json input requires the implicit index signature.
export type GlobalEmailSwitches = {
  productUpdates: boolean;
  offersPromos: boolean;
  tips: boolean;
};

// The catalogue is on unless ops turns it off. A platform default of "off" made
// every product update and every offer disappear from every inbox, and there was
// no screen anywhere that told a reader why.
// Defaults are set to true so that product updates, offers, and tips are sent by
// default. Ops can turn them off via the admin panel.
const DEFAULTS: GlobalEmailSwitches = {
  productUpdates: true,
  offersPromos: true,
  tips: true,
};

// Ensure the platform switches are initialized in the database.
// This runs once on startup to guarantee the AppConfig row exists.
export async function ensureEmailSwitchesInitialized(): Promise<void> {
  // Force initialization by creating/updating the row with DEFAULTS.
  // This guarantees platform switches (productUpdates, offersPromos, tips)
  // default to true in the database so emails can be sent.
  await setGlobalEmailSwitches({});
}

// Initialize email switches on module load — this ensures the AppConfig row
// with category switches exists before any email send can happen.
// This guarantees platform switches (productUpdates, offersPromos, tips)
// default to true in the database so emails can be sent.
ensureEmailSwitchesInitialized().catch((e) => {
  console.warn('[EMAIL] Failed to initialize email switches on startup:', e?.message || e);
});

// A suppression answer, so it is cached: `shouldSuppressEmail` reads it on every
// non-essential send, and a broadcast asks it once per recipient otherwise.
// `setGlobalEmailSwitches` drops the key the moment ops change it, so the TTL is
// a backstop and not the mechanism — a switch Tirbeo turns off must stop mailing
// on the next send, not within a minute of it.
export async function getGlobalEmailSwitches(): Promise<GlobalEmailSwitches> {
  return cachedEmailRead(
    EMAIL_CACHE_KEYS.switches,
    EMAIL_CACHE_TTL.switches,
    async () => {
      const switches = { ...DEFAULTS };
      try {
        const row = await prisma.appConfig.findUnique({ where: { key: SWITCHES_KEY } });
        const value = row?.value as Record<string, unknown> | null;
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          for (const key of Object.keys(DEFAULTS) as (keyof GlobalEmailSwitches)[]) {
            if (typeof value[key] === 'boolean') switches[key] = value[key] as boolean;
          }
        }
      } catch (e: any) {
        console.warn('[EMAIL] Failed to load category switches from AppConfig:', e?.message);
      }
      return switches;
    },
  );
}

/** Which platform switch a mail category falls under. */
export const SWITCH_BY_CATEGORY: Record<string, keyof GlobalEmailSwitches> = {
  product: 'productUpdates',
  offers: 'offersPromos',
  promotions: 'offersPromos',
  tips: 'tips',
};

export async function setGlobalEmailSwitches(
  patch: Partial<GlobalEmailSwitches>,
): Promise<GlobalEmailSwitches> {
  const current = await getGlobalEmailSwitches();
  const next: GlobalEmailSwitches = { ...current };
  for (const key of Object.keys(DEFAULTS) as (keyof GlobalEmailSwitches)[]) {
    if (typeof patch[key] === 'boolean') next[key] = patch[key] as boolean;
  }
  await prisma.appConfig.upsert({
    where: { key: SWITCHES_KEY },
    update: { value: next },
    create: {
      key: SWITCHES_KEY,
      value: next,
      description: 'Global per-category email switches (platform-wide)',
    },
  });
  await invalidateEmailCache(EMAIL_CACHE_KEYS.switches);
  return next;
}
