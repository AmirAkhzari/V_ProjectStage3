# Deploying the backend to a hosted Postgres (Neon) + Redis (Upstash)

Status: the B68/B69/B70 delivery-decision slice is merged, but it is **not live** until the steps
below are done. Everything marked _verified_ was executed against a real PostgreSQL 16 with the
`vproject_*` roles, not inferred from reading code.

## Three corrections to the obvious plan

These are the traps. Each one is enforced by code, so working around them is not an option.

**1. `db:migrate --apply-roles` can never target Neon.** `assertLocalRolesTarget`
(`src/platform/db/localRoles.ts`) throws when `NODE_ENV=production`, and throws again when the host
is not loopback/Testcontainers. It is a deliberate AppSec guard: `roles.sql` is local-only and
injects LOGIN passwords at runtime. So the roles must be created by an owner-run script —
`db/production-bootstrap.sql`, added for exactly this purpose.

**2. Production migrations must connect as `vproject_migrator`.** `runMigrations` runs
`SELECT current_user` and throws `production migrate must connect as vproject_migrator` otherwise.
The Neon **owner** connection string is therefore rejected; "migrator or owner" is not a choice.

**3. Migrations alone do not grant schema `USAGE`.** Only `db/local-grants.sql` grants the broad
schema `USAGE`, and it is applied solely with `--apply-roles`, i.e. never in production.
_Verified:_ after a clean production-shaped migration, `vproject_app` had `USAGE` on
`customers, delivery, notification, ordering, platform, tenancy` but **not** on
`catalog, marketing, membership, payment, reporting`. The shop-access read
(`SHOP_ACCESS_SELECT`, `src/modules/tenancy/application/shopAccess.ts`) then failed as
`vproject_app`:

```
ERROR:  permission denied for schema membership
```

After the bootstrap grants, the same query succeeds. CI cannot catch this because the test harness
always applies `local-grants.sql`.

## Step 0 — migrator membership (PB-3, before Step 1)

