import crypto from 'node:crypto';

export const form = (obj) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) p.set(k, String(v));
  return p;
};

export const truthy = (v) => v === true || ['true', '1', 'yes', 'on'].includes(String(v).toLowerCase());
export const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function pkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function errorText(data) {
  if (!data || typeof data !== 'object') return null;
  const e = data.error;
  if (e && typeof e === 'object') return e.message ?? e.error_user_msg ?? e.code ?? null;
  return data.error_description ?? data.error_message ?? (typeof e === 'string' ? e : null) ?? data.message ?? null;
}

/** fetch + JSON decode; throws "<label>: <provider message>" on non-2xx. */
export async function requestJson(fetchImpl, url, init, label) {
  const res = await fetchImpl(url, init);
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) throw new Error(`${label}: ${errorText(data) ?? `HTTP ${res.status}`}`);
  return { data, res };
}

/** Poll `check` until it returns a non-undefined value, or give up after timeoutMs. */
export async function poll(check, { intervalMs, timeoutMs, sleep = defaultSleep }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const out = await check();
    if (out !== undefined) return out;
    if (Date.now() + intervalMs > deadline) return undefined;
    await sleep(intervalMs);
  }
}

/** Number or null, for metrics that a platform may omit. */
export const num = (v) => (v === undefined || v === null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
