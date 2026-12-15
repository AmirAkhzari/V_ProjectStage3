import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const dbDir = join(dirname(fileURLToPath(import.meta.url)), '../../db');

describe('local roles.sql', () => {
  it('contains no PASSWORD clauses and revokes PUBLIC defaults', () => {
    const sql = readFileSync(join(dbDir, 'roles.sql'), 'utf8');
    expect(sql).not.toMatch(/\bPASSWORD\b/i);
    expect(sql).not.toMatch(/harness connects as the container superuser/);
    expect(sql).toMatch(/vproject_app \(NOBYPASSRLS\)/);
    expect(sql).toMatch(/NOSUPERUSER/);
    expect(sql).toMatch(/NOCREATEDB/);
    expect(sql).toMatch(/NOCREATEROLE/);
    expect(sql).toMatch(/NOREPLICATION/);
    expect(sql).toMatch(/NOBYPASSRLS/);
    expect(sql).toMatch(/REVOKE ALL ON DATABASE/);
    expect(sql).toMatch(/REVOKE ALL ON SCHEMA public FROM PUBLIC/);
    expect(sql).toMatch(/REVOKE CREATE ON SCHEMA public FROM PUBLIC/);
    expect(sql).toMatch(
      /ALTER DEFAULT PRIVILEGES FOR ROLE vproject_migrator REVOKE ALL ON TABLES FROM PUBLIC/,
    );
    expect(sql).toMatch(/REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC/);
  });
});

describe('0001_platform_infra.sql', () => {
  const sql = readFileSync(join(dbDir, 'migrations/0001_platform_infra.sql'), 'utf8');

  // MR-1: the fail-closed behaviour of this guard is no longer asserted by regex. 0001 reads the
  // bypass GUC bare, so `IF ... AND NOT allow_missing` is NULL and skips the raise when the GUC is
  // unset — a text match could never show that. The behaviour is proven on real PG16 in
  // tests/integration/mr1-role-invariants.test.ts, and 0030 is the forward fix. This file stays
  // byte-identical (tests/unit/migration-immutability.test.ts).

  it('does not grant vproject_app SELECT on outbox_events', () => {
    expect(sql).not.toMatch(/GRANT SELECT ON TABLE platform\.outbox_events TO vproject_app/);
    expect(sql).toMatch(
      /GRANT INSERT ON TABLE platform\.outbox_events, platform\.inbox_processed, platform\.audit_log TO vproject_app/,
    );
    expect(sql).toMatch(/GRANT SELECT, UPDATE ON TABLE platform\.outbox_events TO vproject_worker/);
    expect(sql).toMatch(
      /GRANT SELECT, INSERT ON TABLE platform\.inbox_processed TO vproject_worker/,
    );
    expect(sql).not.toMatch(/idempotency_keys TO vproject_worker/);
    expect(sql).not.toMatch(
      /GRANT SELECT, UPDATE ON TABLE platform\.outbox_events, platform\.inbox_processed TO vproject_worker/,
    );
  });

  it('exposes a SECURITY DEFINER boolean lag probe instead of table SELECT', () => {
    expect(sql).toMatch(
      /CREATE OR REPLACE FUNCTION platform\.outbox_lag_exceeded\(max_lag_ms integer\)/,
    );
    expect(sql).toMatch(/SECURITY DEFINER/);
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION platform\.outbox_lag_exceeded\(integer\) FROM PUBLIC/,
    );
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION platform\.outbox_lag_exceeded\(integer\) TO vproject_app/,
    );
  });
});

