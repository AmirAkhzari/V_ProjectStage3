import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';
import { systemClock, type Clock } from '../../../platform/lib/clock.js';
import type { SessionAuthority } from '../../../platform/auth/sessionAuthority.js';
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  TEMP_PASSWORD_TTL_MS,
  assertUsernameAvailable,
  evaluateNewPassword,
  normalizePassword,
  PasswordPolicyError,
} from '../domain/passwordPolicy.js';
import type { PasswordHasher } from './ports.js';
import { lockSessionsThenTokensThenAccount } from '../infra/session/lockOrder.js';
import {
  drainPendingDenies,
  revokeAccountSessionsInTx,
  type DrainLog,
} from '../infra/session/pgSessionStore.js';

/**
 * Admin driver lifecycle (B61..B65) owned by `identity`.
 *
 * `identity.accounts` and `identity.driver_credentials` are readable and writable ONLY by
 * `vproject_identity` (TEN-01), so `delivery` delegates driver persistence here via `identity/api.ts`
 * while `identity/http/admin.routes.ts` serves `B65` directly.
 */
export interface IdentityDriverRecord {
  id: string;
  distributorId: string;
  username: string;
  name: string;
  phone: string;
  vehicle: { type: string; plate: string } | null;
  active: boolean;
  createdAt: string;
  lastLoginAt?: string;
  passwordUpdatedAt: string;
}

export interface IdentityDriverRuntime {
  identityPool: pg.Pool;
  hasher?: PasswordHasher;
  authority?: SessionAuthority;
  log?: DrainLog;
  breachedPassword?: (normalized: string) => boolean;
}

export interface CreateDriverInput {
  distributorId: string;
  distributorName: string;
  username: string;
  name: string;
  phone: string;
  vehicle: { type: string; plate: string } | null;
  active: boolean;
  password: string;
  staffId: string;
  staffRole: string;
  ip: string | null;
}

export interface UpdateDriverInput {
  driverId: string;
  distributorName?: string;
  username?: string;
  name?: string;
  phone?: string;
  vehicle?: { type: string; plate: string } | null;
  active?: boolean;
  staffId: string;
  staffRole: string;
  ip: string | null;
}

export interface ResetDriverPasswordInput {
  driverId: string;
  password: string;
  distributorName?: string;
  staffId: string;
  staffRole: string;
  ip: string | null;
}

interface DriverRow {
  id: string;
  distributor_id: string;
  username: string;
  name: string;
  phone: string;
  vehicle_type: string | null;
  vehicle_plate: string | null;
  status: string;
  created_at: Date;
  password_updated_at: Date;
  last_login_at: Date | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USERNAME_RE = /^[a-z][a-z0-9._-]{2,63}$/;
const DRIVERS_LIST_MAX = 500;
const CONTROL_CHAR_RE = /\p{Cc}/u;

const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';

const notFound = () => new AppError('NOT_FOUND', 404, 'Resource not found');
const validationFailed = (message = 'Request could not be processed') =>
  new AppError('VALIDATION_FAILED', 400, message);
const usernameInvalid = () => new AppError('USERNAME_INVALID', 400, 'Username is invalid');
const usernameTaken = () => new AppError('USERNAME_TAKEN', 409, 'Username is already taken');
const unavailable = () =>
  new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', { retryAfter: 5 });

export function toAsciiDigits(raw: string): string {
  return raw.replace(/[۰-۹٠-٩]/g, (ch) => {
    const fa = PERSIAN_DIGITS.indexOf(ch);
    if (fa !== -1) return String(fa);
    const ar = ARABIC_DIGITS.indexOf(ch);
    return ar !== -1 ? String(ar) : ch;
  });
}

export function normalizeDriverPhone(raw: string): string | null {
  const digits = toAsciiDigits(raw).replace(/[^\d+]/g, '');
  const match = /^(?:\+98|0098|98|0)?(9\d{9})$/.exec(digits);
  return match ? `+98${match[1]}` : null;
}

export function normalizeDriverUsername(raw: string): string | null {
  const normalized = raw.trim().normalize('NFKC').toLowerCase();
  return USERNAME_RE.test(normalized) ? normalized : null;
}

export function parseDriverName(raw: unknown): string {
  if (typeof raw !== 'string') throw validationFailed();
  const trimmed = raw.trim();
  const points = Array.from(trimmed);
  if (points.length < 1 || points.length > 200 || CONTROL_CHAR_RE.test(trimmed)) {
    throw validationFailed();
  }
  return trimmed;
}

export function parseVehicleInput(raw: unknown): { type: string; plate: string } | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw validationFailed();
  const keys = Object.keys(raw);
  if (keys.some((k) => k !== 'type' && k !== 'plate')) throw validationFailed();
  const record = raw as { type?: unknown; plate?: unknown };
  if (typeof record.type !== 'string') throw validationFailed();
  const type = record.type.trim();
  if (type.length === 0) return null;
  if (Array.from(type).length > 40 || CONTROL_CHAR_RE.test(type)) throw validationFailed();
  const plateRaw = record.plate === undefined || record.plate === null ? '' : record.plate;
  if (typeof plateRaw !== 'string') throw validationFailed();
  const plate = plateRaw.trim();
  if (Array.from(plate).length > 24 || CONTROL_CHAR_RE.test(plate)) throw validationFailed();
  return { type, plate };
}

