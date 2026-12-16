import { describe, it } from 'vitest';

/**
 * B81 `POST /v1/admin/deliveries/{id}/cancel` is in the registry and the OpenAPI spec, but it has no
 * handler and is not in the frozen live list. The Admin app does not call it either. So it stays
 * PENDING, and the race test is recorded here rather than written against a route that does not
 * exist. Implementing B81 is a separate decision; this file must be replaced when that happens.
 */
describe('B81 admin delivery cancel race (pending: no handler yet)', () => {
  it.todo(
    'two admins cancelling the same stop at once: exactly one cancel applies, the other sees a conflict',
  );
  it.todo('cancel racing a driver verification on the same stop: the stop ends in one state only');
  it.todo(
    'a replayed cancel with the same Idempotency-Key returns the stored result without a second effect',
  );
});