describe('0002_s11b_identity_tables.sql', () => {
  const sql = readFileSync(join(dbDir, 'migrations/0002_s11b_identity_tables.sql'), 'utf8');

  it('FORCE RLS on S-11b tables and grants identity-only on identity', () => {
    expect(sql).toMatch(/ALTER TABLE identity\.accounts FORCE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/ALTER TABLE identity\.driver_credentials FORCE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/ALTER TABLE identity\.staff_memberships FORCE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/ALTER TABLE tenancy\.distributors FORCE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/ALTER TABLE customers\.shopkeepers FORCE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/WITH CHECK/);
    expect(sql).toMatch(/GRANT SELECT, INSERT, UPDATE ON TABLE[\s\S]*identity\.accounts/);
    expect(sql).toMatch(/TO vproject_identity/);
    expect(sql).toMatch(/GRANT SELECT ON TABLE tenancy\.distributors TO vproject_app/);
    expect(sql).toMatch(
      /GRANT SELECT, INSERT, UPDATE ON TABLE customers\.shopkeepers TO vproject_app/,
    );
    expect(sql).not.toMatch(/GRANT SELECT, INSERT, UPDATE, DELETE/);
    expect(sql).not.toMatch(/GRANT .* ON TABLE identity\.\w+ TO vproject_app/);
    expect(sql).not.toMatch(/GRANT USAGE ON SCHEMA identity TO vproject_app/);
  });

  it('gives identity INSERT-only on audit_log and outbox_events', () => {
    expect(sql).toMatch(/GRANT USAGE ON SCHEMA platform TO vproject_identity/);
    expect(sql).toMatch(
      /GRANT INSERT ON TABLE platform\.audit_log, platform\.outbox_events TO vproject_identity/,
    );
    expect(sql).not.toMatch(/GRANT SELECT.*platform\.audit_log TO vproject_identity/);
    expect(sql).not.toMatch(/GRANT UPDATE.*platform\.audit_log TO vproject_identity/);
  });

  it('exposes lookup_driver_login instead of relying on is_platform for C1', () => {
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION identity\.lookup_driver_login/);
    expect(sql).toMatch(/SECURITY DEFINER/);
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION identity\.lookup_driver_login\(text\) TO vproject_identity/,
    );
    expect(sql).toMatch(/accounts_username_norm_check/);
    expect(sql).toMatch(/Hash of the successor refresh token/);
    expect(sql).not.toMatch(
      /primary_distributor_id = NULLIF\(current_setting\('app\.distributor_id'/,
    );
    expect(sql).toMatch(/shopkeepers_account_id_unique/);
  });
});

describe('0005_s11b3_staff_login.sql', () => {
  const sql = readFileSync(join(dbDir, 'migrations/0005_s11b3_staff_login.sql'), 'utf8');

  it('exposes SECURITY DEFINER staff/session lookups for identity only', () => {
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION identity\.lookup_staff_login/);
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION identity\.lookup_session/);
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION identity\.lookup_account_scope/);
    expect(sql).toMatch(/SECURITY DEFINER/);
    expect(sql).toMatch(/SET search_path = identity, pg_temp/);
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION identity\.lookup_staff_login\(text\) TO vproject_identity/,
    );
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION identity\.lookup_session\(uuid\) TO vproject_identity/,
    );
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION identity\.lookup_account_scope\(uuid\) TO vproject_identity/,
    );
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION identity\.lookup_staff_login\(text\) FROM PUBLIC/);
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION identity\.lookup_session\(uuid\) FROM PUBLIC/);
    expect(sql).toMatch(/CREATE POLICY staff_memberships_login_lookup/);
    expect(sql).toMatch(/accounts_typ_check/);
    expect(sql).toMatch(/accounts_status_check/);
    expect(sql).toMatch(/staff_memberships_role_check/);
    expect(sql).toMatch(/staff_memberships_sa_distributor_check/);
    expect(sql).not.toMatch(/GRANT EXECUTE .* TO vproject_app/);
  });
});

describe('0006_s11b3_pending_denies.sql', () => {
  const sql = readFileSync(join(dbDir, 'migrations/0006_s11b3_pending_denies.sql'), 'utf8');

  it('FORCE RLS and grants identity-only on pending_session_denies', () => {
    expect(sql).toMatch(/ALTER TABLE identity\.pending_session_denies FORCE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/CREATE POLICY pending_session_denies_identity/);
    expect(sql).toMatch(
      /GRANT SELECT, INSERT, UPDATE ON TABLE identity\.pending_session_denies TO vproject_identity/,
    );
    expect(sql).not.toMatch(/GRANT .* ON TABLE identity\.pending_session_denies TO vproject_app/);
    expect(sql).not.toMatch(/GRANT SELECT, INSERT, UPDATE, DELETE/);
  });
});

