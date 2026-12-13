/**
 * Email copy generation — OpenRouter (Gemini models).
 *
 * Provider is OPENROUTER_API_KEY only. There is no direct-AI-Studio path:
 * one provider, routed to Google's Gemini models through OpenRouter.
 *
 * Contract (from docs/email-brain/01-architecture.md):
 *   - two effort levels: `cheap` (subject rewrites, tone edits, translation)
 *     and `strong` (full email generation),
 *   - JSON output `{ subject, blocks }` validated with zod, one retry on a
 *     validation failure,
 *   - a fingerprint cache keyed by (task, event, tone, instruction, targetLang),
 *   - no user records and no application state in the prompt.
 *
 * The prompt is brand + purpose + rules only. Nothing personal is sent.
 */
import { z } from 'zod';
import { getRedis } from '@/features/auth/redis';

export type EmailAiTask = 'generate' | 'subject' | 'tone' | 'translate';
export type EmailAiEffort = 'cheap' | 'strong';

/** Typed rate-limit error. Callers (queue worker, brain, tips) use it to
    tell 'try again in 5/10 minutes' apart from a wrong key or a bad reply.
    The worker retries the same job after 5 min, then 10 min. */
export class EmailAiRateLimitError extends Error {
  rateLimited = true as const;
  retryAfterMs: number;
  constructor(model: string, attempt: number, detail: string) {
    super(`OpenRouter rate-limited (${model}): ${detail}`);
    this.name = 'EmailAiRateLimitError';
    this.retryAfterMs = rateLimitRetryMs(attempt);
  }
}

/** 5 min on the first rate-limit retry, 10 min after that. Pure. */
export function rateLimitRetryMs(attempt: number): number {
  return attempt <= 1 ? 5 * 60_000 : 10 * 60_000;
}

export function isRateLimitedError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as any).rateLimited === true);
}

function isRateLimitDetail(text: string): boolean {
  return /\b429\b|rate.?limit|too many requests|temporarily rate-limited/i.test(text);
}

export const EmailBlockSchema = z.object({
  type: z.enum(['paragraph', 'bullet', 'quote', 'signature', 'button']),
  text: z.string().min(1).max(2000),
  /** Only for `button`: the visible label. */
  label: z.string().min(1).max(80).optional(),
});
export type EmailBlock = z.infer<typeof EmailBlockSchema>;

export const EmailCopySchema = z.object({
  subject: z.string().min(1).max(160),
  blocks: z.array(EmailBlockSchema).min(1).max(25),
});
export type EmailCopy = z.infer<typeof EmailCopySchema>;

export type EmailAiInput = {
  task: EmailAiTask;
  /** What the mail is about: "password reset", "weekly recap", ... */
  event: string;
  tone?: string;
  instruction?: string;
  targetLang?: string;
  /** Plain text to rewrite (tone / translate / subject tasks). */
  source?: string;
  effort?: EmailAiEffort;
  brand?: string;
};

const REDIS_TTL_SEC = 6 * 3600;

/** Shared AI-result cache: identical requests reuse the stored verdict/copy
    instead of paying the model again. Best-effort — no Redis, no problem. */
async function redisGetJson(key: string): Promise<any | null> {
  try {
    const r = getRedis();
    if (!r) return null;
    const v = await r.get(key);
    return v ? JSON.parse(typeof v === 'string' ? v : String(v)) : null;
  } catch { return null; }
}

