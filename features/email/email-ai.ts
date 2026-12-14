/**
 * Email copy generation — NVIDIA NIM first, OpenRouter as the backup.
 *
 * NVIDIA_API_KEY runs the free NVIDIA models first (build.nvidia.com).
 * OPENROUTER_API_KEY is the safety net, so a rejected or limited key never
 * stops a mail. A key that answers 403 is skipped for 30 minutes.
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

/** Small models drift from the schema in a few predictable ways: a block
    arrives as a bare string, the body is called `content` or `body` instead of
    `text`, or `type` is missing. None of that is a reason to throw away a
    usable letter — normalise it, then validate strictly. */
function normaliseBlock(raw: unknown): unknown {
  if (typeof raw === 'string') return { type: 'paragraph', text: raw };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const block = { ...(raw as Record<string, unknown>) };
  if (typeof block.text !== 'string') {
    const alt = block.content ?? block.body ?? block.message;
    if (typeof alt === 'string') block.text = alt;
  }
  if (typeof block.type !== 'string') {
    block.type = typeof block.label === 'string' ? 'button' : 'paragraph';
  }
  if (typeof block.text === 'string') block.text = block.text.trim();
  return block;
}

const RawBlockSchema = z.object({
  type: z.enum(['paragraph', 'bullet', 'quote', 'signature', 'button']),
  text: z.string().min(1).max(2000),
  /** Only for `button`: the visible label. */
  label: z.string().min(1).max(80).optional(),
});

export const EmailBlockSchema = z.preprocess(normaliseBlock, RawBlockSchema);
export type EmailBlock = z.infer<typeof EmailBlockSchema>;

/** Design choices the model may make. A fixed palette, not free colours:
    every band holds white type, so only these are safe. */
export const EmailDesignSchema = z.object({
  tone: z.enum(['otp', 'security', 'warning', 'success', 'info', 'brand', 'welcome', 'support']).optional(),
  hero: z.enum(['band', 'plain']).optional(),
  density: z.enum(['compact', 'normal']).optional(),
});
export type EmailDesign = z.infer<typeof EmailDesignSchema>;

const RawEmailCopySchema = z.object({
  subject: z.string().min(1).max(160),
  blocks: z.array(EmailBlockSchema).min(1).max(25),
  design: EmailDesignSchema.optional(),
});

export const EmailCopySchema = z.preprocess((raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const copy = { ...(raw as Record<string, unknown>) };
  // `title` is a common stand-in for `subject`; prefer a real subject when both.
  if (typeof copy.subject !== 'string' || !copy.subject.trim()) {
    const alt = copy.title ?? copy.headline;
    if (typeof alt === 'string') copy.subject = alt;
  }
  if (typeof copy.subject === 'string') {
    // A subject is one line: a model that writes two would break the inbox row.
    copy.subject = copy.subject.replace(/\s+/g, ' ').trim().slice(0, 160);
  }
  if (Array.isArray(copy.blocks)) copy.blocks = copy.blocks.map(normaliseBlock);
  return copy;
}, RawEmailCopySchema);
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

/** Model health: two misses in a row parks a model for 10 minutes so the
    next letter does not wait on it again. */
const modelFails = new Map<string, { n: number; until: number }>();
const MODEL_COOLDOWN_MS = 10 * 60_000;

/** Provider health: a key that is rejected (403) is parked for 30 minutes,
    so every mail does not pay the same failed call four times. */
const providerFails = new Map<string, number>();

function providerParked(provider: string): boolean {
  const until = providerFails.get(provider);
  return Boolean(until && until > Date.now());
}

function noteProviderError(provider: string, err: unknown): void {
  const msg = String((err as any)?.message ?? err ?? '');
  if (/\b403\b|Authorization failed|401|invalid api key|unauthorized/i.test(msg)) {
    providerFails.set(provider, Date.now() + 30 * 60_000);
  }
}

function modelParked(model: string): boolean {
  const f = modelFails.get(model);
  return Boolean(f && f.until > Date.now());
}

function noteModelResult(model: string, ok: boolean, err?: unknown): void {
  if (ok) { modelFails.delete(model); return; }
  const msg = String((err as any)?.message ?? err ?? '');
  // Daily free quota gone: no point calling this model again today.
  if (/free-models-per-day|free tier|daily/i.test(msg)) {
    modelFails.set(model, { n: 2, until: Date.now() + 6 * 3600_000 });
    return;
  }
  /* A model that answers with thinking only will answer that way again: it
     has no content channel for this prompt. Park it at once instead of paying
     the same 20–30 second wait on the next letter. */
  if (/thinking only|no content/i.test(msg)) {
    modelFails.set(model, { n: 2, until: Date.now() + MODEL_COOLDOWN_MS });
    return;
  }
  const prev = modelFails.get(model) ?? { n: 0, until: 0 };
  const n = prev.n + 1;
  modelFails.set(model, { n, until: n >= 2 ? Date.now() + MODEL_COOLDOWN_MS : 0 });
}