describe('0008_s11b5a_otp_http.sql', () => {
  const sql = readFileSync(join(dbDir, 'migrations/0008_s11b5a_otp_http.sql'), 'utf8');

  it('FORCE RLS on otp_challenges and grants identity insert/select only', () => {
    expect(sql).toMatch(/ALTER TABLE identity\.otp_challenges FORCE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/CREATE POLICY otp_challenges_identity/);
    expect(sql).toMatch(
      /GRANT SELECT, INSERT ON TABLE identity\.otp_challenges TO vproject_identity/,
    );
    expect(sql).not.toMatch(/GRANT .*otp_challenges TO vproject_app/);
    expect(sql).not.toMatch(/GRANT .*customers\.shopkeepers TO vproject_identity/);
    expect(sql).not.toMatch(/ensure_shopkeeper_account/);
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION identity\.lookup_staff_otp\(text\) TO vproject_identity/,
    );
    expect(sql).toMatch(/SET search_path = identity, pg_temp/);
  });
});

describe('0009_s11b5a_otp_verify.sql', () => {
  const sql = readFileSync(join(dbDir, 'migrations/0009_s11b5a_otp_verify.sql'), 'utf8');

  it('SECURITY DEFINER shopkeeper ensure; no shopkeepers GRANT to identity', () => {
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION identity\.ensure_shopkeeper_account\(text\) TO vproject_identity/,
    );
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION identity\.lookup_staff_otp/);
    expect(sql).toMatch(/tenancy\.distributors/);
    expect(sql).toMatch(/distributors_otp_lookup/);
    expect(sql).toMatch(/staff_memberships_otp_lock/);
    expect(sql).toMatch(/staff_otp_membership/);
    expect(sql).toMatch(/distributor_status/);
    expect(sql).toMatch(/FOR UPDATE OF sm/);
    expect(sql).not.toMatch(/GRANT .*customers\.shopkeepers TO vproject_identity/);
    expect(sql).toMatch(/SET search_path = identity, customers, pg_temp/);
    expect(sql).toMatch(/set_config\('app\.shopkeeper_id'/);
    expect(sql).not.toMatch(/app\.is_platform/);
    expect(sql).not.toMatch(/SELECT INTO/);
  });
});

describe('0007_s11b4b_pending_denies_purge.sql', () => {
  const sql = readFileSync(join(dbDir, 'migrations/0007_s11b4b_pending_denies_purge.sql'), 'utf8');

  it('grants DELETE on pending_session_denies to identity only', () => {
    expect(sql).toMatch(
      /GRANT DELETE ON TABLE identity\.pending_session_denies TO vproject_identity/,
    );
    expect(sql).not.toMatch(/GRANT .*pending_session_denies TO vproject_app/);
    expect(sql).not.toMatch(/GRANT SELECT, INSERT, UPDATE, DELETE/);
  });
});

describe('0012_s11b7_b27_profile_update.sql', () => {
  const sql = readFileSync(join(dbDir, 'migrations/0012_s11b7_b27_profile_update.sql'), 'utf8');

  it('grants column-level UPDATE on name only and keeps status/INSERT/DELETE out of reach', () => {
    expect(sql).toMatch(/GRANT UPDATE \(name\) ON TABLE tenancy\.distributors TO vproject_app/);
    expect(sql).not.toMatch(/GRANT UPDATE ON TABLE tenancy\.distributors TO vproject_app/);
    expect(sql).not.toMatch(/GRANT [^;]*\bINSERT\b[^;]*tenancy\.distributors TO vproject_app/);
    expect(sql).not.toMatch(/GRANT [^;]*\bDELETE\b[^;]*tenancy\.distributors TO vproject_app/);
    expect(sql).toMatch(/CREATE POLICY distributors_update_own ON tenancy\.distributors/);
    expect(sql).toMatch(/app\.distributor_id/);
    expect(sql).not.toMatch(/GRANT SELECT, INSERT, UPDATE, DELETE/);
  });
});

