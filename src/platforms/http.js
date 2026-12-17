import crypto from 'node:crypto';

export const form = (obj) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) p.set(k, String(v));
  return p;
};

// Every outbound request has a deadline, so one stalled connection cannot hang the worker.
export const API_TIMEOUT_MS = 60_000;
export const UPLOAD_TIMEOUT_MS = 2 * 3_600_000;
export const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
export const timeout = (ms = API_TIMEOUT_MS) => AbortSignal.timeout(ms);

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

/**
 * fetch + JSON decode; throws "<label>: <provider message>" on non-2xx.
 * init.timeoutMs (default API_TIMEOUT_MS) bounds the whole request.
 */
export async function requestJson(fetchImpl, url, init = {}, label) {
  const { timeoutMs = API_TIMEOUT_MS, ...rest } = init;
  let res;
  try {
    res = await fetchImpl(url, { ...rest, signal: rest.signal ?? timeout(timeoutMs) });
  } catch (err) {
    if (err?.name === 'TimeoutError') throw new Error(`${label}: no response within ${Math.round(timeoutMs / 1000)}s`);
    throw new Error(`${label}: ${err?.cause?.code ?? err?.message ?? err}`);
  }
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
