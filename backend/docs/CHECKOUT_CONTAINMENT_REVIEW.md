# Checkout containment review and read-only inventory preparation

Status: review of draft PR #80, not an approval to deploy, apply migrations or inspect a deployed database. This document contains a proposed read-only inventory; no deployed database was queried for it. Treat production and every staging/preview branch separately. No environment, actual row count, deployed schema version, role visibility, backup readiness or provider settlement has been verified here.

## PR scope and review

- PR #80 proposes forward-only migrations 0046 and 0047 and HTTP containment. At review time the latest fetched `main` journal ends at 0045. Recheck current main, migration numbering, checks and PR diff at the actual review/deployment time; this observation is not a deployed migration inventory.
- 0046 removes the shopkeeper offer-update policy, replaces the customer slot-reservation ALL policy with SELECT-only, and revokes app-role slot INSERT and counter UPDATE. It retains staff offer access; the real-role tests cover scoped staff offer writes. Customer SELECT for slot counts remains broad and requires separate least-privilege review. These changes do not implement safe reservations.
- 0047 revokes the shared app role's UPDATE grants on payment `authority`, `redirect_url` and `updated_at`. A34 reads payments and A37 reads wallet data; A15 subscription initiation is unmounted and its dormant writer would need a new reviewed authorization design. A30 and demo A35 return 503 in this PR. Frontend mock mode is separate; do not confuse it with a functioning database-backed demo.
- PostgreSQL tests exercise fresh migrations and real app roles, including denied offer, slot, order and payment writes, authorized scoped staff controls and owner reads. They do not prove the effective grants, policies, data or role membership of a deployed database, real settlement, or the full client → admin → driver → admin journey. Permission tests are not evidence of a reachable HTTP exploit.
- Migration 0029's restrictive staff UPDATE policy still matters: do not remove the shared order status grant without accounting for staff delivery operations. Existing customer payment/order INSERT policies and other shared-role permissions need separate comprehensive review; this PR is containment, not full payment-security certification.

## Additional review: slot read isolation (not yet remediated)

Migrations 0045/0046 permit `vproject_app` to SELECT `delivery.slot_configs` and `delivery.slot_reservations` whenever `app.subject_type = 'shopkeeper'`, even if the shopkeeper ID is absent and regardless of primary distributor or catalog scope. A PostgreSQL characterization test exercises the shared app role against another distributor; it asserts the current overly broad behavior to expose it, not to approve it. The A20 application handler separately reads active entitlement and rejects a free-plan customer's request for a non-primary distributor, but this is not a database isolation guarantee and the SQL tests alone do not establish a reachable HTTP exploit. Actual deployed grants and policies have not been inspected.

A policy-only change would be unsafe without coordinated application work. A20 currently opens its slot-read transaction without setting `catalogScope`/`primaryDistributorId`, despite the catalog path setting them after entitlement checks. Moreover, A20 interprets an absent configuration as a default schedule and capacity and absent reservation rows as zero usage. If an RLS change silently hides rows, the route could therefore invent availability instead of failing closed. The proposed future design needs explicit identity and entitlement checks, careful treatment of entitlement changes/races, tenant-bound reads, an unambiguous no-access/no-config result, and no invented capacity. The session GUCs are settable by the shared app role: merely checking a caller-provided scope is not proof against arbitrary SQL using that role. Evaluate a tightly scoped data-access boundary and role design rather than assuming a GUC is an unforgeable credential. Preserve legitimate staff reads and avoid exposing other distributors' schedule or counts.

Before enabling a replacement, test real PostgreSQL roles for absent/malformed identity, blocked accounts, free vs pro entitlements, foreign/inactive distributors, pooled-connection cleanup, missing configuration and entitlement changes; test A20 end-to-end so denied or absent data never becomes a default available slot. Agree whether availability may be displayed while checkout remains disabled. Do not alter live slot-read policies or claim this gap is fixed in PR #80 without that design and review.

## Deployment sequencing and recovery prerequisites

Keep the PR draft and production migration gate closed pending review. Any future release must separately approve exact code and database versions, target environments, change window, owner, monitoring, incident response and rollback/recovery. Code and migration deployment are not an atomic operation: older A30/A35 demo code may encounter denied writes after 0046/0047; new code deliberately disables these paths. If a deployment is eventually authorized, ensure the fail-closed route version is serving on **all** relevant instances before the permissions change and keep it active through migrations and any recovery. Assess the effect on existing awaiting-payment orders, reservations and payments before any production action.

