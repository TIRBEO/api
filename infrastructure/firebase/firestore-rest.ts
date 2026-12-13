/**
 * Minimal Firestore REST client (no firebase-admin, works on Workers).
 *
 * Only the few operations this project needs: set, get, delete and a simple
 * ordered query. Values are converted between plain JS and Firestore's typed
 * value envelope (`{ stringValue }`, `{ mapValue }`, ...).
 */
import { firebaseProjectId, getFirebaseAccessToken, isFirebaseConfigured } from '@/infrastructure/firebase/service-account';

type FsValue = Record<string, unknown>;

export function isFirestoreConfigured(): boolean {
  return isFirebaseConfigured() && !!firebaseProjectId();
}

function baseUrl(): string | null {
  const projectId = firebaseProjectId();
  if (!projectId) return null;
  const database = process.env.FIREBASE_FIRESTORE_DATABASE || '(default)';
  return `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${encodeURIComponent(database)}/documents`;
}

function encodeValue(value: unknown): FsValue {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encodeValue) } };
  if (typeof value === 'object') {
    const fields: Record<string, FsValue> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k.includes('.') || k.startsWith('__')) continue; // reserved / invalid field names
      fields[k] = encodeValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(value) };
}

function decodeValue(value: any): unknown {
  if (!value || typeof value !== 'object') return null;
  if ('nullValue' in value) return null;
  if ('stringValue' in value) return value.stringValue;
  if ('booleanValue' in value) return value.booleanValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('timestampValue' in value) return value.timestampValue;
  if ('arrayValue' in value) return (value.arrayValue?.values ?? []).map(decodeValue);
  if ('mapValue' in value) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value.mapValue?.fields ?? {})) out[k] = decodeValue(v);
    return out;
  }
  return null;
}

function encodeFields(data: Record<string, unknown>): Record<string, FsValue> {
  const fields: Record<string, FsValue> = {};
  for (const [k, v] of Object.entries(data)) {
    if (k.includes('.') || k.startsWith('__')) continue;
    fields[k] = encodeValue(v);
  }
  return fields;
}

function docPath(collection: string, id: string): string {
  return `${collection}/${encodeURIComponent(id)}`;
}

async function authorized(
  init: RequestInit & { url: string },
): Promise<Response | null> {
  if (!isFirestoreConfigured()) return null;
  const token = await getFirebaseAccessToken();
  if (!token) return null;
  try {
    return await fetch(init.url, {
      ...init,
      headers: {
        ...(init.headers || {}),
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    });
  } catch (err: any) {
    console.warn('[FIRESTORE] request threw:', err?.message || err);
    return null;
  }
}

/** Create or replace one document. Returns false when unconfigured or failed. */
export async function fsSet(collection: string, id: string, data: Record<string, unknown>): Promise<boolean> {
  const base = baseUrl();
  if (!base) return false;
  const res = await authorized({
    url: `${base}/${docPath(collection, id)}`,
    method: 'PATCH',
    body: JSON.stringify({ fields: encodeFields(data) }),
  });
  if (!res) return false;
  if (!res.ok) {
    console.warn('[FIRESTORE] set failed:', res.status, (await res.text()).slice(0, 300));
    return false;
  }
  return true;
}

export async function fsGet(collection: string, id: string): Promise<Record<string, unknown> | null> {
  const base = baseUrl();
  if (!base) return null;
  const res = await authorized({ url: `${base}/${docPath(collection, id)}`, method: 'GET' });
  if (!res) return null;
  if (res.status === 404) return null;
  if (!res.ok) return null;
  const doc: any = await res.json();
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc?.fields ?? {})) out[k] = decodeValue(v);
  return out;
}

export async function fsDelete(collection: string, id: string): Promise<boolean> {
  const base = baseUrl();
  if (!base) return false;
  const res = await authorized({ url: `${base}/${docPath(collection, id)}`, method: 'DELETE' });
  return !!res?.ok;
}

/**
 * Read up to `limit` documents ordered by `orderBy` descending.
 * Only equality filters are supported — that covers the backfill and debug
 * needs without pulling in a query builder.
 */
export async function fsQuery(
  collection: string,
  opts: { limit?: number; orderBy?: string; equals?: { field: string; value: string | number | boolean } } = {},
): Promise<{ id: string; data: Record<string, unknown> }[]> {
  const base = baseUrl();
  const parent = base ? base.replace(/\/documents$/, '') : null;
  if (!base || !parent) return [];
  const structuredQuery: any = { from: [{ collectionId: collection }], limit: opts.limit ?? 50 };
  if (opts.orderBy) {
    structuredQuery.orderBy = [{ field: { fieldPath: opts.orderBy }, direction: 'DESCENDING' }];
  }
  if (opts.equals) {
    const v = opts.equals.value;
    structuredQuery.where = {
      fieldFilter: {
        field: { fieldPath: opts.equals.field },
        op: 'EQUAL',
        value: typeof v === 'string' ? { stringValue: v } : typeof v === 'number' ? { integerValue: String(v) } : { booleanValue: v },
      },
    };
  }
  const res = await authorized({
    url: `${parent}/documents:runQuery`,
    method: 'POST',
    body: JSON.stringify({ structuredQuery }),
  });
  if (!res?.ok) return [];
  const rows: any[] = await res.json().catch(() => []);
  const out: { id: string; data: Record<string, unknown> }[] = [];
  for (const row of rows) {
    const doc = row?.document;
    if (!doc?.name) continue;
    const data: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(doc.fields ?? {})) data[k] = decodeValue(v);
    out.push({ id: String(doc.name).split('/').pop() as string, data });
  }
  return out;
}