describe('0017_s12_a8_shopkeeper_name.sql', () => {
  const sql = readFileSync(join(dbDir, 'migrations/0017_s12_a8_shopkeeper_name.sql'), 'utf8');

  it('adds the nullable name column and only that column to the app role grant', () => {
    expect(sql).toMatch(/ALTER TABLE customers\.shopkeepers ADD COLUMN name text/);
    expect(sql).toMatch(/GRANT UPDATE \(name\) ON customers\.shopkeepers TO vproject_app/);
    expect(sql).not.toMatch(/GRANT UPDATE ON customers\.shopkeepers/);
    expect(sql).not.toMatch(/GRANT [^;]*\b(INSERT|DELETE)\b[^;]*customers\.shopkeepers/);
    // The policy itself is 0002's `shopkeepers_tenant`; this slice must not widen it.
    expect(sql).not.toMatch(/CREATE POLICY/);
  });
});

describe('0018_s12_a9_a10_addresses.sql', () => {
  const sql = readFileSync(join(dbDir, 'migrations/0018_s12_a9_a10_addresses.sql'), 'utf8');

  it('creates a FORCE-RLS address book scoped to the owning shop', () => {
    expect(sql).toMatch(/CREATE TABLE customers\.addresses/);
    expect(sql).toMatch(/shopkeeper_id uuid NOT NULL REFERENCES customers\.shopkeepers\(id\)/);
    expect(sql).toMatch(/ALTER TABLE customers\.addresses FORCE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/CREATE POLICY addresses_tenant ON customers\.addresses/);
    expect(sql).toMatch(/shopkeeper_id = NULLIF\(current_setting\('app\.shopkeeper_id'/);
    expect(sql).toMatch(/addresses_shopkeeper_created_idx/);
  });

  it('grants SELECT/INSERT only and the default pointer, never UPDATE/DELETE', () => {
    expect(sql).toMatch(/GRANT SELECT, INSERT ON customers\.addresses TO vproject_app/);
    expect(sql).toMatch(
      /GRANT UPDATE \(default_address_id\) ON customers\.shopkeepers TO vproject_app/,
    );
    expect(sql).not.toMatch(/GRANT [^;]*UPDATE[^;]*customers\.addresses[^;]*vproject_app/);
    expect(sql).not.toMatch(/GRANT [^;]*DELETE[^;]*customers\.addresses/);
    expect(sql).not.toMatch(/GRANT UPDATE ON customers\.shopkeepers/);
    expect(sql).toMatch(/ADD COLUMN default_address_id uuid REFERENCES customers\.addresses/);
  });
});

describe('0019_s12_a11_a13_addresses_edit_delete.sql', () => {
  const sql = readFileSync(
    join(dbDir, 'migrations/0019_s12_a11_a13_addresses_edit_delete.sql'),
    'utf8',
  );

  it('adds the soft-delete column and only the address columns to the app role grant', () => {
    expect(sql).toMatch(
      /ALTER TABLE customers\.addresses ADD COLUMN deleted_at timestamp with time zone/,
    );
    expect(sql).toMatch(
      /GRANT UPDATE \([^)]*deleted_at[^)]*\)\s*ON customers\.addresses TO vproject_app/,
    );
    expect(sql).not.toMatch(/GRANT UPDATE ON customers\.addresses/);
    // The owner and the immutable columns stay out of the grant.
    expect(sql).not.toMatch(
      /GRANT [^;]*\b(id|shopkeeper_id|created_at)\b\s*,?[^;]*ON customers\.addresses/,
    );
    expect(sql).not.toMatch(/GRANT [^;]*DELETE[^;]*customers\.addresses/);
    // 0018's `addresses_tenant` already covers UPDATE; this slice must not add or widen a policy.
    expect(sql).not.toMatch(/CREATE POLICY|ALTER POLICY|DROP POLICY/);
  });
});

