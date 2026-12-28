import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';
import { PgIdempotencyStore } from '../../../platform/http/idempotencyPg.js';
import { parseDeliveryDraft, saveDeliveryDraft, type DeliveryDraftInput } from './deliveryDraft.js';
import {
  findDistributor,
  toDistributorView,
  type DistributorRow,
  type DistributorView,
} from './getDistributor.js';

/**
 * B27 edits the name or saves separate, revision-checked delivery drafts. The live distributor
 * status is immutable here; draft values do not configure checkout or customer availability.
 * The read-then-claim order keeps a foreign tenant a 404 before
 * any Idempotency-Key row is written, matching B83.
 */

/** Same limit as a tenant label; a longer name is a client bug, not a truncation opportunity. */
export const PROFILE_NAME_MAX = 200;
export const IDEMPOTENCY_KEY_MIN = 16;
export const IDEMPOTENCY_KEY_MAX = 128;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const validationFailed = () =>
  new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
const notFound = () => new AppError('NOT_FOUND', 404, 'Resource not found');
const idempotencyReuse = () =>
  new AppError('IDEMPOTENCY_KEY_REUSE', 422, 'Idempotency key was reused with a different body');
const idempotencyInProgress = (retryAfter: number) =>
  new AppError('IDEMPOTENCY_IN_PROGRESS', 409, 'Request with this key is in progress', {
    retryAfter,
  });

/**
 * Strict body: `{ name }` plus an optional, separately stored delivery draft. Operational or
 * financial fields outside that draft are rejected rather than silently ignored.
 */
export function parseProfileUpdateBody(body: unknown): {
  name: string;
  deliveryDraft?: DeliveryDraftInput;
} {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw validationFailed();
  const keys = Object.keys(body);
  if (!keys.includes('name') || keys.some((key) => key !== 'name' && key !== 'deliveryDraft'))
    throw validationFailed();
  const raw = (body as { name?: unknown }).name;
  if (typeof raw !== 'string') throw validationFailed();
  const name = raw.trim();
  const points = Array.from(name);
  if (points.length === 0 || points.length > PROFILE_NAME_MAX) throw validationFailed();
  // C0/C1 controls (CR/LF/TAB) would let a label forge a log line or an audit entry.
  if (/\p{Cc}/u.test(name)) throw validationFailed();
  const draft = (body as { deliveryDraft?: unknown }).deliveryDraft;
  return { name, ...(draft === undefined ? {} : { deliveryDraft: parseDeliveryDraft(draft) }) };
}

/** Optional `Idempotency-Key`; when present it must be the B83 length window. */
export function readOptionalIdempotencyKey(
  value: string | string[] | undefined,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw validationFailed();
  if (value.length < IDEMPOTENCY_KEY_MIN || value.length > IDEMPOTENCY_KEY_MAX) {
    throw validationFailed();
  }
  return value;
}

export interface DistributorProfileUpdateInput {
  id: string;
  name: string;
  deliveryDraft?: DeliveryDraftInput;
  staffId: string;
  staffRole: string;
  idempotencyKey?: string;
  ip: string | null;
}

function requestHash(name: string, deliveryDraft?: DeliveryDraftInput): string {
  return createHash('sha256')
    .update(JSON.stringify({ name, ...(deliveryDraft ? { deliveryDraft } : {}) }))
    .digest('hex');
}

export async function updateDistributorProfile(
  pool: pg.Pool,
  tenant: TenantContext,
  input: DistributorProfileUpdateInput,
): Promise<DistributorView> {
  if (!UUID.test(input.id)) throw notFound();
  // The scope key is the canonical id: an upper-case call and a lower-case replay share one row.
  const id = input.id.toLowerCase();
  const current = await findDistributor(pool, tenant, id);
  if (!current) throw notFound();

  const key = input.idempotencyKey;
  const scope = `B27:${id}`;
  const hash = requestHash(input.name, input.deliveryDraft);
  const store = new PgIdempotencyStore(pool);

  if (key) {
    // 0023's idempotency policy reads the tenant GUCs (distributor or platform scope) from the tx.
    const claim = await withTenant(pool, tenant, (tx) =>
      store.claim(scope, input.staffId, key, hash, tx.client),
    );
    if (claim.status === 'completed') {
      if (claim.record.requestHash !== hash) throw idempotencyReuse();
      // A replay is the stored response; no second update and no second audit row.
      return claim.record.response as DistributorView;
    }
    if (claim.status === 'in_progress') throw idempotencyInProgress(claim.retryAfter);
  }

  try {
    return await withTenant(pool, tenant, async (tx) => {
      if (input.deliveryDraft) {
        // This draft-only form must not overwrite a name edited since it was loaded.
        const locked = await tx.client.query<{ name: string }>(
          'SELECT name FROM tenancy.distributors WHERE id = $1 FOR UPDATE',
          [id],
        );
        if (!locked.rows[0]) throw notFound();
        if (locked.rows[0].name !== input.name)
          throw new AppError('VALIDATION_FAILED', 409, 'Distributor changed; reload before saving');
      }
      const updated = await tx.client.query<DistributorRow>(
        `UPDATE tenancy.distributors
            SET name = $2
          WHERE id = $1
          RETURNING id, name, status, created_at`,
        [id, input.name],
      );
      const row = updated.rows[0];
      // RLS hides a foreign tenant, so this is the same 404 as a missing row.
      if (!row) throw notFound();
      const view = toDistributorView(row);
      if (view.name !== current.name) {
        await tx.client.query(
          `INSERT INTO platform.audit_log (
             id, at, actor_type, actor_id, actor_name, distributor_id,
             action, entity, entity_id, data, ip
           ) VALUES ($1, now(), 'staff', $2, $3, $4, $5, 'distributor', $6, $7, $8)`,
          [
            randomUUID(),
            input.staffId,
            input.staffRole,
            tenant.distributorId ?? view.id,
            'distributor_profile_updated',
            view.id,
            JSON.stringify({
              distributorId: view.id,
              nameBefore: current.name,
              nameAfter: view.name,
              role: input.staffRole,
            }),
            input.ip,
          ],
        );
      }
      if (input.deliveryDraft) {
        const draft = await saveDeliveryDraft(tx.client, id, input.deliveryDraft);
        await tx.client.query(
          `INSERT INTO platform.audit_log (id, at, actor_type, actor_id, actor_name, distributor_id, action, entity, entity_id, data, ip)
          VALUES ($1, now(), 'staff', $2, $3, $4::uuid, 'delivery_draft_updated', 'distributor', $4::uuid::text, $5, $6)`,
          [
            randomUUID(),
            input.staffId,
            input.staffRole,
            id,
            JSON.stringify({ revision: draft.revision }),
            input.ip,
          ],
        );
      }
      if (key) {
        await store.complete(
          scope,
          input.staffId,
          key,
          { requestHash: hash, statusCode: 200, response: view },
          tx.client,
        );
      }
      return view;
    });
  } catch (error) {
    if (key) {
      await withTenant(pool, tenant, (tx) =>
        store.abandon(scope, input.staffId, key, tx.client),
      ).catch(() => {});
    }
    throw error;
  }
}
