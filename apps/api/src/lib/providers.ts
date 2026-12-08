/**
 * Clients for the sandbox integrations (services/sandbox: vendor portal + document storage) and the two
 * internal Python services (finance, ai). The sandbox is NOT a real vendor network (docs/limitations.md).
 *
 * Reliability rules: every call has a hard timeout; state-changing calls carry an Idempotency-Key, which
 * is what makes retrying them safe. Calls without a key are never retried. Provider errors become safe
 * AppErrors; raw provider responses are never shown to users.
 */
import { env } from '../config/env.js';
import { AppError } from './errors.js';
import { fetchWithRetry, HttpError } from './http-client.js';
import { logger } from './logger.js';
import { providerCalls } from './metrics.js';
import { signServiceToken } from './service-token.js';

type Target = 'vendor' | 'storage' | 'finance' | 'ai';

export async function call<T>(
  target: Target,
  url: string,
  init: RequestInit & { idempotencyKey?: string },
  opts: { retries?: number; timeoutMs?: number; unavailable: string },
): Promise<T> {
  const headers = new Headers(init.headers);
  if (target === 'finance' || target === 'ai') headers.set('Authorization', `Bearer ${await signServiceToken('enterprisex-api')}`);
  else headers.set('X-Sandbox-Key', env.SANDBOX_API_KEY);
  if (init.idempotencyKey) headers.set('Idempotency-Key', init.idempotencyKey);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const safeToRetry = (init.method ?? 'GET') === 'GET' || Boolean(init.idempotencyKey);
  try {
    const res = await fetchWithRetry(
      url,
      { ...init, headers },
      { timeoutMs: opts.timeoutMs ?? env.PROVIDER_TIMEOUT_MS, retries: safeToRetry ? (opts.retries ?? 2) : 0, baseDelayMs: 150 },
    );
    providerCalls.inc({ target, outcome: 'ok' });
    if (res.status === 204) return undefined as T;
    const type = res.headers.get('content-type') ?? '';
    return (type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer())) as T;
  } catch (err) {
    providerCalls.inc({ target, outcome: err instanceof HttpError ? `http_${err.status}` : 'unreachable' });
    logger.warn({ target, err: (err as Error).message }, 'provider call failed');
    if (err instanceof HttpError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429)
      throw new AppError(422, 'PROVIDER_REJECTED', `${opts.unavailable} rejected the request.`, { provider: target, status: err.status });
    throw new AppError(503, 'PROVIDER_UNAVAILABLE', `${opts.unavailable} is unavailable right now. Nothing was changed; try again shortly.`, {
      provider: target,
    });
  }
}

const json = (body: unknown) => JSON.stringify(body);

export const vendorPortal = {
  /** Transmits an approved PO. The PO id is the idempotency key, so a retry never creates a second order. */
  sendPurchaseOrder: (po: { id: string; number: string; vendorCode: string; totalCents: number; lines: unknown[] }) =>
    call<{ id: string; status: string }>(
      'vendor',
      `${env.SANDBOX_URL}/vendor/v1/purchase-orders`,
      { method: 'POST', body: json({ ...po, callbackUrl: `${env.PUBLIC_API_URL}/api/v1/webhooks/vendor` }), idempotencyKey: `po-${po.id}` },
      { unavailable: 'The vendor portal' },
    ),
};

export const storage = {
  put: (key: string, body: Buffer, contentType: string) =>
    call<{ key: string; sha256: string }>(
      'storage',
      `${env.SANDBOX_URL}/storage/v1/objects/${encodeURIComponent(key)}`,
      { method: 'PUT', body: new Uint8Array(body), headers: { 'Content-Type': contentType } },
      { unavailable: 'Document storage', retries: 0 },
    ),
  get: (key: string) =>
    call<Buffer>('storage', `${env.SANDBOX_URL}/storage/v1/objects/${encodeURIComponent(key)}`, { method: 'GET' }, { unavailable: 'Document storage' }),
};

/** Finance service (deterministic, pure functions over the data we send). */
export const finance = <T>(path: string, body: unknown) =>
  call<T>('finance', `${env.FINANCE_URL}${path}`, { method: 'POST', body: json(body) }, { unavailable: 'The finance service', retries: 1 });

/** AI service. Short retry budget: a slow model must not hold the request for long. */
export const ai = <T>(path: string, body: unknown) =>
  call<T>('ai', `${env.AI_URL}${path}`, { method: 'POST', body: json(body) }, { unavailable: 'The AI service', retries: 0, timeoutMs: env.AI_TIMEOUT_MS });
