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

## Step 0 — membership of the owner in the migrator (C2R-2, PB-1)

The owner must be able to `SET ROLE vproject_migrator` for the bootstrap's migrator-owned statements. Step 0
is now **part of** `db/production-bootstrap.sql` (its step 2). The file runs

```sql
GRANT vproject_migrator TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
```

You do not run it by hand. The file's final assert then checks the result with exactly this query (the same text
the MR-1 preflight runs, `MEMBERSHIP_ALLOWED_SQL` in `src/platform/db/migrate.ts`). The check runs in **both
directions**: any row that grants a `vproject_*` role to someone, or grants anyone a `vproject_*` role, is refused
unless it matches the allowlist. It covers all five roles, `vproject_migrator`, `vproject_app`, `vproject_worker`,
`vproject_identity` and `vproject_plan`:

```sql
SELECT NOT EXISTS (SELECT 1 FROM pg_auth_members a
                       JOIN pg_roles r ON r.oid = a.roleid
                       JOIN pg_roles m ON m.oid = a.member
                       JOIN pg_roles g ON g.oid = a.grantor
                      WHERE (r.rolname = ANY(ARRAY['vproject_migrator', 'vproject_app', 'vproject_worker', 'vproject_identity', 'vproject_plan']) OR m.rolname = ANY(ARRAY['vproject_migrator', 'vproject_app', 'vproject_worker', 'vproject_identity', 'vproject_plan']))
                        AND NOT ((a.admin_option AND NOT a.inherit_option AND NOT a.set_option AND g.rolsuper AND r.rolname = ANY(ARRAY['vproject_migrator', 'vproject_app', 'vproject_worker', 'vproject_identity', 'vproject_plan']) AND NOT m.rolname = ANY(ARRAY['vproject_migrator', 'vproject_app', 'vproject_worker', 'vproject_identity', 'vproject_plan']) AND a.member = (SELECT datdba FROM pg_database WHERE datname = current_database())) OR (r.rolname = 'vproject_migrator' AND a.set_option AND NOT a.inherit_option AND NOT a.admin_option AND a.grantor = a.member AND NOT m.rolname = ANY(ARRAY['vproject_migrator', 'vproject_app', 'vproject_worker', 'vproject_identity', 'vproject_plan']) AND a.member = (SELECT datdba FROM pg_database WHERE datname = current_database()))))
         AND (SELECT count(*) FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.roleid
               WHERE r.rolname = 'vproject_migrator'
                 AND a.member = (SELECT datdba FROM pg_database WHERE datname = current_database())
                 AND a.grantor = a.member AND a.set_option AND NOT a.inherit_option AND NOT a.admin_option) = 1;
```

The allowlist accepts exactly two kinds of row. The owner's own SET-only row on `vproject_migrator`, granted by the
owner, with no INHERIT and no ADMIN OPTION (exactly one such row must exist). And the ADMIN-only row PostgreSQL records
for the role that created a `vproject_*` role, granted by a superuser, with no INHERIT and no SET. Any other member,
any INHERIT or SET on the ADMIN row, any row granted by another role, and any membership granted to a runtime role
is reported as `membership:`. The bootstrap also sets `createrole_self_grant` to empty for its session, so it adds no
self-grant of its own.

To remove a row, run this **as the grantor** (or as a superuser), naming the grantor exactly:

```sql
REVOKE vproject_migrator FROM <member> GRANTED BY <grantor>;
```

**Warning (N-38-3): the creator's ADMIN row is the grantor's own admin option. Do not revoke it.** The row
`vproject_migrator <- postgres` (ADMIN only) is the owner's admin option on the migrator, granted by a superuser. Revoking
it is not a cleanup step. A plain `REVOKE ... GRANTED BY postgres` fails with `dependent privileges exist`, because the
owner's own SET-only row depends on it. With `CASCADE` it removes **both** of the owner's migrator rows. The bootstrap
then cannot put the owner's SET-only row back: it fails with `membership:`. Verified on PostgreSQL 16.2.

**Restore (N-38-6), exact commands, run as a superuser, in this order.** Then re-run the bootstrap, and the Step 0 query:

```sql
GRANT vproject_migrator TO <owner> WITH ADMIN OPTION, INHERIT FALSE, SET FALSE;
GRANT vproject_migrator TO <owner> WITH INHERIT FALSE, SET TRUE GRANTED BY <owner>;
```

**The grantor must be able to CONNECT (N-38-6).** A grantor runs its own `REVOKE` on a connection to the database. The
bootstrap revokes PUBLIC CONNECT, so a grantor without CONNECT fails with `permission denied for database`. Before the
remedy, grant it, and revoke it afterwards:

```sql
GRANT CONNECT ON DATABASE <db> TO <grantor>;
-- run the REVOKE as <grantor>
REVOKE CONNECT ON DATABASE <db> FROM <grantor>;
```