The owner must be able to `SET ROLE vproject_migrator`: the bootstrap's `ALTER SCHEMA public OWNER TO
vproject_migrator` needs it. Run this once, as the owner, before Step 1:

```sql
GRANT vproject_migrator TO <owner role> WITH INHERIT FALSE, SET TRUE;
```

Check it. The query must return `t`:

```sql
SELECT EXISTS (
  SELECT 1 FROM pg_auth_members m
   WHERE m.member = '<owner role>'::regrole AND m.roleid = 'vproject_migrator'::regrole
     AND m.inherit_option = false AND m.set_option = true
) AS membership_ok;
```

PostgreSQL also adds a membership row for the role that created `vproject_migrator`, with `admin_option = t`
and `set_option = f`. That row is expected. Only the row above lets the owner `SET ROLE`.

Keep the membership; do not revoke it afterwards. Do not add `WITH ADMIN OPTION`. The owner can grant the role
because the bootstrap block creates it as the owner, which gives the owner ADMIN OPTION on it.

- `vproject_migrator` must exist before this grant. On a new database, the `DO $roles$` block at the top of
  `db/production-bootstrap.sql` creates it. Run that block first, then this grant, then the rest of Step 1.
  The grant cannot come before role creation.
- **Never grant `vproject_migrator`, `vproject_app`, `vproject_worker` or `vproject_identity` with a plain
  `GRANT`.** A plain GRANT gives `INHERIT`, so the owner would inherit the migrator's privileges and could
  read migrator-owned tables without `SET ROLE`. Use the form above.
- Before production, do a dry run on a Neon branch as the real owner (Steps 0 to 2). The repo tests use a
  superuser stand-in, so they do not prove the owner-side grants.

## Step 1 — owner bootstrap (before migrating)

Connect as the Neon **owner** and run `db/production-bootstrap.sql`. It is idempotent and contains
no passwords. Then set one password per role from your secret manager:

```sql
ALTER ROLE vproject_app      LOGIN PASSWORD '<secret>';
ALTER ROLE vproject_identity LOGIN PASSWORD '<secret>';
ALTER ROLE vproject_worker   LOGIN PASSWORD '<secret>';
ALTER ROLE vproject_migrator LOGIN PASSWORD '<secret>';
```

Use a different password for each role, never the owner's. Generate them with
`openssl rand -base64 48`.

The script also transfers `public` to `vproject_migrator`. _Verified:_ without that, `0001` fails
with `permission denied for schema public` when run as the migrator.

## Step 2 — migrate

GitHub configuration. Create it yourself; the agent creates no environments or secrets.

- Environment **`production-plan`**: deployment branch policy `main` only. Environment secret
  `MIGRATION_PLAN_DATABASE_URL` (the read-only `vproject_plan` role, unpooled, `sslmode=require`). It is
  not a repo secret. Used by `plan` and `verify`.
- Environment **`production`**: required reviewers. Environment secret `MIGRATION_DATABASE_URL` (the
  `vproject_migrator` role). Used by `apply` only.
- Repo variable `MR1_CLOSED`: must be `true` before `apply` runs (MR-1 hard gate; `plan` does not need it).
- Committed file `backend/db/APPLY_ENABLED`: `apply` fails unless it exists in the checked-out commit. This
  change does not add it. Only the PR that closes the last C2/C3 item adds it.

Provision `vproject_plan` as the database OWNER (the Neon owner is not a superuser; it has CREATEROLE). Order matters:

1. Before the first migration, create the role and its connect right. No password in SQL:

   ```sql
   CREATE ROLE vproject_plan LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
   GRANT CONNECT ON DATABASE <db> TO vproject_plan;
   ```

   Set the password without it entering SQL or your shell history: in `psql`, run `\password vproject_plan`
   and type it at the prompt; or, in the Neon console, reset the role's password. Copy the resulting URL into
   the `production-plan` environment secret.

2. After the first `db:migrate`, the `drizzle` schema and its bookkeeping table exist. The migrator owns them.
   The owner runs the grants through the membership from Step 0, with `SET ROLE`:

   ```sql
   SET ROLE vproject_migrator;
   GRANT USAGE ON SCHEMA drizzle TO vproject_plan;
   GRANT SELECT ON drizzle.__drizzle_migrations TO vproject_plan;
   RESET ROLE;
   ```

   This is the only grant the security golden allows beyond the fixture. The plan role reads no other data, and
   has no BYPASSRLS. `plan` refuses it otherwise. Run step 2 right after the first `db:migrate`. Between that migrate and this grant, `plan` fails with permission denied on the bookkeeping table: fail closed, not a silent pass.

The workflow is `.github/workflows/db-migrate.yml`. `backend/docs/db-migrate.workflow.yml` is a
byte-identical copy; a unit test fails the backend run if they differ. Run it manually, from `main`:

- `mode=plan`: the `plan` job only. Read-only. Production requires the URL user, `session_user` and `current_user`
  to all be `vproject_plan`, and refuses any URL with an `options` parameter (it can set role and other session state). Lists pending migrations, refuses any role that can write, read
  data or hold another role, and runs the MR-1 preflight (role invariants, transitive membership, bypass refusal).
  It fails closed on the journal: an unknown or malformed applied hash, a gap (a migration skipped while a later one
  is applied, the 0015 case), or an applied set that is not a prefix of the repo journal.
- `mode=apply`, `confirm=apply-production`, `backup_ref=<Neon branch or snapshot id>`: `plan` and `gate` (no
  secrets, no environment: `APPLY_ENABLED`, `MR1_CLOSED`, `confirm` and `backup_ref` are checked here, so the
  production approval prompt appears only after they pass), then `apply` (MR-1 preflight with the migrator role,
  logged to the step summary with the `MR1_CLOSED` value; then `db:migrate`), then `verify`. `verify` runs the plan with
  `--fail-if-pending` (any migration still pending fails it) and the security golden check (policies, grants,
  triggers and the guard function must match `tests/fixtures/security-golden-0024.json`; drift fails the run).
  `db:migrate` sets `lock_timeout` to 5 seconds.

Locally, with the read-only role:

```bash
cd backend
MIGRATION_PLAN_DATABASE_URL='postgresql://vproject_plan:…@…/db?sslmode=require' \
  NODE_ENV=production pnpm db:plan
