import { describe, expect, it } from 'vitest';
import {
  planDriverCapacity,
  type CapacityDriver,
  type CapacityObligation,
  type CapacityScope,
} from './driverCapacityPlan.js';

const scope: CapacityScope = { distributorId: 'dist-a', date: '2030-01-01', window: 'morning' };
const driver = (id: string, limit: number, eligible = true): CapacityDriver => ({
  id,
  distributorId: 'dist-a',
  eligible,
  limit,
});
const order = (orderId: string, driverId: string | null): CapacityObligation => ({
  ...scope,
  orderId,
  driverId,
});

describe('driver capacity planning — isolated snapshot only', () => {
  it('selects a stable eligible driver independent of row order', () => {
    const drivers = [driver('b', 2), driver('a', 1), driver('c', 3, false)];
    expect(planDriverCapacity(scope, drivers, [], 'new')).toEqual({
      kind: 'reserve',
      driverId: 'a',
    });
    expect(planDriverCapacity(scope, [...drivers].reverse(), [], 'new')).toEqual({
      kind: 'reserve',
      driverId: 'a',
    });
  });

  it('counts each active canonical obligation and refuses the last full capacity', () => {
    const drivers = [driver('a', 1), driver('b', 1)];
    expect(planDriverCapacity(scope, drivers, [order('one', 'a')], 'new')).toEqual({
      kind: 'reserve',
      driverId: 'b',
    });
    expect(
      planDriverCapacity(scope, drivers, [order('one', 'a'), order('two', 'b')], 'new'),
    ).toEqual({
      kind: 'blocked',
      reason: 'full',
    });
    expect(planDriverCapacity(scope, [], [], 'new')).toEqual({ kind: 'blocked', reason: 'full' });
    expect(planDriverCapacity(scope, [driver('a', 0)], [], 'new')).toEqual({
      kind: 'blocked',
      reason: 'full',
    });
  });

  it('fails closed on unassigned commitments, missing or unavailable drivers and overcommit', () => {
    expect(planDriverCapacity(scope, [driver('a', 2)], [order('one', null)], 'new')).toEqual({
      kind: 'blocked',
      reason: 'unassigned',
    });
    expect(planDriverCapacity(scope, [driver('a', 2)], [order('one', 'missing')], 'new')).toEqual({
      kind: 'blocked',
      reason: 'invalid_snapshot',
    });
    expect(planDriverCapacity(scope, [driver('a', 2, false)], [order('one', 'a')], 'new')).toEqual({
      kind: 'blocked',
      reason: 'overcommitted',
    });
    expect(
      planDriverCapacity(scope, [driver('a', 1)], [order('one', 'a'), order('two', 'a')], 'new'),
    ).toEqual({ kind: 'blocked', reason: 'overcommitted' });
  });

  it('rejects duplicate orders rather than double-counting hold and assignment', () => {
    expect(
      planDriverCapacity(scope, [driver('a', 4)], [order('one', 'a'), order('one', 'a')], 'new'),
    ).toEqual({ kind: 'blocked', reason: 'invalid_snapshot' });
    expect(planDriverCapacity(scope, [driver('a', 4)], [order('new', 'a')], 'new')).toEqual({
      kind: 'blocked',
      reason: 'invalid_snapshot',
    });
  });

  it('rejects a mixed distributor, day, window, duplicate driver or malformed limit', () => {
    for (const item of [
      { ...order('one', 'a'), distributorId: 'dist-b' },
      { ...order('one', 'a'), date: '2030-01-02' },
      { ...order('one', 'a'), window: 'afternoon' as const },
    ]) {
      expect(planDriverCapacity(scope, [driver('a', 2)], [item], 'new')).toEqual({
        kind: 'blocked',
        reason: 'invalid_snapshot',
      });
    }
    for (const drivers of [
      [driver('a', 1), driver('a', 2)],
      [{ ...driver('a', 1), distributorId: 'dist-b' }],
      [driver('a', -1)],
      [driver('a', 1.5)],
      [driver('a', Number.MAX_SAFE_INTEGER + 1)],
    ]) {
      expect(planDriverCapacity(scope, drivers, [], 'new')).toEqual({
        kind: 'blocked',
        reason: 'invalid_snapshot',
      });
    }
  });
});