**Worked example, all five vproject roles (N-38-6, illustrative, not run as a single rehearsal).** Suppose the Step 0
query finds one stray row per role. Each remedy is run by the grantor named in the row, after that grantor has CONNECT.
Nothing here is a new grant. Each `REVOKE` removes exactly one row. Check the row on the database before you run it:

| Role                | Stray row (member <- grantor)         | Remedy (run as the grantor)                                                 |
| ------------------- | ------------------------------------- | --------------------------------------------------------------------------- |
| `vproject_migrator` | `analytics <- postgres` (SET only)    | `REVOKE vproject_migrator FROM analytics GRANTED BY postgres;` (superuser)  |
| `vproject_app`      | `reporting <- <owner>` (ADMIN)        | `REVOKE vproject_app FROM reporting GRANTED BY <owner>;` (owner)            |
| `vproject_worker`   | `ops <- postgres` (INHERIT)           | `REVOKE vproject_worker FROM ops GRANTED BY postgres;` (superuser)          |
| `vproject_identity` | `legacy_svc <- postgres` (ADMIN only) | `REVOKE vproject_identity FROM legacy_svc GRANTED BY postgres;` (superuser) |
| `vproject_plan`     | `reporting <- postgres` (SET only)    | `REVOKE vproject_plan FROM reporting GRANTED BY postgres;` (superuser)      |

After the last remedy, run the Step 0 query and the bootstrap. Both must pass. Do not use the restore commands above to
"fix" a stray row: they only restore the owner's own two rows.

Then run the file again. Do not GRANT the migrator by hand. A plain `GRANT` gives `INHERIT`, which would let the
owner read migrator-owned tables without `SET ROLE`. The file itself is the only grant the owner makes.

- Never grant `vproject_migrator`, `vproject_app`, `vproject_worker` or `vproject_identity` with a plain `GRANT`.
- Grant **nothing** to the migrator or the runtime roles beyond Step 0 and what the bootstrap does itself.
  Any other grant is a finding. Remove it, and record it in the dry-run log below.

## Step 1 — owner bootstrap (before migrating)

Connect as the Neon **owner** (a non-superuser with CREATEROLE) and run the file as one transaction:

```bash
psql "<owner url>" -X -v ON_ERROR_STOP=1 -1 -f db/production-bootstrap.sql
```

`-X` ignores your `.psqlrc`, so no local setting can change the run. Record the exit code of every run (`echo $?`).

