# Checkout readiness audit

Status: historical assessment, not approval to enable checkout. PR #77 subsequently mounted A20, A29 and A30 and added migrations 0044/0045; statements below that call them pending describe the earlier state.

## Follow-up review after PR #77

- Migration 0048 removes shopkeeper slot configuration and reservation read policies while preserving scoped staff policies. A20 is fail-closed in every environment so hidden rows cannot generate a false default schedule; frontend mock mode remains separate. This is temporary containment, not a complete role-isolation redesign: the shared app role can set staff context if arbitrary SQL is obtained.
- A30 is fail-closed in every environment until the database reservation and payment design is reviewed. Frontend mock mode remains available; the PostgreSQL-backed demo checkout is also unavailable.
- Wallet checkout is rejected before any transaction in all environments: the current code marked wallet orders paid without a wallet debit or ledger entry. No production checkout should be enabled until payment and reservation lifecycles are reviewed and tested.
- A35 mock-complete now fails closed even in demo mode. Its success path could mark an existing payment paid without real settlement; its failure path attempts reservation writes revoked by 0046 and would roll back. Existing pending payments need an operator-reviewed reconciliation and release procedure, not a customer mock endpoint. The gateway path requires a reviewed real payment integration, reconciliation and reservation expiry/release strategy. No payment settlement should be inferred from a mock result.
- No slot configuration falls back to a default schedule in A20, while A30 accepts a slot without validating it against a schedule when the config row is absent. Define and enforce an approved no-schedule, date, timezone, cutoff and capacity policy before enabling.
- Migration 0047 revokes the shared app role's residual payment authority, redirect URL and timestamp UPDATE grants. A34 payment reads and A37 wallet reads remain mounted; A15 payment initiation is unmounted, and A35 and A30 are fail-closed in this PR. The dormant subscription payment writer will need a separately reviewed privileged design before it can be enabled. These are database permission changes, not proof of payment safety.
- Migration 0046 removes the customer offer UPDATE policy, removes customer reservation writes and revokes slot counter INSERT/UPDATE grants. It preserves scoped staff offer writes. The remaining shared-role and arbitrary-SQL impersonation risks require a broader least-privilege review; these changes are not approval to enable production checkout.
- The checkout handoff tests use a fake database, not real PostgreSQL or the three browser apps. Client checkout through admin dispatch and driver confirmation remains unverified end to end.

The production migration gate remains closed. These observations are a preliminary review, not an exhaustive security assessment.

## Current path and blockers

- The client calls A20 for delivery slots from `DeliverySlotSheet`. In HTTP mode A20 is pending and the adapter now fails closed; mock mode retains demo slots. The frozen v1.2.0 operation describes seven Jalali days with capacity-based availability, but its response is `Placeholder` and gives no wire shape, time-zone or capacity rules. B54/B55 (admin weekly templates and holidays) are also pending.
- There is no slots, holiday, capacity or capacity-reservation table in the current migrations. `delivery.assignments` tracks driver delivery tasks, not bookable slot capacity. A20 must not claim availability based on invented schedule data.
- A29 (server quote) and A30 (checkout) are pending. The current client computes totals/coupon discounts locally and has a gated A30 adapter; that payload and its fallback time are not authoritative contract decisions. A30's spec calls for an awaiting-payment order, stock/capacity reservations, payment intent and idempotency.
- `catalog.distributor_products` contains published offer prices and stock, but is currently a shopkeeper read model (migration 0032), not a complete stock-reservation lifecycle. Migration 0033 adds `awaiting_payment` to the order status constraint, but the complete transition and reservation lifecycle still needs design. Address ownership, shop mapping, entitlement, price, stock, coupon and capacity must all be checked on the server.
- A15/A34/A35 are intentionally unmounted by FIX-PR1. Do not re-enable payment routes or equate an order with a settled payment as part of A20/A30 work. Review payment re-entry and release/reconciliation requirements separately.
- A31/A32 exist but remain gated in the client until A30 is ready. A21 search and several other client reads still use mocks; A6 currently returns empty city/category/banner lists.

## Proposed sequence (requires product/security review)

1. Decide distributor schedule ownership, default/no-schedule behavior, holidays, Jalali presentation vs stored dates, IANA time zone, cutoff times, capacity units, reservation lifetime and concurrency/release semantics. Specify A20's actual response and its entitlement/404 behavior without changing the frozen contract casually.
2. Design a forward-only schema and least-privilege FORCE RLS policies for schedules and capacity, plus admin configuration and a safe empty state. Test tenant isolation, blocked accounts, boundary dates/time zones, holidays and full/no-capacity cases on PostgreSQL before mounting A20.
3. Design A29 server-side quote and A30 atomic order/reservation/payment-intent lifecycle together. Define deterministic locking, idempotent replay and mismatched-key behavior, expired reservations, failures and recovery; verify financial arithmetic and ownership against server data. Coordinate payment containment before any route is enabled.
4. Connect real slot, quote and checkout UI only after their backend contracts and integration tests are ready. Remove placeholder defaults, handle stale selections and errors, then enable A31/A32 and run the authenticated client-to-backend order journey.

Existing backend contract coverage asserts pending endpoints remain unmounted. This audit did not run database integration tests (Docker unavailable in the current environment) or verify any deployed service.