```

## db-migrate rollback

Migrations are forward-only (no down migrations), so the rollback point is the backup.

1. **Stop.** Do not re-run `apply`. Check that no db-migrate run is still in progress.
2. **Find the backup.** Read `backup_ref` from the failed run's step summary.
3. **Decide.** Restoring discards every write made after `backup_ref`, including orders and deliveries.
   That is an incident decision: record who approved it.
4. **Restore.** In the Neon console, restore the production branch from `backup_ref`, or branch from it
   and repoint the migration and runtime URLs at the new host.
5. **Verify.** Run `mode=plan`. The rolled-back migrations must show as `PENDING`. Run `pnpm db:golden`
   with the plan URL; it must report no drift.
6. **Re-check.** `GET /health` and `GET /ready` return 200. Record the incident and `backup_ref`.

## Step 3 — re-run the bootstrap (after migrating)

Run `db/production-bootstrap.sql` again as the owner. The schemas now exist, so the `USAGE` and
ownership grants apply. This is what closes correction 3. `identity` is deliberately granted only
to `vproject_identity` — _verified_ the app role still has no `USAGE` on it afterwards.

The pre-flight prints `vproject_app USAGE: all application schemas granted` when this is done.

## Step 4 — backend env vars (Vercel → backend project)

The Neon/Upstash integrations inject their own key names, which are **not** the names this app
reads. _Verified_ by running `loadApiConfig` against the injected key shape:

```
DATABASE_URL_APP:      expected string, received undefined
DATABASE_URL_IDENTITY: expected string, received undefined
DATABASE_URL:          must not be set on this process in production
TRUST_PROXY_HOPS:      must be set explicitly in production
AUDIT_HASH_KEY:        must be set explicitly in production
OTP_HMAC_KEY:          must be set explicitly in production
SMS_LIVE_SEND / SMS_BUDGET_HOUR / SMS_BUDGET_DAY / SMS_PROVIDER
```

| Action              | Variable                                            | Value                                                     |
| ------------------- | --------------------------------------------------- | --------------------------------------------------------- |
| **Remove / unlink** | `DATABASE_URL`                                      | `API_FORBIDDEN_URLS` (AppSec N-1) refuses to boot with it |
| Add                 | `DATABASE_URL_APP`                                  | `vproject_app` URL, `sslmode=require`                     |
| Add                 | `DATABASE_URL_IDENTITY`                             | `vproject_identity` URL, `sslmode=require`                |
| Add                 | `TRUST_PROXY_HOPS`                                  | `1` (Vercel is one proxy hop)                             |
| Add                 | `AUDIT_HASH_KEY`                                    | random, ≥ 32 bytes                                        |
| Add                 | `OTP_HMAC_KEY`                                      | random, ≥ 32 bytes                                        |
| Add                 | `DEPLOY_ENV`                                        | `production`                                              |
| Add                 | `SMS_PROVIDER`                                      | `kavenegar`                                               |
| Add                 | `KAVENEGAR_API_KEY`                                 | your live key (not a placeholder)                         |
| Add                 | `KAVENEGAR_TEMPLATE`                                | e.g. `vproject-otp`                                       |
| Add                 | `SMS_LIVE_SEND`                                     | `false` — **keep OFF**; live send stays disabled (PM-8)   |
| Add                 | `SMS_BUDGET_HOUR`, `SMS_BUDGET_DAY`                 | integers; no unlimited default                            |
| Keep                | `REDIS_URL`                                         | already correct; must be `rediss://` in production        |
| Add                 | `JWT_ISS`, `JWT_EDDSA_ACTIVE_KID`, `JWT_EDDSA_JWKS` | see below                                                 |

`DATABASE_URL_UNPOOLED`, `PG*`, `POSTGRES_*`, `KV_*` are unused by the app and harmless.
Never put `MIGRATION_DATABASE_URL` or `DATABASE_URL_WORKER` on the API project — both are forbidden.

### Already set on the backend production target

These five are written and verified present (production only, no preview/development):