describe('0020_s12_a16_primary_distributor.sql', () => {
  const sql = readFileSync(join(dbDir, 'migrations/0020_s12_a16_primary_distributor.sql'), 'utf8');

  it('adds the shopkeeper read scope on active distributors and no new grant', () => {
    expect(sql).toMatch(/CREATE POLICY distributors_shopkeeper_read ON tenancy\.distributors/);
    expect(sql).toMatch(/FOR SELECT/);
    expect(sql).toMatch(/status = 'active'/);
    expect(sql).toMatch(/app\.shopkeeper_id/);
    // A16's write already has 0016's column grant and 0002's own-row policy: nothing to widen.
    expect(sql).not.toMatch(/GRANT/);
    expect(sql).not.toMatch(/ALTER TABLE|CREATE TABLE/);
  });
});

describe('0010_s11b6_demo_login.sql', () => {
  const sql = readFileSync(join(dbDir, 'migrations/0010_s11b6_demo_login.sql'), 'utf8');

  it('adds is_demo, keeps FORCE RLS, and does not grant the table to the app role', () => {
    expect(sql).toMatch(/ADD COLUMN is_demo boolean NOT NULL DEFAULT false/);
    expect(sql).toMatch(/FORCE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/REVOKE ALL ON TABLE identity\.accounts FROM vproject_app/);
    expect(sql).toMatch(/a\.is_demo = false/);
    expect(sql).toMatch(/lookup_demo_account/);
    expect(sql).not.toMatch(/GRANT .*identity\.accounts TO vproject_app/);
  });
});

