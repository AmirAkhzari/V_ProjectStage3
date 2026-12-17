# Checkout readiness audit

Status: assessment of this branch; not a specification or approval to enable checkout.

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
