export class LocalRolesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalRolesError';
  }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function isIpv4(host: string): number[] | undefined {
  const parts = host.split('.');
  if (parts.length !== 4) return undefined;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
  return nums;
}

/** RFC1918 / link-local — Testcontainers may publish on a docker bridge in CI. */
export function isPrivateOrLoopbackHost(host: string): boolean {
  if (LOOPBACK.has(host)) return true;
  if (host.endsWith('.testcontainers.internal')) return true;
  const ip = isIpv4(host);
  if (!ip) return false;
  const [a, b] = ip as [number, number, number, number];
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

/**
 * Local `roles.sql` may run only against loopback/Testcontainers, and never in production.
 */
export function assertLocalRolesTarget(
  databaseUrl: string,
  nodeEnv: string | undefined = process.env['NODE_ENV'],
): void {
  if (nodeEnv === 'production') {
    throw new LocalRolesError('local roles.sql must not run when NODE_ENV=production');
  }
  let host: string;
  try {
    host = new URL(databaseUrl).hostname;
  } catch {
    throw new LocalRolesError('local roles.sql refused: DATABASE_URL is not a valid URL');
  }
  if (LOOPBACK.has(host)) return;
  if (nodeEnv === 'test' && isPrivateOrLoopbackHost(host)) return;
  throw new LocalRolesError('local roles.sql refused: target host is not loopback/Testcontainers');
}

/** A loopback IP literal: 127.0.0.0/8 or ::1 (bracketed or bare). Not a hostname, not RFC1918. */
function isLoopbackIpLiteral(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '');
  if (bare === '::1') return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  return m !== null && m.slice(1).every((o) => Number(o) <= 255) && m[1] === '127';
}

/**
 * MR1-2: every host-ish input libpq consults — `host`, `hostaddr`, the URL host, PGHOST/PGHOSTADDR —
 * must be a loopback IP literal, 'localhost' or a socket path. `hostaddr` is the address actually
 * dialled, so a socket `host` cannot mask a remote one. Multi-host strings are refused: one local
 * entry must not vouch for a remote peer. isPrivateOrLoopbackHost is unchanged for its other callers.
 */
export function isLoopbackOrSocketHost(
  databaseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    return false;
  }
  // A-32-2: a connection string may not smuggle the bypass in through libpq's `options` parameter
  // (e.g. ?options=-c vproject.allow_missing_roles=on). That sets the GUC for the session in ANY
  // environment, so it is refused outright rather than trusted because the host looks local.
  const options = url.searchParams.get('options') ?? '';
  if (options.toLowerCase().includes('vproject.allow_missing_roles')) return false;
  const inputs = [
    url.searchParams.get('host'),
    url.searchParams.get('hostaddr'),
    url.hostname,
    env['PGHOST'],
    env['PGHOSTADDR'],
  ].filter((v): v is string => v !== null && v !== undefined && v !== '');
  // No host anywhere: libpq falls back to its default unix socket, which is local.
  if (inputs.length === 0) return true;
  return inputs.every(
    (v) => !v.includes(',') && (v.startsWith('/') || v === 'localhost' || isLoopbackIpLiteral(v)),
  );
}

/** Missing DB roles may be skipped only in NODE_ENV=test on loopback or a unix socket (MR1-2). */
export function allowMissingRoles(
  databaseUrl: string,
  nodeEnv: string | undefined = process.env['NODE_ENV'],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (nodeEnv !== 'test') return false; // covers production, staging, development and unset
  return isLoopbackOrSocketHost(databaseUrl, env);
}