`db/production-bootstrap.sql` starts with `\set ON_ERROR_STOP on`. The file has its own `BEGIN` and `COMMIT`, so it is atomic with or without `-1`. Run it with `-1` or without: it is atomic either way, and the outcome is the same. With `-1`, psql prints two
harmless WARNINGs, `there is already a transaction in progress` (at the file's BEGIN) and `there is no transaction in
progress` (at its COMMIT). Its last statement before `COMMIT` is an assert that raises unless every role's attributes,
owners, USAGE grants (schema-wide, and PUBLIC on `public`), VALID UNTIL dates and database privileges are exactly as
intended, and unless Step 0's membership check holds. A failure exits non-zero with
`production bootstrap assert failed; nothing was committed: ...`, and commits nothing. The file is
idempotent: run it again after every change. The owner keeps its own access (the file revokes only from PUBLIC
and the four roles). Confirm that first with `SELECT 1` as the owner.

The file contains no passwords. Set one password per role **after** the bootstrap, with `\password` in psql, or
in the Neon console or API. Never type a password into a SQL statement, a shell command or a file, because it
ends up in shell history and in logs:

```text
psql "<owner url>"
\password vproject_app
\password vproject_identity
\password vproject_worker
\password vproject_migrator
```

The CI and production environment secrets (`MIGRATION_DATABASE_URL`, `MIGRATION_PLAN_DATABASE_URL`) hold the full
connection URL, password included, as GitHub stores secrets. PGPASSFILE is for local runs only (Step 1c).
Generate each password with `openssl rand -hex 32`, and use a different value for every role, never the owner's.

The file transfers `public` to `vproject_migrator`. _Verified:_ without that, `0001` fails with
`permission denied for schema public` when run as the migrator. Migrator-owned statements run under
`SET ROLE vproject_migrator`, so the owner never needs privileges it no longer has.

**Runtime timeouts (PB-6).** The file sets `statement_timeout` 15s (app and identity), 60s (worker), 15min
(migrator), with `lock_timeout` and `idle_in_transaction_session_timeout` as listed in
`RUNTIME_ROLE_SETTINGS`. The MR-1 preflight refuses a runtime role that lacks any of them. It also refuses any `pg_db_role_setting` row
with `setdatabase <> 0` on a runtime role (a per-database override the file cannot see), and any setting key outside
those three. Remove such a row as the owner or a superuser with `ALTER ROLE ... IN DATABASE ... RESET <key>`, then
re-run the file. The runtime
`statement_timeout` must stay **below** the Vercel function `maxDuration` for the API, so that the database
times out first and the request returns an error rather than being killed. The repo sets no `maxDuration`.
Check the value in the Vercel project before you deploy.

## Step 1b — Neon throwaway-branch dry run (PB-3)

Before production, rehearse on a Neon **throwaway branch**, connected as the real owner role:

1. Create a branch of production (no real credentials are copied; the owner logs in as usual).
2. Run `psql "<owner url>" -X -v ON_ERROR_STOP=1 -1 -f db/production-bootstrap.sql`. It must exit 0.
3. Run the plan (`pnpm db:plan`) with the read-only plan role. It must report the role preflight as passed.
4. Run the bootstrap a second time. It must exit 0 again (idempotent).
5. Record the result in the log below, then delete the branch.

Negative check, once on the branch: give the owner a plain `GRANT vproject_migrator TO <owner>` from another
grantor (a separate admin role), run the file, and confirm it fails with `membership:` and that a marker you set
beforehand is unchanged (nothing committed). Then apply the `REVOKE ... GRANTED BY` remedy and re-run.

**Dry-run log.** Fill in one row per rehearsal. Put no passwords, connection strings or branch secrets here.
Capture these on the branch, as the owner, after the bootstrap run (N-38-7):

1. The membership rows and the setting facts:

```sql
SELECT (SELECT datdba::regrole::text FROM pg_database WHERE datname = current_database()) AS datdba,
       m.rolname AS member, g.rolname AS grantor, g.rolsuper AS grantor_rolsuper,
       a.set_option, a.inherit_option, a.admin_option
  FROM pg_auth_members a
  JOIN pg_roles r ON r.oid = a.roleid
  JOIN pg_roles m ON m.oid = a.member
  JOIN pg_roles g ON g.oid = a.grantor
 WHERE r.rolname = 'vproject_migrator';
SHOW createrole_self_grant;
```

2. The role attributes of the owner and of **every** vproject role, in one query. A role that does not exist yet
   (for example `vproject_plan` before ops creates it) returns no row, and the log says so:

```sql
SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit,
       rolvaliduntil
  FROM pg_roles
 WHERE rolname = current_user
    OR rolname IN ('vproject_migrator', 'vproject_app', 'vproject_worker', 'vproject_identity', 'vproject_plan')
 ORDER BY rolname;
```

3. The `\drg` output (role memberships, with grantor and options), pasted as text:

```bash
psql "<owner url>" -X -c '\drg'
```

The psql command for each run is `psql "<owner url>" -X -v ON_ERROR_STOP=1 -1 -f db/production-bootstrap.sql`, and
the log records its exit code (`echo $?`) for run 1 and run 2.

Columns: `datdba`, `createrole_self_grant`, the membership rows (`member / grantor / grantor rolsuper`), the owner and
role attributes, the `\drg` output, and the psql exit codes. The last column records whether the Neon console still
works after PUBLIC CONNECT was revoked.

| Date (UTC) | Neon branch id | Owner role | datdba | Migrator rows (member / grantor / grantor rolsuper) | createrole_self_grant | Owner and role attributes (query 2) | \drg output | psql command and exit (run 1 / run 2) | Plan | Negative check | Console still works after PUBLIC CONNECT revoked | Notes |
| ---------- | -------------- | ---------- | ------ | --------------------------------------------------- | --------------------- | ----------------------------------- | ----------- | ------------------------------------- | ---- | -------------- | ------------------------------------------------ | ----- |
|            |                |            |        |                                                     |                       |                                     |             |                                       |      |                |                                                  |       |

## Step 1c — connection strings (C3-6, N-37-9)

The plan and migrate entrypoints read their URL from `MIGRATION_PLAN_DATABASE_URL` and `MIGRATION_DATABASE_URL`
and refuse any URL that leaves TLS ambiguous. The error names the variable that failed:

- `sslmode` must appear **exactly once**. A duplicate, in any letter case or percent-encoded, is refused.
- `ssl=` is refused: it is a second TLS switch that can disagree with `sslmode`.
- `sslrootcert`, `sslcert`, `sslkey` and `uselibpqcompat` are refused in any letter case and percent-encoded. Each
  one changes which certificates or protocol rules apply, so the URL is not the place to set them.

The CI and production environment secret holds the full connection URL. PGPASSFILE is for local runs only: a local
run keeps the password in a PGPASSFILE (mode 600) and passes a URL that carries only the user, host, database and
`sslmode`.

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
   and type it at the prompt; or, in the Neon console, reset the role's password. For a local run, keep the
   password out of the URL: store it in a PGPASSFILE (`~/.pgpass-vproject`, mode 600) and put only the user, host
   and `sslmode` in the local `MIGRATION_PLAN_DATABASE_URL`. The CI environment secret holds the full URL instead.
   **Never paste a URL that contains a password into a terminal, a log, a chat or a doc.** The full URL goes only into a
   secret value (the GitHub environment secret). Do not write it into a file in the repository either.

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
PGPASSFILE=~/.pgpass-vproject MIGRATION_PLAN_DATABASE_URL='postgresql://vproject_plan@…/db?sslmode=require' \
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

Run `db/production-bootstrap.sql` again as the owner (the same `psql -1` command as Step 1). The schemas now exist, so the `USAGE` and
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

| Action              | Variable                                            | Value                                                                                                                                                                                              |
| ------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Remove / unlink** | `DATABASE_URL`                                      | `API_FORBIDDEN_URLS` (AppSec N-1) refuses to boot with it                                                                                                                                          |
| Add                 | `DATABASE_URL_APP`                                  | `vproject_app` URL, `sslmode=require`                                                                                                                                                              |
| Add                 | `DATABASE_URL_IDENTITY`                             | `vproject_identity` URL, `sslmode=require`                                                                                                                                                         |
| Add                 | `TRUST_PROXY_HOPS`                                  | `1` (Vercel is one proxy hop)                                                                                                                                                                      |
| Add                 | `CORS_ALLOWED_ORIGINS`                              | exact origins of the three frontends, comma-separated, e.g. `https://admin.example.ir,https://client.example.ir,https://driver.example.ir`. Unset = browsers are refused. `*` is rejected at boot. |
| Add                 | `AUDIT_HASH_KEY`                                    | random, ≥ 32 bytes                                                                                                                                                                                 |
| Add                 | `OTP_HMAC_KEY`                                      | random, ≥ 32 bytes                                                                                                                                                                                 |
| Add                 | `DEPLOY_ENV`                                        | `production`                                                                                                                                                                                       |
| Add                 | `SMS_PROVIDER`                                      | `kavenegar`                                                                                                                                                                                        |
| Add                 | `KAVENEGAR_API_KEY`                                 | your live key (not a placeholder)                                                                                                                                                                  |
| Add                 | `KAVENEGAR_TEMPLATE`                                | e.g. `vproject-otp`                                                                                                                                                                                |
| Add                 | `SMS_LIVE_SEND`                                     | `false` — **keep OFF**; live send stays disabled (PM-8)                                                                                                                                            |
| Add                 | `SMS_BUDGET_HOUR`, `SMS_BUDGET_DAY`                 | integers; no unlimited default                                                                                                                                                                     |
| Keep                | `REDIS_URL`                                         | already correct; must be `rediss://` in production                                                                                                                                                 |
| Add                 | `JWT_ISS`, `JWT_EDDSA_ACTIVE_KID`, `JWT_EDDSA_JWKS` | see below                                                                                                                                                                                          |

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

**Keep the admin project on mock for now.** As of this commit the admin Vercel project has no
environment variables, so production runs `mockApi`. Do not set `VITE_API_MODE=http` yet: about 35
of the admin app's 50 API paths are PENDING on the backend and would return 404. When those
operations go live, set `VITE_API_MODE=http` and `VITE_API_BASE_URL` to the backend's public `/v1`
base. Until then, `src/services/client.ts` keeps selecting `mockApi`. A production build has no localhost fallback: the first API call fails with
`VITE_API_BASE_URL is required in production builds`. The admin origin must be listed in
`CORS_ALLOWED_ORIGINS` on the backend, or the browser blocks every response.

## Step 6 — client and driver frontends

Same rules as the admin app, one Vercel project each:

- Keep `VITE_API_MODE` on mock until the endpoints they need are live. The Client project currently
  has no environment variables, so production runs mock.
- When ready: `VITE_API_MODE=http` and `VITE_API_BASE_URL=<backend public /v1 base>`.
- The Client app with `VITE_API_MODE=http` but no `VITE_API_BASE_URL` stays on mock and never calls
  its own host. The Driver app with `VITE_API_MODE=http` and no base fails at load.
- Add the client origin and the driver origin to `CORS_ALLOWED_ORIGINS`.

Not every endpoint is live yet. The Driver app's 11 endpoints are live. Thirteen Client operations
are PENDING on the backend (`src/services/httpApi.ts`, the `LIVE` table, all `false`):

- Reads fall back to mock data in http mode: `/config`, `/me/wallet`, `/distributors/{id}/catalog`,
  `/distributors/{id}/slots`, `/search`, `/deals`, `/compare`, `/me/orders`, `/me/orders/{id}`,
  `/payments/{id}`.
- Writes fail closed with a "not available yet" message and never return mock data: `/checkout`,
  `/me/wallet/topups`, `/me/subscription/checkout`.

Flip a `LIVE` entry to `true` only when that route is live on the backend.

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