The repository migration workflow's read-only plan runs from `main` with a restricted plan role; it can list migration state but deliberately cannot read business rows. Its apply path has separate gates including `APPLY_ENABLED`, MR1 closure, a backup reference and production approval. Do not add or bypass gates here; validate all gates and a tested backup/restore strategy independently. A prior successful plan does not establish the present pending inventory or authorize apply. Plan against the exact intended commit and database when permitted. Design rollback as a reviewed, forward-safe remediation; reverting the application or restoring old permissive grants can reopen the gaps or re-enable incomplete payment flows. No automatic restoration of permissive policies, inventory adjustments or release of legacy reservations is authorized.

## Q5: proposed inventory protocol — approval required before execution

1. Obtain explicit authorization from the system/data owner, identify each database and deployed code/environment, nominate an authorized operator, and agree on least-privilege access, output handling and retention. Do not request or paste connection strings, credentials, customer details or individual order IDs into chat or CI logs. Do not point a preview at production just to perform this investigation.
2. Confirm actual migration bookkeeping and relevant table/column existence first. These differ by deployment. Read-only migration-plan output is useful for migration state, but its restricted role is explicitly not a business-data inventory role. If `ordering.orders.shopkeeper_id`, `payment.payments.kind` or another referenced field is missing, stop and adjust the approved queries for that schema version instead of treating errors as zero.
3. The inventory identity must have read-only access to the necessary tables and demonstrably complete RLS visibility. `FORCE ROW LEVEL SECURITY` can apply even to a table owner; neither the migrator nor a successful SELECT guarantees complete visibility. Have a database administrator verify the effective role, inherited grants, policies, connection target and actual visibility independently. Use a transaction with `READ ONLY` and `row_security = off` as a **fail-loud check**: on an RLS-filtered query PostgreSQL should raise an error rather than silently return a partial result. This setting does not itself bypass RLS or grant access; a successful result alone is still not proof of completeness. Do not change roles, grant privileges, disable RLS or give BYPASSRLS solely to make an inventory run succeed without a separate approved access design.
4. Start with aggregate output only. The following is a proposed query set, to be reviewed and run by an authorized operator only after schema and visibility checks. Counts, timestamps and statuses can still be sensitive; store results only in the approved location. Avoid running the individual-order sample from the earlier proposal until a separate case-specific need and handling policy is approved.

```sql
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '3s';
SET LOCAL row_security = off;

SELECT status, (shopkeeper_id IS NOT NULL) AS has_shopkeeper,
       count(*) AS order_count, min(created_at) AS oldest, max(created_at) AS newest
FROM ordering.orders
GROUP BY status, (shopkeeper_id IS NOT NULL)
ORDER BY status, has_shopkeeper;

SELECT kind, status, provider, count(*) AS payment_count,
       min(created_at) AS oldest, max(created_at) AS newest
FROM payment.payments
GROUP BY kind, status, provider
ORDER BY kind, status, provider;

ROLLBACK;
```

5. Record the authorized target/environment, code and schema versions, timestamp, role/visibility verification and any errors or limitations with the aggregate report. If any query fails or visibility is uncertain, the outcome is **unknown**, not zero. Counts and mock/provider labels alone cannot establish genuine orders, settlement, or whether a specific hold is still owned. Identifying and resolving individual cases requires separate approval, authoritative payment evidence, privacy controls and the reconciliation design. Never automatically decrement slot counters, restore stock, cancel orders, issue credit, call the provider, or infer a legacy hold from these results.

## Outstanding gates

- Security and operational review of PR #80; deployed grants/inherited roles and slot-read scope; reconciliation of existing orders and provider evidence.
- Confirm schedule cutoff/booking boundaries and the frozen seven-day A20 contract; implement and test the protected-hold, dispatch/inventory revision and double-refund invariants before re-enabling checkout.
- Verify current Zarinpal documentation and sandbox behavior, then review provider security, wallet-credit permissions and customer remedy; sandbox is not proof of production behavior.
- Test the full authenticated client → admin → driver → admin journey and agree on migration/recovery controls before real checkout or distributor creation.