describe('0029_b68_b70_admin_delivery_confirmation.sql', () => {
  const sql = readFileSync(
    join(dbDir, 'migrations/0029_b68_b70_admin_delivery_confirmation.sql'),
    'utf8',
  );
  /** Everything outside the `DO $tag$ ... $tag$;` role guard. */
  const outsideRoleGuard = sql.replace(/DO \$(\w+)\$[\s\S]*?\$\1\$;/g, '');

  it('applies on a role-less cluster: every role reference sits inside a pg_roles guard', () => {
    // Regression pin: `db:migrate` without --apply-roles (and the health suite's no-roles opt-out)
    // must apply this file. An unguarded `TO vproject_app` fails with 42704 get_role_oid.
    expect(sql).toMatch(/IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app'\) THEN/);
    expect(outsideRoleGuard).not.toMatch(/vproject_/);
  });

  it('adds the four decision-actor columns and the tenant queue index', () => {
    expect(sql).toMatch(/ADD COLUMN "confirmed_by" uuid/);
    expect(sql).toMatch(/ADD COLUMN "confirmed_by_name" text/);
    expect(sql).toMatch(/ADD COLUMN "rejected_by" uuid/);
    expect(sql).toMatch(/ADD COLUMN "rejected_by_name" text/);
    expect(sql).toMatch(/CREATE INDEX "assignments_distributor_idx"/);
    // No new table, and the code/attempts columns from 0027 are not redefined here.
    expect(sql).not.toMatch(/CREATE TABLE|DROP TABLE|DROP COLUMN/);
  });

  it('lets staff see their own tenant queue without widening the driver branch', () => {
    expect(sql).toMatch(/CREATE POLICY assignments_staff_tenant ON "delivery"\."assignments"/);
    expect(sql).toMatch(/current_setting\('app\.subject_type', true\) = 'staff'/);
    expect(sql).toMatch(
      /distributor_id = NULLIF\(current_setting\('app\.distributor_id', true\), ''\)::uuid/,
    );
    // Permissive (the default): it ORs with 0026's driver policy instead of replacing it.
    expect(sql).not.toMatch(/assignments_staff_tenant[\s\S]{0,200}AS RESTRICTIVE/);
    expect(sql).not.toMatch(/ALTER POLICY assignments_tenant|DROP POLICY assignments_tenant/);
  });

  it('carries the driver-never-decides invariant in a RESTRICTIVE UPDATE policy', () => {
    const policy = /CREATE POLICY assignments_driver_no_decision[\s\S]*?\)\$p\$;/.exec(sql)?.[0];
    expect(policy).toBeDefined();
    expect(policy).toMatch(/AS RESTRICTIVE/);
    expect(policy).toMatch(/FOR UPDATE/);
    expect(policy).toMatch(/TO vproject_app/);
    expect(policy).toMatch(/status NOT IN \('confirmed', 'rejected'\)/);
    for (const column of [
      'confirmed_at',
      'rejected_at',
      'rejection_reason',
      'confirmed_by',
      'confirmed_by_name',
      'rejected_by',
      'rejected_by_name',
    ]) {
      expect(policy).toContain(`${column} IS NULL`);
    }
    // Staff and platform pass through; an unset GUC yields NULL, so the write fails closed.
    expect(policy).toMatch(/current_setting\('app\.subject_type', true\) IN \('staff', 'system'\)/);
    expect(policy).not.toMatch(/current_setting\('app\.subject_type', true\) = 'driver'\s*\)/);
  });

  it('restricts every order UPDATE to staff/platform, not just the delivered transition', () => {
    const policy = /CREATE POLICY orders_staff_update[\s\S]*?\)\$p\$;/.exec(sql)?.[0];
    expect(policy).toBeDefined();
    expect(policy).toMatch(/AS RESTRICTIVE/);
    expect(policy).toMatch(/FOR UPDATE/);
    expect(policy).toMatch(/current_setting\('app\.subject_type', true\) = 'staff'/);
    expect(policy).toMatch(/current_setting\('app\.is_platform', true\) = 'true'/);
    expect(policy).not.toMatch(/driver/);
  });

  it('grants only the decision columns and orders.status: no INSERT/DELETE, no reassignment', () => {
    expect(sql).toMatch(
      /GRANT UPDATE \(confirmed_at, rejected_at, rejection_reason, confirmed_by, confirmed_by_name, rejected_by, rejected_by_name\)\s*ON TABLE delivery\.assignments TO vproject_app/,
    );
    expect(sql).toMatch(/GRANT UPDATE \(status\) ON TABLE ordering\.orders TO vproject_app/);
    expect(sql).not.toMatch(/GRANT UPDATE ON TABLE/);
    expect(sql).not.toMatch(/GRANT [^;]*\b(INSERT|DELETE|SELECT|TRUNCATE)\b[^;]*TO vproject_app/);
    // Reassignment (B10/B66), the customer's code and the tenant key stay out of reach.
    expect(sql).not.toMatch(
      /GRANT UPDATE \([^)]*\b(sequence|driver_id|verification_code|distributor_id|order_id)\b/,
    );
    expect(sql).not.toMatch(/closed_reason/);
  });

  it('binds the B69/B70 idempotency prefixes to the acting staff subject', () => {
    expect(sql).toMatch(
      /CREATE POLICY idempotency_keys_delivery_admin ON platform\.idempotency_keys/,
    );
    expect(sql).toMatch(/scope LIKE 'B69:%' OR scope LIKE 'B70:%'/);
    expect(sql).toMatch(/subject_id = NULLIF\(current_setting\('app\.subject_id', true\), ''\)/);
    expect(sql).toMatch(/current_setting\('app\.subject_type', true\) = 'staff'/);
    // It only adds the two reviewed prefixes; 0023's containment policy is left alone.
    expect(sql).not.toMatch(/DROP POLICY IF EXISTS idempotency_keys_app/);
    expect(sql).not.toMatch(/ALTER POLICY idempotency_keys_app/);
  });
});