| Variable               | Value                              | Type      |
| ---------------------- | ---------------------------------- | --------- |
| `TRUST_PROXY_HOPS`     | `1`                                | plain     |
| `DEPLOY_ENV`           | `production`                       | plain     |
| `OPENAPI_DOCS_ENABLED` | `false`                            | plain     |
| `AUDIT_HASH_KEY`       | 48 random bytes, base64 (64 chars) | sensitive |
| `OTP_HMAC_KEY`         | 48 random bytes, base64 (64 chars) | sensitive |

The two keys are `visibility: secret` in Vercel, so they cannot be read back — record them in your
own secret manager if you need them elsewhere. **Rotating either one is not free:**
`AUDIT_HASH_KEY` changes the keyed hash of identifiers already written to `platform.audit_log`, so
old rows stop correlating with new ones; `OTP_HMAC_KEY` is the OTP pepper, so codes issued before
the rotation stop verifying. Rotate deliberately, not routinely.

Still missing, and the reason the API cannot boot yet: `DATABASE_URL_APP`, `DATABASE_URL_IDENTITY`,
the SMS set (`SMS_PROVIDER`, `KAVENEGAR_API_KEY`, `KAVENEGAR_TEMPLATE`, `SMS_LIVE_SEND`,
`SMS_BUDGET_HOUR`, `SMS_BUDGET_DAY`), and the `JWT_*` trio. The SMS budgets are a spend decision and
`KAVENEGAR_API_KEY` is yours, so neither was set automatically. **`SMS_LIVE_SEND` stays `false`**: live
SMS is off until Amir decides otherwise (PM-8). Do not set it to `true` as part of a deploy.

### Removing `DATABASE_URL` must be done at the integration

Deleting the variable alone does not stick: the Neon integration re-creates it on every re-sync,
with a **new** variable id each time (observed twice within a few minutes). Unlink `DATABASE_URL`
in the Neon integration's configuration for this project so it is never pushed again.

**JWT keys.** `readJwtEnv` (`src/platform/auth/eddsa.ts`) requires `JWT_ISS`,
`JWT_EDDSA_ACTIVE_KID` and `JWT_EDDSA_JWKS`. They are _not_ in `apiConfigSchema`, so config
validation passes without them and token issuance/verification fails later. The active `kid` must
have a **private** part in the JWKS (`createJwtFromEnv` fails at boot otherwise).

**SMS is mandatory.** `NODE_ENV=production` rejects the `fake` provider even with
`DEPLOY_ENV=staging`, so there is no SMS-free production boot. _Verified:_ the full shape above
returns `BOOT OK` from `loadApiConfig`.

**Pooled vs unpooled.** The app's pooled URL is fine: `withTenant` uses
`set_config(name, value, true)` (= `SET LOCAL`) inside `BEGIN`/`COMMIT`, which is safe behind a
transaction-mode pooler. Migrations use the unpooled URL.

## Step 5 — admin frontend

On the admin Vercel project set `VITE_API_MODE=http` and `VITE_API_BASE_URL` to the backend's
public `/v1` base. Without `VITE_API_MODE=http`, `src/services/client.ts` selects `mockApi` and none
of this is exercised. The default base is `http://localhost:8787/v1`, unreachable from a browser.

## Why the app role matters (not a formality)

0029 carries the "a driver never marks their own delivery delivered" invariant in policies scoped
**`TO vproject_app`**. _Verified_ on a scratch database: the same `UPDATE … SET status='confirmed'`
was **rejected** for the targeted role and **succeeded** for the table owner. Connecting the API as
the Neon owner therefore removes the invariant silently, with no error anywhere.

## Post-deploy checks

1. `GET /health` and `GET /ready` return 200.
2. The pre-flight reports `0 pending` and all schema grants present.
3. B68 lists the tenant queue; B69 confirms and moves the order to `delivered`; B70 rejects and
   leaves it `shipped`.
4. A driver token cannot reach a decided state — covered by
   `tests/integration/b68-b70-admin-delivery-decisions.test.ts` against real roles.

## Known gaps

- Preview/development environments have no Neon/Upstash vars (all are production-target), so
  previews stay unwired until that is decided.
- `catalog`, `marketing`, `reporting` get `USAGE` from the bootstrap to match `local-grants.sql`,
  but no migration grants them. If a future slice needs them, add the grant to a migration rather
  than relying on the bootstrap alone.