function mapPasswordCheck(
  password: string,
  breached: (normalized: string) => boolean,
  identity: { username: string; distributorName?: string },
): string {
  const normalized = normalizePassword(password);
  if (normalized.length < PASSWORD_MIN_LENGTH) {
    throw new AppError('PASSWORD_TOO_SHORT', 422, 'Password is too short');
  }
  if (normalized.length > PASSWORD_MAX_LENGTH) {
    throw validationFailed();
  }
  const check = evaluateNewPassword(normalized, breached, identity);
  if (!check.ok) {
    if (check.code === 'PASSWORD_BREACHED' || check.code === 'PASSWORD_CONTAINS_IDENTITY') {
      throw new AppError('PASSWORD_BREACHED', 422, 'Password is not acceptable');
    }
    if (check.code === 'USERNAME_TAKEN') throw usernameTaken();
    throw validationFailed();
  }
  return check.normalized;
}

function mapPgUnique(error: unknown): never {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') {
    const constraint =
      'constraint' in error && typeof error.constraint === 'string' ? error.constraint : '';
    if (constraint.includes('username')) throw usernameTaken();
    throw new AppError('VALIDATION_FAILED', 409, 'Phone number is already registered');
  }
  throw error;
}

function toDriverRecord(row: DriverRow): IdentityDriverRecord {
  return {
    id: row.id,
    distributorId: row.distributor_id,
    username: row.username,
    name: row.name,
    phone: row.phone,
    vehicle:
      row.vehicle_type && row.vehicle_type.length > 0
        ? { type: row.vehicle_type, plate: row.vehicle_plate ?? '' }
        : null,
    active: row.status === 'active',
    createdAt: row.created_at.toISOString(),
    ...(row.last_login_at ? { lastLoginAt: row.last_login_at.toISOString() } : {}),
    passwordUpdatedAt: row.password_updated_at.toISOString(),
  };
}

const DRIVER_SELECT = `SELECT a.id,
       c.distributor_id,
       a.username_norm AS username,
       COALESCE(c.name, a.username_norm, '') AS name,
       COALESCE(a.phone, '') AS phone,
       c.vehicle_type,
       c.vehicle_plate,
       a.status,
       a.created_at,
       COALESCE(c.password_updated_at, a.created_at) AS password_updated_at,
       (SELECT max(s.created_at)
          FROM identity.sessions s
         WHERE s.account_id = a.id AND s.typ = 'driver') AS last_login_at
  FROM identity.accounts a
  JOIN identity.driver_credentials c ON c.account_id = a.id`;