function openRouterKey(): string {
  return (process.env.OPENROUTER_API_KEY || process.env.OPENROUTER_KEY || '').trim();
}

/** NVIDIA NIM (build.nvidia.com) key. Free tier, one key for every model. */
function nvidiaKey(): string {
  return (process.env.NVIDIA_API_KEY || process.env.NVAPI_KEY || '').trim();
}

/** Model ids. Defaults are OpenRouter ids. Strip a stray `:free`/`google/` prefix mix-up and whitespace. */
function cleanModel(raw: string | undefined, fallback: string): string {
  const v = (raw || '').trim().replace(/^["']|["']$/g, '');
  return v || fallback;
}


export function isEmailAiConfigured(): boolean {
  return Boolean(nvidiaKey() || openRouterKey());
}

/** Which provider a call will try first. NVIDIA wins when its key is set. */
export function emailAiProvider(): 'nvidia' | 'openrouter' | null {
  if (nvidiaKey()) return 'nvidia';
  return openRouterKey() ? 'openrouter' : null;
}

export type AiTarget = { provider: 'nvidia' | 'openrouter'; model: string };

const NVIDIA_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

function nvidiaModelFor(effort: EmailAiEffort, task: EmailAiTask): string {
  const cheap = task === 'subject' || task === 'tone' || task === 'translate' || effort === 'cheap';
  return cheap
    ? cleanModel(process.env.NVIDIA_EMAIL_MODEL_CHEAP, 'nvidia/nemotron-3.5-lightning-30b-a3b')
    : cleanModel(process.env.NVIDIA_EMAIL_MODEL_STRONG, 'nvidia/nemotron-3.5-super-vl-120b-a12b');
}

function openRouterModelFor(effort: EmailAiEffort, task: EmailAiTask): string {
  const cheap = task === 'subject' || task === 'tone' || task === 'translate' || effort === 'cheap';
  return cheap
    ? cleanModel(process.env.OPENROUTER_EMAIL_MODEL_CHEAP || process.env.GEMINI_MODEL_CHEAP, 'google/gemini-2.5-flash-lite')
    : cleanModel(process.env.OPENROUTER_EMAIL_MODEL_STRONG || process.env.GEMINI_MODEL_STRONG, 'google/gemini-2.5-flash-lite');
}

/** Ordered targets for one call: NVIDIA free models first, then OpenRouter
    as a safety net so a letter still goes out if NVIDIA answers 403/429. */
function modelChain(effort: EmailAiEffort, task: EmailAiTask): AiTarget[] {
  const nvidia: AiTarget[] = [];
  const openrouter: AiTarget[] = [];
  if (nvidiaKey()) {
    for (const model of [
      nvidiaModelFor(effort, task),
      'nvidia/nemotron-3.5-super-vl-120b-a12b',
      'z-ai/glm-5.3-flash',
      'minimaxai/minimax-m3.1-flash',
    ]) nvidia.push({ provider: 'nvidia', model });
  }
  if (openRouterKey()) {
    for (const model of [
      openRouterModelFor(effort, task),
      'openrouter/free',
      'nvidia/nemotron-3.5-super-vl:free',
    ]) openrouter.push({ provider: 'openrouter', model });
  }
  /* Interleaved on purpose: one NVIDIA try, then one OpenRouter try, then
     back. NVIDIA's free models think for a while, and three of them in a row
     would make one letter wait a minute. This bounds the wait. */
  const chain: AiTarget[] = [];
  for (let i = 0; i < Math.max(nvidia.length, openrouter.length); i += 1) {
    if (nvidia[i]) chain.push(nvidia[i]);
    if (openrouter[i]) chain.push(openrouter[i]);
  }
  const seen = new Set<string>();
  return chain.filter((t) => {
    if (providerParked(t.provider)) return false;
    const k = `${t.provider}:${t.model}`;
    if (!t.model || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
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
  'Aim for about 130 words (110 to 160). No essay, no filler.',
  'Shape: one opening line with the exact count and time window; a 2 to 3 sentence paragraph on what it means;',
  'a bullet list of 2 to 3 steps to take now; one closing line of help; then a signature block.',
  'Use the real numbers you were given. Invent nothing, and never say the account was hacked when the facts do not prove it.',
  'Return one JSON object only: no markdown fence, no commentary before or after, no trailing commas, and double-quote every string.',
  'Never use the phrases "action needed", "action required", "urgent" or "act now" in the subject unless a security step is required today.',
  'One idea per paragraph. A "button" block needs a short label; its text is the sentence that introduces it.',
  'Also pick the design: add "design":{"tone":"security"|"warning"|"success"|"info"|"brand"|"welcome"|"support"|"otp","hero":"band"|"plain","density":"compact"|"normal"}.',
  'tone is the colour family: red only for real account risk, orange for a warning, green for a finished answer, blue for codes and product news, graphite for neutral notices.',
  'hero "band" is the strong coloured header; "plain" is a quiet header with a thin accent line. Use "plain" for tips and friendly notes.',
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

/**
 * The small repairs that turn a near-miss into valid JSON.
 *
 * Free models regularly return a trailing comma, smart quotes, or a raw
 * newline inside a string. Parsing those as a hard failure threw away a
 * perfectly good letter and was the most common AI error in the logs
 * ("Expected ',' or ']' after array element"). None of the repairs below can
 * invent content: they only remove or replace characters JSON forbids.
 */
function repairJson(text: string): string {
  let out = stripFences(text);
  out = out
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    // A newline or tab inside a string is illegal; inside markup it is noise.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
    // Bare newlines and tabs are legal between tokens but illegal inside a
    // string, which is where free models put them; a space is safe in both.
    .replace(/[\r\n\t]+/g, ' ')
    // Trailing commas before a closing brace or bracket.
    .replace(/,\s*([}\]])/g, '$1')
    // `}{` between array items is a missing comma, never valid JSON.
    .replace(/}\s*\{/g, '},{');
  return out;
}

/** Parse a model reply into JSON, with one deterministic repair pass. */
export function parseAiJson(text: string): unknown {
  try {
    return JSON.parse(stripFences(text));
  } catch {
    return JSON.parse(repairJson(text));
  }
}

async function chatOnce(
  target: AiTarget,
  messages: Array<{ role: string; content: string }>,
  opts: { temperature: number; maxTokens: number; timeoutMs: number; noRetry?: boolean },
): Promise<string> {
  const isNvidia = target.provider === 'nvidia';
  const key = isNvidia ? nvidiaKey() : openRouterKey();
  const label = isNvidia ? 'NVIDIA' : 'OpenRouter';
  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (!isNvidia) {
    headers['HTTP-Referer'] = 'https://tirbeo.com';
    headers['X-Title'] = 'Tirbeo Email';
  }
  /* AbortSignal.timeout is not in every runtime this server deploys to; a
     missing abort would let one stuck model hold the whole chain. */
  const timeoutSignal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(opts.timeoutMs)
      : undefined;
  const res = await fetch(isNvidia ? NVIDIA_URL : OPENROUTER_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: target.model,
      messages,
      temperature: opts.temperature,
      max_tokens: opts.maxTokens,
    }),
    signal: timeoutSignal,
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 400);
    if (res.status === 429 || isRateLimitDetail(detail)) {
      const waitSec = Number(res.headers.get('retry-after') || 0);
      if (waitSec > 0 && waitSec <= 60 && !opts.noRetry) {
        await new Promise((r) => setTimeout(r, waitSec * 1000));
        return chatOnce(target, messages, { ...opts, noRetry: true });
      }
      throw new EmailAiRateLimitError(`${label}:${target.model}`, 1, detail);
    }
    throw new Error(`${label} ${res.status}: ${detail}`);
  }
  const rawBody = await res.text();
  let payload: any;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    throw new Error(`${label} returned a non-JSON envelope: ${rawBody.slice(0, 200)}`);
  }
  if (payload?.error) {
    throw new Error(`${label} error: ${String(payload.error?.message || payload.error).slice(0, 300)}`);
  }
  const choice = payload?.choices?.[0] ?? {};
  const message = choice?.message ?? {};
  const content = message.content ?? choice?.text;
  if (content) return String(content);
  /* A thinking-only reply is not an answer: `reasoning_content` holds the
     model's notes (including a copy of the schema), never the clean JSON.
     Reading it produced garbage parses and cost a minute of retries, so the
     model is treated as unusable and the next one in the chain is tried. */
  throw new Error(`${label} returned thinking only (no content)`);
}