describe('0031_b9_b10_b61_b67_b81_drivers_delivery.sql', () => {
  const sql = readFileSync(
    join(dbDir, 'migrations/0031_b9_b10_b61_b67_b81_drivers_delivery.sql'),
    'utf8',
  );

  it('keeps role-scoped DDL inside pg_roles guards so role-less db:migrate still applies', () => {
    expect(sql).toMatch(/IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'vproject_migrator'\)/);
    expect(sql).toMatch(/IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app'\)/);
  });

  it('adds driver profile columns, order cancel_reason, admin_cancelled check, and active index', () => {
    expect(sql).toMatch(/ALTER TABLE "identity"\."driver_credentials" ADD COLUMN "name" text/);
    expect(sql).toMatch(/ALTER TABLE "ordering"\."orders" ADD COLUMN "cancel_reason" text/);
    expect(sql).toMatch(/'order_cancelled', 'reassigned', 'unassigned', 'admin_cancelled'/);
    expect(sql).toMatch(/CREATE UNIQUE INDEX "assignments_active_order_unique"/);
  });

  it('keeps verification_code ungranted and guards routing/code helpers for staff only', () => {
    expect(sql).not.toMatch(/GRANT UPDATE \([^)]*\bverification_code\b/);
    expect(sql).not.toMatch(/GRANT UPDATE \([^)]*\bdriver_id\b/);
    expect(sql).not.toMatch(/GRANT UPDATE \([^)]*\bdistributor_id\b/);
    expect(sql).not.toMatch(/GRANT [^;]*\bDELETE\b[^;]*TO vproject_app/);
    expect(sql).toMatch(/CREATE POLICY assignments_staff_insert ON "delivery"\."assignments"/);
    expect(sql).toMatch(/AS RESTRICTIVE[\s\S]*FOR INSERT[\s\S]*TO vproject_app/);
    expect(sql).toMatch(/CREATE TRIGGER assignments_guard_staff_write/);
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION delivery\.ensure_verification_code\(uuid, text\) FROM PUBLIC/,
    );
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION delivery\.revoke_verification_code\(uuid\) FROM PUBLIC/,
    );
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION delivery\.ensure_verification_code\(uuid, text\) TO vproject_app/,
    );
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION delivery\.revoke_verification_code\(uuid\) TO vproject_app/,
    );
  });

  it('binds B9/B10/B67/B81 idempotency prefixes to the acting staff subject', () => {
    expect(sql).toMatch(
      /CREATE POLICY idempotency_keys_delivery_ops ON platform\.idempotency_keys/,
    );
    expect(sql).toMatch(
      /scope LIKE 'B9:%' OR scope LIKE 'B10:%' OR scope LIKE 'B67:%' OR scope LIKE 'B81:%'/,
    );
  });
});

describe('0032_p2_a19_catalog.sql', () => {
  const sql = readFileSync(join(dbDir, 'migrations/0032_p2_a19_catalog.sql'), 'utf8');
  const outsideRoleGuard = sql.replace(/DO \$(\w+)\$[\s\S]*?\$\1\$;/g, '');

  it('guards role references so role-less db:migrate still applies', () => {
    expect(sql).toMatch(/IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'vproject_migrator'\)/);
    expect(sql).toMatch(/IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app'\)/);
    expect(outsideRoleGuard).not.toMatch(/vproject_/);
  });

  it('enables and forces RLS, grants SELECT only to vproject_app, and revokes PUBLIC', () => {
    expect(sql).toMatch(/ALTER TABLE catalog\.categories ENABLE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/ALTER TABLE catalog\.categories FORCE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/ALTER TABLE catalog\.distributor_products ENABLE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/ALTER TABLE catalog\.distributor_products FORCE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/GRANT SELECT ON TABLE[\s\S]*catalog\.categories[\s\S]*TO vproject_app/);
    expect(sql).not.toMatch(/GRANT [^;]*\b(INSERT|UPDATE|DELETE|TRUNCATE)\b[^;]*TO vproject_app/);
    expect(sql).toMatch(/REVOKE ALL ON TABLE catalog\.categories FROM PUBLIC/);
    expect(sql).toMatch(/REVOKE ALL ON TABLE catalog\.distributor_products FROM PUBLIC/);
  });
});

describe('0033_p3_a31_orders_owner_read.sql', () => {
  const sql = readFileSync(join(dbDir, 'migrations/0033_p3_a31_orders_owner_read.sql'), 'utf8');

  it('adds shopkeeper_id, snapshots, awaiting_payment check, and SELECT-only text-compare RLS without widening grants or orders_tenant', () => {
    expect(sql).toMatch(
      /ADD COLUMN "shopkeeper_id" uuid NULL REFERENCES "customers"\."shopkeepers"\("id"\)/,
    );
    expect(sql).toMatch(/ADD CONSTRAINT "orders_total_consistency_check"/);
    expect(sql).toMatch(
      /'awaiting_payment', 'pending', 'confirmed', 'packing', 'shipped', 'delivered', 'cancelled'/,
    );
    expect(sql).toMatch(
      /CREATE POLICY orders_shopkeeper_read ON "ordering"\."orders"\s+FOR SELECT/,
    );
    expect(sql).toMatch(
      /CREATE POLICY order_items_shopkeeper_read ON "ordering"\."order_items"\s+FOR SELECT/,
    );
    expect(sql).not.toMatch(/current_setting\([^)]+\)[^;\n]*::uuid/i);
    expect(sql).not.toMatch(/\b(GRANT|orders_tenant|order_items_tenant)\b/i);
    expect(sql).not.toMatch(/vproject_/);
  });
});

