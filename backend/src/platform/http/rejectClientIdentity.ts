import type { onRequestAsyncHookHandler } from 'fastify';
import { routeOperationId } from '../auth/sensitiveRoutes.js';
import { AppError } from './errors.js';

/**
 * Clients must not supply identity/scope ids in body or query; those come from the token (E2-T4).
 * Skeleton: reject the well-known keys. Admin `X-Scope-Distributor` is a header and is not covered
 * here (permission matrix is gated by E3-T4).
 */
export const CLIENT_IDENTITY_KEYS = ['shopkeeperId', 'driverId', 'distributorId'] as const;

/**
 * E2-T4 forbids a client *asserting* its own identity or scope. It does not forbid an admin
 * narrowing a list to one driver, which the frozen v1.2.0 contract spells out as a query filter
 * (B68 `driverId`). So a listed operation may carry the listed keys **in the query only**.
 *
 * The exemption is deliberately narrow and reviewable:
 * - keyed on the registered operationId, never on a path suffix, so the catch-all gets nothing;
 * - query-only — a body is never exempt, so no write can name its own subject;
 * - it grants no visibility: the tenant still comes from the token and RLS decides the rows, so a
 *   filter can only narrow what the caller may already see.
 *
 * Add an entry only when the frozen contract defines the parameter as a filter.
 */
const QUERY_FILTER_KEYS_BY_OPERATION: ReadonlyMap<string, readonly string[]> = new Map([
  ['B61', ['distributorId']],
  ['B68', ['driverId']],
]);

/**
 * Operational target keys in request bodies where the frozen contract or admin UI explicitly
 * names a target resource (`B10` target driver to assign; `B63`/`B64` target tenant for a driver
 * managed by super_admin or `DriverInput`, still validated against token/RLS scope in the service).
 */
const BODY_TARGET_KEYS_BY_OPERATION: ReadonlyMap<string, readonly string[]> = new Map([
  ['A29', ['distributorId']],
  ['A30', ['distributorId']],
  ['B10', ['driverId']],
  ['B63', ['distributorId']],
  ['B64', ['distributorId']],
]);

function firstForbiddenKey(value: unknown, exempt: readonly string[] = []): string | undefined {
  if (value === null || value === undefined || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  return CLIENT_IDENTITY_KEYS.find((key) => Object.hasOwn(record, key) && !exempt.includes(key));
}

export const rejectClientIdentity: onRequestAsyncHookHandler = async (request) => {
  const operationId = routeOperationId(request);
  const queryExempt =
    operationId === undefined ? [] : (QUERY_FILTER_KEYS_BY_OPERATION.get(operationId) ?? []);
  const bodyExempt =
    operationId === undefined ? [] : (BODY_TARGET_KEYS_BY_OPERATION.get(operationId) ?? []);
  const fromQuery = firstForbiddenKey(request.query, queryExempt);
  const fromBody = firstForbiddenKey(request.body, bodyExempt);
  const key = fromQuery ?? fromBody;
  if (key) {
    throw new AppError(
      'VALIDATION_FAILED',
      400,
      'Client-supplied identity fields are not accepted',
      { field: key },
    );
  }
};
