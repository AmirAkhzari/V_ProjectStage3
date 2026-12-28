# Catalog publication readiness

Status: design and test groundwork, **not an enabled publication API**. Draft preview is hypothetical and does not promise an offer is publishable. Distributor creation and checkout remain gated.

## Product decisions

- An authorized distributor admin may publish or hide offers for their own distributor; a platform admin must select the distributor scope. A dedicated publication authorization is still required and is not implicitly granted by draft-edit permissions.
- An authorized admin must explicitly publish each initial offer and each subsequent update. Master and stock edits, including deactivating a master draft, do not alter or hide an existing live offer.
- Unpublishing hides the offer without deleting its record; republishing retains its offer ID.
- An existing offer linked to the distributor and master product must not be adopted or changed automatically. Block and require manual review. A separate reviewed resolution process is needed; there is no automatic migration or resolution endpoint today.

## Current state and risks

`catalog.products` and `catalog.stock_drafts` are independently revisioned drafts. A19 reads `catalog.distributor_products`, whose ID is the customer-facing offer ID; it does not read draft rows. Its current RLS and grants are shopkeeper-read-only, and visibility additionally depends on active distributor status and customer entitlement. Existing offers may be unpublished, have a null product ID, or have duplicate product associations. A barcode is unique only when non-null within a distributor. Category drafts reference names rather than IDs; a matching name can be missing or ambiguous. The managed-offer registry is initially empty and inaccessible to runtime roles; no write policy, safe claim mechanism, or publication contract exists yet. Merely adding a permissive staff policy or trusting a preview would not be sufficient.

## Isolated planning groundwork

`catalog/domain/publicationPlan.ts` models possible create, update and unpublish decisions, preserving managed offer identity and rejecting stale revisions and legacy conflicts. It is not connected to an endpoint or database, and does not enforce authorization, RLS, transaction locking, field validation or audit. The model’s offer version is a proposed future concurrency token; the inert managed-offer registry introduced by migration 0043 contains a proposed version but is not connected to runtime publication. Its output is not permission to publish.

`catalog/application/publicationSnapshot.ts` can construct an in-memory candidate from supplied draft rows, rejecting scope mismatches, inactive products, unsafe data and missing or ambiguous category matches. This is not connected to a route or persistence. It assumes its caller loads complete category matches and draft data under the required transaction and locking; it does not establish those guarantees itself, detect legacy offers, authorize a user, or select an offer ID. A candidate must never be accepted from a client as publication authority.

`catalog/application/publicationAccess.ts` contains an unmounted access policy for a proposed `catalog.publish` capability. It permits only verified, active staff sessions with that capability and the appropriate distributor scope; draft-edit permissions alone do not suffice. The frozen permission contract has not been changed and the new capability is not provisioned, including for super admins. The caller must independently verify the token and obtain a fresh authoritative session; the helper does not establish either. It neither exposes a route nor changes database permissions.

`catalog/application/publicationCommand.ts` joins the access policy, snapshot validation and offer-state planning behind a transaction interface. Its tests use a fake transactional port only. An unmounted PostgreSQL adapter exists, but the interface alone cannot enforce locking, complete conflict detection, tenant isolation, atomic audit or rollback. No endpoint calls it. It does not implement idempotent replay; a successful write whose response is lost must not be assumed safe to retry. Do not wire or grant access until the adapter and those guarantees are reviewed and tested against PostgreSQL.

`catalog/infra/repositories/pgPublicationTransaction.ts` is a deliberately unmounted PostgreSQL adapter. It requires a scoped non-platform staff context and the non-bypass app role, uses a fixed order of coarse table locks to protect draft, category and legacy-offer reads, applies scoped writes and records audit in the same transaction. Those locks block unrelated writers across tenants and require operational and least-privilege review. Production app grants and RLS deliberately do not allow the adapter to run; tests use temporary test-only policies and broad grants that are **not** approved for production. Auth/session freshness, policy provisioning, loss-safe idempotent retries, and HTTP access remain unimplemented. No elevated or owner database credentials should be used to bypass these gates.

The registry enforces one managed record per distributor/product and ties it to an offer with matching distributor and product IDs. It neither detects existing legacy offers nor prevents a privileged operator from claiming one. It must not be backfilled or granted runtime access until a conflict-safe transactional claim process and authorization have been reviewed.

## Requirements before enabling publication

1. Define a new versioned contract and dedicated authorization for publishing and unpublishing, including scope selection, errors and audit. Do not silently assign this action to an existing draft-edit permission. Reject anonymous, wrong-role, unscoped and cross-tenant requests.
2. Design a durable, uniquely constrained, tenant-scoped mapping from each managed distributor/product pair to one offer, distinguishing newly managed offers from pre-existing offers. Detect legacy conflicts including hidden offers without disclosing other tenants' data. Resolve them only through a separately approved, audited manual process. Consider concurrent creation and enforce invariants in the database, not just a preliminary query.
3. In a single transaction, lock and validate the relevant draft revisions and managed offer state, reject stale requests, validate category identity, product active state, price/stock and all offer fields, write a snapshot to the same offer ID, and audit the transition. The preview cannot authorize or supply live values. Concurrent edits, publish/unpublish requests, retries and idempotency require explicit behavior and tests; no partial publication on failure.
4. Define least-privilege staff database access with FORCE RLS and narrowly scoped grants, retaining existing customer isolation. Ensure any legacy conflict detection can see the necessary same-tenant rows while it cannot expose or mutate foreign rows. Preserve the shopkeeper entitlement and active-distributor gates.
5. Provide UI that distinguishes draft, live and unpublished state, explicitly confirms publication/unpublication, handles stale revisions and legacy conflicts, and never implies a draft edit went live. Keep master deactivation as a draft-only change; hiding a live offer requires a separate explicit action.
6. Run PostgreSQL integration/security tests in GitHub Actions covering staff permissions, tenant boundaries, legacy and duplicate conflicts, RLS and pooled session isolation, stale writes, concurrent requests, retry behavior, audit atomicity, stable IDs, and unpublish/republish. Add an authenticated admin-to-client journey proving first publication, no change on draft edit, explicit update, unpublish and republish, with authorized and unauthorized customers. Keep A20/A30/A31/A32 gated and do not invent A21.

## Remaining design decisions

Operational handling of legacy offers, the exact dedicated permission contract, and its provisioning and revocation need review before implementation is exposed.