describe('0034_p3_a37_wallet_read.sql', () => {
  const sql = readFileSync(join(dbDir, 'migrations/0034_p3_a37_wallet_read.sql'), 'utf8');
  const outsideRoleGuard = sql.replace(/DO \$(\w+)\$[\s\S]*?\$\1\$;/g, '');

  it('guards roles, grants SELECT only to vproject_app, revokes PUBLIC, and enables FORCE RLS', () => {
    expect(sql).toMatch(/IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'vproject_migrator'\)/);
    expect(sql).toMatch(/IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app'\)/);
    expect(outsideRoleGuard).not.toMatch(/vproject_/);
    expect(sql).toMatch(/ALTER TABLE payment\.wallet_accounts ENABLE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/ALTER TABLE payment\.wallet_accounts FORCE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/ALTER TABLE payment\.wallet_ledger ENABLE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/ALTER TABLE payment\.wallet_ledger FORCE ROW LEVEL SECURITY/);
    expect(sql).toMatch(
      /GRANT SELECT ON TABLE[\s\S]*payment\.wallet_accounts[\s\S]*payment\.wallet_ledger[\s\S]*TO vproject_app/,
    );
    expect(sql).not.toMatch(/GRANT [^;]*\b(INSERT|UPDATE|DELETE|TRUNCATE|EXECUTE)\b/i);
    expect(sql).toMatch(/REVOKE ALL ON TABLE payment\.wallet_accounts FROM PUBLIC/);
    expect(sql).toMatch(/REVOKE ALL ON TABLE payment\.wallet_ledger FROM PUBLIC/);
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION payment\.wallet_ledger_append_only\(\) FROM PUBLIC/,
    );
  });

  it('uses SELECT-only text-compare RLS without platform/distributor/uuid-cast and enforces append-only triggers for all roles', () => {
    expect(sql).toMatch(
      /CREATE POLICY wallet_accounts_shopkeeper_read ON payment\.wallet_accounts\s+FOR SELECT/,
    );
    expect(sql).toMatch(
      /CREATE POLICY wallet_ledger_shopkeeper_read ON payment\.wallet_ledger\s+FOR SELECT/,
    );
    expect(sql).not.toMatch(/current_setting\([^)]+\)[^;\n]*::uuid/i);
    expect(sql).not.toMatch(/app\.(is_platform|distributor_id)|payments_tenant/i);
    expect(sql).toMatch(/SECURITY INVOKER[\s\S]*SET search_path = pg_catalog/);
    expect(sql).not.toMatch(/current_user\s*<>/i);
    expect(sql).toMatch(
      /CREATE TRIGGER wallet_ledger_no_update_delete\s+BEFORE UPDATE OR DELETE ON payment\.wallet_ledger/,
    );
    expect(sql).toMatch(
      /CREATE TRIGGER wallet_ledger_no_truncate\s+BEFORE TRUNCATE ON payment\.wallet_ledger/,
    );
    expect(sql).toMatch(/ADD CONSTRAINT wallet_accounts_balance_safe_check/);
    expect(sql).toMatch(/ADD CONSTRAINT wallet_ledger_amount_safe_check/);
    expect(sql).toMatch(/ADD CONSTRAINT wallet_ledger_amount_sign_check/);
    expect(sql).toMatch(
      /COMMENT ON COLUMN payment\.wallet_accounts\.balance IS 'Whole Toman \(DL-04\), never negative; cache of the sum of wallet_ledger\.amount\.'/,
    );
    expect(sql).toMatch(
      /COMMENT ON COLUMN payment\.wallet_ledger\.amount IS 'Whole Toman \(DL-04\), signed: credit positive, debit negative\.'/,
    );
  });
});