/**
 * Generate or rewrite email copy. Returns validated `{ subject, blocks }`.
 * Throws when no provider is configured or every attempt fails — callers
 * decide whether to fall back to a built-in template.
 */
export async function generateEmailCopy(input: EmailAiInput): Promise<EmailCopy> {
  if (!emailAiProvider()) throw new Error('Email AI not configured: set NVIDIA_API_KEY or OPENROUTER_API_KEY');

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
  /* Hard budget across the whole chain: one hanging model must not burn
     45s × every target before the caller falls back. Worst case is now
     ~budget + one in-flight call, typically far less. */
  const deadline = Date.now() + 60_000;

  for (const target of attempts) {
    const modelKey = `${target.provider}:${target.model}`;
    if (modelParked(modelKey)) continue;
    const remaining = deadline - Date.now();
    if (remaining < 8_000) break;
    try {
      const text = await chatOnce(
        target,
        [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userPrompt(input) },
        ],
        { temperature: input.task === 'generate' ? 0.6 : 0.3, maxTokens: 4096, timeoutMs: Math.min(45_000, remaining) },
      );
      let parsed;
      try {
        parsed = EmailCopySchema.safeParse(parseAiJson(text));
      } catch (parseErr) {
        lastError = new Error(`AI reply was not JSON: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`);
        noteModelResult(modelKey, false, lastError);
        console.warn('[EMAIL AI] reply was not JSON (%s): %s | raw: %s', modelKey, String(parseErr).slice(0, 200), text.slice(0, 300));
        continue;
      }
      if (!parsed.success) {
        lastError = new Error(`AI reply did not match the email schema: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
        noteModelResult(modelKey, false, lastError);
        console.warn('[EMAIL AI] reply failed schema (%s): %s | raw: %s', modelKey, parsed.error.issues[0]?.message ?? 'invalid', text.slice(0, 200));
        continue;
      }
      /* A full letter is a full letter: a two-line alert with a subject
         glued on is the dry mail nobody reads. Subject/tone/translate
         tasks legitimately produce short text; generate does not. */
      if (input.task === 'generate') {
        const words = [parsed.data.subject, ...parsed.data.blocks.map((b) => b.text)]
          .join(' ').split(/\s+/).filter(Boolean).length;
        if (words < 70) {
          lastError = new Error(`AI reply too thin for a full letter (${words} words, need 70+): ${modelKey}`);
          noteModelResult(modelKey, false, lastError);
          console.warn('[EMAIL AI] reply too thin (%s): %s words', modelKey, words);
          continue;
        }
      }
      if (cache.size >= CACHE_MAX) {
        const oldest = cache.keys().next().value;
        if (oldest) cache.delete(oldest);
      }
      noteModelResult(modelKey, true);
      cache.set(key, { value: parsed.data, at: Date.now() });
      await redisSetJson(`ai:copy:${key}`, parsed.data);
      return parsed.data;
    } catch (err) {
      lastError = err;
      noteProviderError(target.provider, err);
      noteModelResult(modelKey, false, err);
      if (isRateLimitedError(err)) rateLimit = err as EmailAiRateLimitError;
      const msg = String((err as any)?.message || err);
      console.warn('[EMAIL AI] call failed (%s): %s', modelKey, msg.slice(0, 400));
      // Try the next target in the chain: a bad key fails the same way on
      // every model, but the chain surfaces each error in logs, and a
      // rate-limited pool falls through to a live one.
    }
  }

  // Every target in the chain hit a rate limit: say so in a typed way so
  // the caller can queue the same mail again after 5 min, then 10 min.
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
  if (!emailAiProvider() || !candidates.length) return null;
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
  const attempts = modelChain('strong', 'generate');
  let rateLimit: EmailAiRateLimitError | null = null;
  /* Same hard budget as copy generation: analysis must never queue
     behind minutes of hanging models. */
  const deadline = Date.now() + 75_000;
  for (const target of attempts) {
    const modelKey = `${target.provider}:${target.model}`;
    if (modelParked(modelKey)) continue;
    const remaining = deadline - Date.now();
    if (remaining < 8_000) break;
    try {
      const text = await chatOnce(
        target,
        [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        { temperature: 0.2, maxTokens: 4096, timeoutMs: Math.min(60_000, remaining) },
      );
      const parsed = BehavioralAnalysisSchema.safeParse(parseAiJson(text));
      if (parsed.success) {
        noteModelResult(modelKey, true);
        await redisSetJson(cacheKey, parsed.data);
        return parsed.data;
      }
      noteModelResult(modelKey, false, new Error('analysis schema mismatch'));
      console.warn('[BEHAVIORAL AI] analysis reply failed validation (%s):', modelKey, JSON.stringify(parsed.error.issues).slice(0, 400), '| raw:', text.slice(0, 300));
    } catch (e) {
      noteProviderError(target.provider, e);
      noteModelResult(modelKey, false, e);
      if (isRateLimitedError(e)) rateLimit = e as EmailAiRateLimitError;
      console.warn('[BEHAVIORAL AI] analysis call failed (%s):', modelKey, e instanceof Error ? e.message : e);
    }
  }
  // Every target is rate-limited: surface it so the queue retries this job
  // after 5 min, then 10 min, instead of silently dropping it.
  if (rateLimit) throw rateLimit;
  return null;
}