export async function listIdentityDrivers(
  pool: pg.Pool,
  tenant: TenantContext,
  opts: { active?: boolean | null; distributorId?: string | null },
): Promise<IdentityDriverRecord[]> {
  const found = await withTenant(pool, tenant, ({ client }) =>
    client.query<DriverRow>(
      `${DRIVER_SELECT}
       WHERE a.typ = 'driver'
         AND ($1::boolean IS NULL OR (a.status = 'active') = $1)
         AND ($2::uuid IS NULL OR c.distributor_id = $2::uuid)
       ORDER BY a.created_at DESC, a.id ASC
       LIMIT $3`,
      [opts.active ?? null, opts.distributorId ?? null, DRIVERS_LIST_MAX],
    ),
  );
  return found.rows.map(toDriverRecord);
}

export async function getIdentityDriver(
  pool: pg.Pool,
  tenant: TenantContext,
  driverId: string,
): Promise<IdentityDriverRecord | null> {
  if (!UUID.test(driverId)) return null;
  const found = await withTenant(pool, tenant, ({ client }) =>
    client.query<DriverRow>(`${DRIVER_SELECT} WHERE a.id = $1 AND a.typ = 'driver'`, [
      driverId.toLowerCase(),
    ]),
  );
  const row = found.rows[0];
  return row ? toDriverRecord(row) : null;
}