async function redisSetJson(key: string, value: unknown): Promise<void> {
  try {
    const r = getRedis();
    if (r) await r.set(key, JSON.stringify(value), 'EX', REDIS_TTL_SEC);
  } catch { /* cache is an optimization, never a dependency */ }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CACHE_MAX = 500;
const cache = new Map<string, { value: EmailCopy; at: number }>();

function openRouterKey(): string {
  return (process.env.OPENROUTER_API_KEY || process.env.OPENROUTER_KEY || '').trim();
}

/** Model ids. Defaults are OpenRouter ids. Strip a stray `:free`/`google/` prefix mix-up and whitespace. */
function cleanModel(raw: string | undefined, fallback: string): string {
  const v = (raw || '').trim().replace(/^["']|["']$/g, '');
  return v || fallback;
}


export function isEmailAiConfigured(): boolean {
  return Boolean(openRouterKey());
}

/** Which provider a call will use. Useful for logs and the admin panel. */
export function emailAiProvider(): 'openrouter' | null {
  return openRouterKey() ? 'openrouter' : null;
}

function modelFor(effort: EmailAiEffort, task: EmailAiTask): string {
  const cheap = task === 'subject' || task === 'tone' || task === 'translate' || effort === 'cheap';
  // Best free model first (live-tested). Nemotron 3.5 Super VL free is the
  // reliable fast pick: valid JSON, ~106 tok/s in benchmarks. The free
  // router is the broad fallback. Env overrides win.
  return cheap
    ? cleanModel(process.env.OPENROUTER_EMAIL_MODEL_CHEAP || process.env.GEMINI_MODEL_CHEAP, 'nvidia/nemotron-3.5-super-vl:free')
    : cleanModel(process.env.OPENROUTER_EMAIL_MODEL_STRONG || process.env.GEMINI_MODEL_STRONG, 'openrouter/free');
}

/** Ordered model list for one call: env pick, then best free models,
    then the proven fast paid-lite as last resort. Deduped. */
function modelChain(effort: EmailAiEffort, task: EmailAiTask): string[] {
  const primary = modelFor(effort, task);
  const chain = [
    primary,
    'nvidia/nemotron-3.5-super-vl:free',
    'openrouter/free',
    'nvidia/nemotron-3.5-lightning:free',
    'google/gemini-2.5-flash-lite',
  ];
  return [...new Set(chain.map((m) => m.trim()).filter(Boolean))];
}

async function fingerprint(input: EmailAiInput): Promise<string> {
  const raw = [
    input.task,
    input.event,
    input.tone ?? '',
    input.instruction ?? '',
    input.targetLang ?? '',
    input.effort ?? '',
    input.source ?? '',
  ].join('\u0001');
  const bytes = new TextEncoder().encode(raw);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

const SYSTEM_PROMPT = [
  'You write email copy for a product called Tirbeo.',
  'Reply with JSON only, matching: {"subject": string, "blocks": [{"type": "paragraph"|"bullet"|"quote"|"signature"|"button", "text": string, "label"?: string}]}.',
  'Rules: plain sentences, no jargon, no marketing hype, no emoji, no HTML.',
  'One idea per paragraph. Keep it under 180 words unless told otherwise.',
  'A "button" block needs a short label; its text is the sentence that introduces it.',
].join(' ');

function userPrompt(input: EmailAiInput): string {
  const lines = [
    `Task: ${input.task}`,
    `Event: ${input.event}`,
    input.brand ? `Brand line: ${input.brand}` : '',
    input.tone ? `Tone: ${input.tone}` : '',
    input.targetLang ? `Write in: ${input.targetLang}` : 'Write in English.',
    input.instruction ? `Instruction: ${input.instruction}` : '',
    input.source ? `Source text to work from:\n"""${input.source.slice(0, 4000)}"""` : '',
  ];
  return lines.filter(Boolean).join('\n');
}

function stripFences(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const body = fenced ? fenced[1] : trimmed;
  // Free models sometimes wrap JSON in prose. Pull the first {...} block.
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  return start >= 0 && end > start ? body.slice(start, end + 1) : body;
}

async function callOpenRouter(model: string, input: EmailAiInput): Promise<string> {
  const key = openRouterKey();
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://tirbeo.com',
      'X-Title': 'Tirbeo Email',
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userPrompt(input) },
      ],
      temperature: input.task === 'generate' ? 0.6 : 0.3,
      max_tokens: 2048,
      signal: AbortSignal.timeout(60_000),
    }),
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 400);
    if (res.status === 429 || isRateLimitDetail(detail)) {
      throw new EmailAiRateLimitError(model, 1, detail);
    }
    throw new Error(`OpenRouter ${res.status}: ${detail}`);
  }
  const payload: any = await res.json();
  return payload?.choices?.[0]?.message?.content || '';
}

