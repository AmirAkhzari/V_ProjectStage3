import type { FastifyInstance } from 'fastify';

/** Methods the three frontends use. Anything else is not offered to a browser. */
const ALLOWED_METHODS = 'GET,POST,PUT,PATCH,DELETE';
/** Request headers a browser may send. Authorization carries the bearer token; X-Scope-Distributor scopes Admin requests. */
const ALLOWED_HEADERS = 'authorization,content-type,idempotency-key,x-scope-distributor';
const EXPOSE_HEADERS = 'Retry-After';
const PREFLIGHT_MAX_AGE_SECONDS = '600';

/**
 * Parses `CORS_ALLOWED_ORIGINS` into exact origins. Wildcards and paths are refused: a credential-
 * bearing API must name each browser origin, not reflect whatever Origin header arrives.
 */
export function parseCorsOrigins(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.trim() === '') return [];
  const origins: string[] = [];
  for (const entry of raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')) {
    if (entry === '*') {
      throw new Error('CORS_ALLOWED_ORIGINS must list exact origins; "*" is not allowed');
    }
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      throw new Error(`CORS_ALLOWED_ORIGINS entry is not a URL: ${entry}`);
    }
    if (parsed.origin !== entry) {
      throw new Error(
        `CORS_ALLOWED_ORIGINS entry must be a bare origin (scheme://host[:port]): ${entry}`,
      );
    }
    origins.push(entry);
  }
  return origins;
}

/**
 * Adds CORS headers for exactly the listed origins and answers preflight (OPTIONS with
 * Access-Control-Request-Method) before routing. Requests from unlisted origins get no CORS
 * headers, so the browser blocks them. Server-side clients are unaffected.
 */
export function registerCors(app: FastifyInstance, origins: readonly string[]): void {
  if (origins.length === 0) return;
  const allowed = new Set(origins);
  app.addHook('onRequest', async (request, reply) => {
    const origin = request.headers.origin;
    if (typeof origin !== 'string' || !allowed.has(origin)) return;
    reply.header('access-control-allow-origin', origin);
    reply.header('access-control-expose-headers', EXPOSE_HEADERS);
    reply.header('vary', 'Origin');
    if (request.method === 'OPTIONS' && request.headers['access-control-request-method']) {
      reply.header('access-control-allow-methods', ALLOWED_METHODS);
      reply.header('access-control-allow-headers', ALLOWED_HEADERS);
      reply.header('access-control-max-age', PREFLIGHT_MAX_AGE_SECONDS);
      reply.code(204).send();
      return reply;
    }
  });
}
