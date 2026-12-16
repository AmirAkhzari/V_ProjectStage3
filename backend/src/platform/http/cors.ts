import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

export const DEFAULT_DEV_CORS_ORIGINS: readonly string[] = [
  'http://localhost:5173',
  'http://localhost:8443',
  'http://localhost:8444',
  'http://localhost:8445',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:8443',
  'http://127.0.0.1:8444',
  'http://127.0.0.1:8445',
];

const CORS_ALLOW_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
const CORS_ALLOW_HEADERS = 'Authorization, Content-Type, Idempotency-Key, X-Scope-Distributor';
const CORS_EXPOSE_HEADERS = 'Retry-After';

/**
 * Parses comma-separated origin URLs (`http:` / `https:` with no path/query/hash). Rejects `*` and
 * malformed origins so production can never accidentally open an ambient wildcard policy.
 */
export function parseCorsAllowedOrigins(raw: string | undefined): string[] | null {
  if (raw === undefined) return [];
  const trimmed = raw.trim();
  if (trimmed === '') return [];
  const origins: string[] = [];
  for (const part of trimmed.split(',')) {
    const token = part.trim();
    if (!token || token === '*') return null;
    try {
      const url = new URL(token);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return null;
      if (url.username !== '' || url.password !== '') return null;
      if (!origins.includes(url.origin)) origins.push(url.origin);
    } catch {
      return null;
    }
  }
  return origins;
}

export function resolveCorsAllowedOrigins(
  raw: string | undefined,
  nodeEnv: 'development' | 'test' | 'production',
): ReadonlySet<string> {
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = parseCorsAllowedOrigins(raw);
    if (!parsed) throw new Error('Invalid CORS_ALLOWED_ORIGINS');
    return new Set(parsed);
  }
  return new Set(nodeEnv === 'production' ? [] : DEFAULT_DEV_CORS_ORIGINS);
}

function appendVaryOrigin(reply: FastifyReply): void {
  const existing = reply.getHeader('vary');
  if (!existing) {
    void reply.header('Vary', 'Origin');
    return;
  }
  const values = Array.isArray(existing) ? existing.join(',') : String(existing);
  const parts = values
    .split(',')
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  if (!parts.includes('origin')) {
    void reply.header('Vary', `${values}, Origin`);
  }
}

function allowedOriginOf(
  request: FastifyRequest,
  allowedOrigins: ReadonlySet<string>,
): string | null {
  const origin = request.headers.origin;
  if (typeof origin !== 'string' || origin === '') return null;
  return allowedOrigins.has(origin) ? origin : null;
}

/**
 * Registers strict origin-allowlist CORS headers and preflight OPTIONS handling before route groups
 * so browser requests from the three SPAs succeed without bypassing group auth or registration.
 */
export function registerCors(app: FastifyInstance, allowedOrigins: ReadonlySet<string>): void {
  if (allowedOrigins.size === 0) return;

  app.addHook('onRequest', async (request, reply) => {
    if (request.method !== 'OPTIONS') return;
    if (
      typeof request.headers.origin !== 'string' ||
      typeof request.headers['access-control-request-method'] !== 'string'
    ) {
      return;
    }
    const allowed = allowedOriginOf(request, allowedOrigins);
    appendVaryOrigin(reply);
    if (allowed) {
      void reply.header('Access-Control-Allow-Origin', allowed);
      void reply.header('Access-Control-Allow-Methods', CORS_ALLOW_METHODS);
      void reply.header('Access-Control-Allow-Headers', CORS_ALLOW_HEADERS);
      void reply.header('Access-Control-Max-Age', '600');
    }
    return reply.code(204).send();
  });

  app.addHook('onSend', async (request, reply, payload) => {
    appendVaryOrigin(reply);
    const allowed = allowedOriginOf(request, allowedOrigins);
    if (allowed) {
      void reply.header('Access-Control-Allow-Origin', allowed);
      void reply.header('Access-Control-Expose-Headers', CORS_EXPOSE_HEADERS);
    }
    return payload;
  });
}
