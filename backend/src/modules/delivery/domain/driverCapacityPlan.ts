/**
 * Experimental planning only. This does not authorize a customer, reserve anything,
 * validate a real schedule/city, or protect against concurrent transactions.
 * A trusted caller must supply a complete snapshot of ONE non-overlapping window,
 * including every active hold and commitment, under appropriate database locks.
 * Until such an adapter exists, this must not be used to advertise availability
 * or enable checkout. GUCs supplied by a caller are not proof of entitlement.
 */
export interface CapacityScope {
  distributorId: string;
  date: string;
  window: 'morning' | 'afternoon';
}

export interface CapacityDriver {
  id: string;
  distributorId: string;
  /** Derived from verified status, schedule and absence data, not client input. */
  eligible: boolean;
  limit: number;
}

export interface CapacityObligation {
  orderId: string;
  distributorId: string;
  date: string;
  window: 'morning' | 'afternoon';
  /** An unassigned obligation makes this conservative planner fail closed. */
  driverId: string | null;
}

export type DriverCapacityPlan =
  | { kind: 'blocked'; reason: 'invalid_snapshot' | 'unassigned' | 'overcommitted' | 'full' }
  | { kind: 'reserve'; driverId: string };

/**
 * Obligations must be canonicalized by order before this function is called:
 * a protected hold and its later assignment represent ONE unit, not two.
 * Duplicate orders, unassigned work, invalid data and existing overcommit block
 * the entire plan rather than inventing a feasible assignment.
 */
export function planDriverCapacity(
  scope: CapacityScope,
  drivers: readonly CapacityDriver[],
  obligations: readonly CapacityObligation[],
  newOrderId: string,
): DriverCapacityPlan {
  const invalid = (): DriverCapacityPlan => ({ kind: 'blocked', reason: 'invalid_snapshot' });
  if (
    !scope.distributorId ||
    !scope.date ||
    !newOrderId ||
    (scope.window !== 'morning' && scope.window !== 'afternoon')
  )
    return invalid();
  const byId = new Map<string, CapacityDriver>();
  const used = new Map<string, number>();
  for (const driver of drivers) {
    if (
      !driver.id ||
      driver.distributorId !== scope.distributorId ||
      typeof driver.eligible !== 'boolean' ||
      byId.has(driver.id) ||
      !Number.isSafeInteger(driver.limit) ||
      driver.limit < 0
    )
      return invalid();
    byId.set(driver.id, driver);
    used.set(driver.id, 0);
  }
  const orders = new Set<string>();
  for (const item of obligations) {
    if (
      !item.orderId ||
      item.orderId === newOrderId ||
      orders.has(item.orderId) ||
      item.distributorId !== scope.distributorId ||
      item.date !== scope.date ||
      item.window !== scope.window
    )
      return invalid();
    orders.add(item.orderId);
    if (item.driverId === null) return { kind: 'blocked', reason: 'unassigned' };
    const driver = byId.get(item.driverId);
    if (!driver) return invalid();
    const count = (used.get(driver.id) ?? 0) + 1;
    if (!driver.eligible || count > driver.limit)
      return { kind: 'blocked', reason: 'overcommitted' };
    used.set(driver.id, count);
  }
  // Stable ordering makes the proposed driver independent of query row order.
  const candidate = [...byId.values()]
    .filter((driver) => driver.eligible && (used.get(driver.id) ?? 0) < driver.limit)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
  return candidate
    ? { kind: 'reserve', driverId: candidate.id }
    : { kind: 'blocked', reason: 'full' };
}