export async function createIdentityDriver(
  runtime: IdentityDriverRuntime,
  tenant: TenantContext,
  input: CreateDriverInput,
  clock: Clock = systemClock,
): Promise<IdentityDriverRecord> {
  if (!runtime.hasher || !runtime.breachedPassword) throw unavailable();
  const username = normalizeDriverUsername(input.username);
  if (!username) throw usernameInvalid();
  const phone = normalizeDriverPhone(input.phone);
  if (!phone) throw validationFailed('Invalid mobile phone number');
  const name = parseDriverName(input.name);
  try {
    assertUsernameAvailable(username, input.distributorName);
  } catch (error) {
    if (error instanceof PasswordPolicyError && error.code === 'USERNAME_TAKEN') {
      throw usernameTaken();
    }
    throw error;
  }
  const normalizedPassword = mapPasswordCheck(input.password, runtime.breachedPassword, {
    username,
    distributorName: input.distributorName,
  });
  const passwordHash = await runtime.hasher.hash(normalizedPassword);
  const now = clock();
  const tempExpiresAt = new Date(now.getTime() + TEMP_PASSWORD_TTL_MS);
  const id = randomUUID();
  const status = input.active ? 'active' : 'inactive';

  try {
    await withTenant(runtime.identityPool, tenant, async ({ client }) => {
      await client.query(
        `INSERT INTO identity.accounts (
           id, typ, phone, username_norm, status, session_version, must_change_password, created_at
         ) VALUES ($1, 'driver', $2, $3, $4, 0, true, $5)`,
        [id, phone, username, status, now],
      );
      await client.query(
        `INSERT INTO identity.driver_credentials (
           account_id, distributor_id, password_hash, temp_expires_at,
           name, vehicle_type, vehicle_plate, password_updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          id,
          input.distributorId,
          passwordHash,
          tempExpiresAt,
          name,
          input.vehicle?.type ?? null,
          input.vehicle?.plate ?? null,
          now,
        ],
      );
      await client.query(
        `INSERT INTO platform.audit_log (
           id, at, actor_type, actor_id, actor_name, distributor_id,
           action, entity, entity_id, data, ip
         ) VALUES ($1, $2, 'staff', $3, $4, $5, 'driver_created', 'account', $6, $7, $8)`,
        [
          randomUUID(),
          now,
          input.staffId,
          input.staffRole,
          input.distributorId,
          id,
          JSON.stringify({
            driverId: id,
            distributorId: input.distributorId,
            active: input.active,
            role: input.staffRole,
          }),
          input.ip,
        ],
      );
    });
  } catch (error) {
    mapPgUnique(error);
  }

  const created = await getIdentityDriver(runtime.identityPool, tenant, id);
  if (!created) throw notFound();
  return created;
}

export async function updateIdentityDriver(
  runtime: IdentityDriverRuntime,
  tenant: TenantContext,
  input: UpdateDriverInput,
  clock: Clock = systemClock,
): Promise<IdentityDriverRecord> {
  if (!UUID.test(input.driverId)) throw notFound();
  const id = input.driverId.toLowerCase();
  const now = clock();

  const nextUsername =
    input.username !== undefined ? normalizeDriverUsername(input.username) : undefined;
  if (input.username !== undefined && !nextUsername) throw usernameInvalid();
  const nextPhone = input.phone !== undefined ? normalizeDriverPhone(input.phone) : undefined;
  if (input.phone !== undefined && !nextPhone)
    throw validationFailed('Invalid mobile phone number');
  const nextName = input.name !== undefined ? parseDriverName(input.name) : undefined;

  let revokedSids: string[] = [];
  let updatedDistributorId = tenant.distributorId ?? '';

  try {
    await withTenant(runtime.identityPool, tenant, async ({ client }) => {
      if (input.active === false) {
        await lockSessionsThenTokensThenAccount(client, {
          kind: 'account',
          accountId: id,
          lockAccount: true,
        });
      }
      const existing = await client.query<{
        id: string;
        distributor_id: string;
        username: string;
        status: string;
      }>(
        `SELECT a.id, c.distributor_id, a.username_norm AS username, a.status
           FROM identity.accounts a
           JOIN identity.driver_credentials c ON c.account_id = a.id
          WHERE a.id = $1 AND a.typ = 'driver'
          FOR UPDATE OF a, c`,
        [id],
      );
      const row = existing.rows[0];
      if (!row) throw notFound();
      updatedDistributorId = row.distributor_id;

      if (nextUsername && input.distributorName) {
        try {
          assertUsernameAvailable(nextUsername, input.distributorName);
        } catch (error) {
          if (error instanceof PasswordPolicyError && error.code === 'USERNAME_TAKEN') {
            throw usernameTaken();
          }
          throw error;
        }
      }

      const nextStatus =
        input.active === undefined ? row.status : input.active ? 'active' : 'inactive';

      if (nextPhone !== undefined || nextUsername !== undefined || input.active !== undefined) {
        await client.query(
          `UPDATE identity.accounts
              SET phone = COALESCE($2, phone),
                  username_norm = COALESCE($3, username_norm),
                  status = $4
            WHERE id = $1`,
          [id, nextPhone ?? null, nextUsername ?? null, nextStatus],
        );
      }

      if (nextName !== undefined || input.vehicle !== undefined) {
        await client.query(
          `UPDATE identity.driver_credentials
              SET name = COALESCE($2, name),
                  vehicle_type = CASE WHEN $3::boolean THEN $4 ELSE vehicle_type END,
                  vehicle_plate = CASE WHEN $3::boolean THEN $5 ELSE vehicle_plate END
            WHERE account_id = $1`,
          [
            id,
            nextName ?? null,
            input.vehicle !== undefined,
            input.vehicle?.type ?? null,
            input.vehicle?.plate ?? null,
          ],
        );
      }

      if (input.active === false && row.status !== 'inactive') {
        const revoked = await revokeAccountSessionsInTx(client, {
          accountId: id,
          reason: 'deactivated',
          now,
          alreadyLocked: true,
        });
        revokedSids = revoked.sids;
      }

      const action =
        input.active === false && row.status !== 'inactive'
          ? 'driver_deactivated'
          : input.active === true && row.status !== 'active'
            ? 'driver_activated'
            : 'driver_updated';

      await client.query(
        `INSERT INTO platform.audit_log (
           id, at, actor_type, actor_id, actor_name, distributor_id,
           action, entity, entity_id, data, ip
         ) VALUES ($1, $2, 'staff', $3, $4, $5, $6, 'account', $7, $8, $9)`,
        [
          randomUUID(),
          now,
          input.staffId,
          input.staffRole,
          updatedDistributorId,
          action,
          id,
          JSON.stringify({
            driverId: id,
            active: nextStatus === 'active',
            role: input.staffRole,
          }),
          input.ip,
        ],
      );
    });
  } catch (error) {
    mapPgUnique(error);
  }

  if (revokedSids.length > 0 && runtime.authority) {
    await drainPendingDenies(
      runtime.identityPool,
      (sids) => runtime.authority!.deny(sids),
      runtime.log ?? { error: () => undefined },
    );
  }

  const updated = await getIdentityDriver(runtime.identityPool, tenant, id);
  if (!updated) throw notFound();
  return updated;
}

export async function resetDriverPassword(
  runtime: IdentityDriverRuntime,
  tenant: TenantContext,
  input: ResetDriverPasswordInput,
  clock: Clock = systemClock,
): Promise<{ passwordUpdatedAt: string }> {
  if (!runtime.hasher || !runtime.breachedPassword) throw unavailable();
  if (!UUID.test(input.driverId)) throw notFound();
  const id = input.driverId.toLowerCase();

  const current = await getIdentityDriver(runtime.identityPool, tenant, id);
  if (!current) throw notFound();

  const normalizedPassword = mapPasswordCheck(input.password, runtime.breachedPassword, {
    username: current.username,
    ...(input.distributorName ? { distributorName: input.distributorName } : {}),
  });
  const nextHash = await runtime.hasher.hash(normalizedPassword);
  const now = clock();
  const tempExpiresAt = new Date(now.getTime() + TEMP_PASSWORD_TTL_MS);

  let revokedSids: string[] = [];
  await withTenant(runtime.identityPool, tenant, async ({ client }) => {
    await lockSessionsThenTokensThenAccount(client, {
      kind: 'account',
      accountId: id,
      lockAccount: true,
    });
    const verified = await client.query<{ distributor_id: string }>(
      `SELECT c.distributor_id
         FROM identity.accounts a
         JOIN identity.driver_credentials c ON c.account_id = a.id
        WHERE a.id = $1 AND a.typ = 'driver'`,
      [id],
    );
    const row = verified.rows[0];
    if (!row) throw notFound();

    await client.query(
      `UPDATE identity.driver_credentials
          SET password_hash = $2,
              temp_expires_at = $3,
              password_updated_at = $4
        WHERE account_id = $1`,
      [id, nextHash, tempExpiresAt, now],
    );
    await client.query(
      `UPDATE identity.accounts
          SET must_change_password = true,
              session_version = session_version + 1
        WHERE id = $1`,
      [id],
    );
    const revoked = await revokeAccountSessionsInTx(client, {
      accountId: id,
      reason: 'password_reset',
      now,
      alreadyLocked: true,
      bumpSessionVersion: false,
    });
    revokedSids = revoked.sids;

    await client.query(
      `INSERT INTO platform.audit_log (
         id, at, actor_type, actor_id, actor_name, distributor_id,
         action, entity, entity_id, data, ip
       ) VALUES ($1, $2, 'staff', $3, $4, $5, 'driver_password_reset', 'account', $6, $7, $8)`,
      [
        randomUUID(),
        now,
        input.staffId,
        input.staffRole,
        row.distributor_id,
        id,
        JSON.stringify({ driverId: id, role: input.staffRole }),
        input.ip,
      ],
    );
  });

  if (revokedSids.length > 0 && runtime.authority) {
    await drainPendingDenies(
      runtime.identityPool,
      (sids) => runtime.authority!.deny(sids),
      runtime.log ?? { error: () => undefined },
    );
  }

  return { passwordUpdatedAt: now.toISOString() };
}