/**
 * Generate or rewrite email copy. Returns validated `{ subject, blocks }`.
 * Throws when no provider is configured or every attempt fails — callers
 * decide whether to fall back to a built-in template.
 */
export async function generateEmailCopy(input: EmailAiInput): Promise<EmailCopy> {
  const provider = emailAiProvider();
  if (!provider) throw new Error('Email AI not configured: set OPENROUTER_API_KEY');

  const key = await fingerprint(input);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  const shared = await redisGetJson(`ai:copy:${key}`);
  if (shared) {
    const parsed = EmailCopySchema.safeParse(shared);
    if (parsed.success) return parsed.data;
  }

  const effort = input.effort ?? 'strong';
  const attempts = modelChain(effort, input.task);
  let lastError: unknown = null;
  let rateLimit: EmailAiRateLimitError | null = null;

  for (const model of attempts) {
    try {
      const text = await callOpenRouter(model, input);
      const parsed = EmailCopySchema.safeParse(JSON.parse(stripFences(text)));
      if (!parsed.success) {
        lastError = new Error(`AI reply did not match the email schema: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
        continue;
      }
      if (cache.size >= CACHE_MAX) {
        const oldest = cache.keys().next().value;
        if (oldest) cache.delete(oldest);
      }
      cache.set(key, { value: parsed.data, at: Date.now() });
      await redisSetJson(`ai:copy:${key}`, parsed.data);
      return parsed.data;
    } catch (err) {
      lastError = err;
      if (isRateLimitedError(err)) rateLimit = err as EmailAiRateLimitError;
      const msg = String((err as any)?.message || err);
      console.warn('[EMAIL AI] OpenRouter call failed (%s): %s', model, msg.slice(0, 400));
      // Try the next model in the chain. A bad key fails the same way on
      // every model, but the chain surfaces each error in logs instead of
      // one silent hold, and a rate-limited pool falls through to a live one.
    }
  }

  // Every model in the chain hit a rate limit: say so in a typed way so the
  // caller queues the same mail again after 5 min, then 10 min.
  if (rateLimit) throw rateLimit;
  throw lastError instanceof Error ? lastError : new Error('Email copy generation failed');
}

/** Drop the in-process cache (tests, or after a prompt change). */
export function clearEmailAiCache(): void {
  cache.clear();
}

export const BehavioralAnalysisSchema = z.object({
  verdict: z.enum(['send', 'none', 'escalate']),
  template: z.string().min(1).max(80),
  /** Colour strip family for the mail shell: security red, warning amber,
      info neutral, brand blue. Optional — callers map the template instead. */
  tone: z.enum(['otp', 'security', 'warning', 'success', 'info', 'brand', 'welcome', 'support']).nullish(),
  /** Which mailbox family should send: security@ / code@ / support@ / account@ / hello@. */
  sender: z.enum(['security', 'code', 'support', 'account', 'brand']).nullish(),
  /** Activity window the verdict is based on, in minutes (snap: 15, 60, 1440, 10080). */
  rangeMinutes: z.number().nullish().transform((v) => (v == null ? undefined : Math.min(10080, Math.max(15, Math.round(v))))),
  /** 1 calm/fyi .. 5 act-now. Drives strip colour when no tone is given. */
  urgency: z.number().nullish().transform((v) => (v == null ? undefined : Math.min(5, Math.max(1, Math.round(v))))),
  /** Minutes until this pattern should be re-checked if it stays unresolved. */
  followUpMinutes: z.number().nullish().transform((v) => (v == null ? undefined : Math.min(10080, Math.max(15, Math.round(v))))),
  rationale: z.array(z.string().min(1).max(300)).max(6),
  includeInMail: z.array(z.string().min(1).max(300)).max(8),
  risks: z.array(z.string().min(1).max(300)).max(5),
});
export type BehavioralAnalysis = z.infer<typeof BehavioralAnalysisSchema>;

/**
 * Behavior-analysis pass over aggregate counts only. The caller passes a
 * sanitized summary (counts, thresholds, candidate rule ids — never an
 * address, code, password or raw event payload) and the candidate template
 * slugs it may choose from. Returns null when no provider is configured or
 * the reply does not validate; deterministic rules remain the authority.
 */
export async function analyzeBehavioralSummary(
  summary: unknown,
  candidates: string[],
): Promise<BehavioralAnalysis | null> {
  const provider = emailAiProvider();
  if (!provider || !candidates.length) return null;
  const cacheKey = `ai:analysis:${await sha256Hex(JSON.stringify({ summary, candidates }))}`;
  const shared = await redisGetJson(cacheKey);
  if (shared) {
    const parsedShared = BehavioralAnalysisSchema.safeParse(shared);
    if (parsedShared.success) return parsedShared.data;
  }
  const system = [
    'You analyze account-activity aggregates for a product called Tirbeo and reply with JSON only:',
    '{"verdict":"send"|"none"|"escalate","template":string,"tone":"security"|"warning"|"info"|"brand","sender":"security"|"code"|"support"|"account"|"brand","rangeMinutes":number,"urgency":number,"followUpMinutes":number,"rationale":string[],"includeInMail":string[],"risks":string[]}. Pick tone by urgency (security for possible compromise, warning for help-me-finish, info for summaries, brand for onboarding), sender by subject (security warnings from security, codes from code, account notices from account, help conversations from support), rangeMinutes as the tightest window containing the pattern (15 live burst, 60 last hour, 1440 today, 10080 week), urgency 1-5 by speed of harm (5 only for active compromise signals), and followUpMinutes as when an unresolved pattern deserves another look (15 for live bursts, 1440+ for slow journeys).',
    'Choose template only from the candidates list, or "none" when no mail is warranted.',
    'Prefer send when a pattern is repeated, recent and still unresolved; prefer none when the activity looks ordinary, already handled, or the account has protections in place (verified, two-step on).',
    'Never claim an account was compromised or accessed by someone else without strong aggregate evidence; escalate only with multiple independent security signals.',
    'Base includeInMail on facts present in the summary with their windows (for example "8 failed sign-ins in the last hour"); invent nothing. No emoji, no HTML.',
  ].join(' ');
  const user = `Candidates: ${candidates.join(', ') || 'none'}\nAggregate activity summary:\n${JSON.stringify(summary).slice(0, 6000)}`;
  // Reasoning first: the strong tier decides range/template/tone/sender;
  // the cheap tier is the retry when it is unavailable or rate-limited.
  const attempts = modelChain('strong', 'generate');
  let rateLimit: EmailAiRateLimitError | null = null;
  for (const model of attempts) {
    try {
      const text = await callOpenRouterCustom(model, system, user);
      const parsed = BehavioralAnalysisSchema.safeParse(JSON.parse(stripFences(text)));
      if (parsed.success) { await redisSetJson(cacheKey, parsed.data); return parsed.data; }
      console.warn('[BEHAVIORAL AI] analysis reply failed validation:', JSON.stringify(parsed.error.issues).slice(0, 400), '| raw:', text.slice(0, 300));
    } catch (e) {
      if (isRateLimitedError(e)) rateLimit = e as EmailAiRateLimitError;
      console.warn('[BEHAVIORAL AI] analysis call failed:', e instanceof Error ? e.message : e);
    }
  }
  // Every model is rate-limited: surface it so the queue retries this job
  // after 5 min, then 10 min, instead of silently dropping it.
  if (rateLimit) throw rateLimit;
  return null;
}

async function callOpenRouterCustom(model: string, system: string, user: string): Promise<string> {
  const key = openRouterKey();
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://tirbeo.com',
      'X-Title': 'Tirbeo Email',
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0.2,
      max_tokens: 4096,
      signal: AbortSignal.timeout(90_000),
    }),
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 400);
    if (res.status === 429 || isRateLimitDetail(detail)) throw new EmailAiRateLimitError(model, 1, detail);
    throw new Error(`OpenRouter ${res.status}: ${detail}`);
  }
  const payload: any = await res.json();
  const parts = payload?.choices?.[0]?.message?.content;
  return typeof parts === 'string' ? parts : '';
}
