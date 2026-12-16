import { describe, expect, it } from 'vitest';
import { findUnexpectedSkips } from '../../scripts/check-test-skips.mjs';

const file = (rel: string, statuses: Array<[string, string]>) => ({
  name: `/work/backend/${rel}`,
  assertionResults: statuses.map(([fullName, status]) => ({ fullName, status })),
});

describe('check-test-skips (CI guard)', () => {
  it('passes a clean report', () => {
    const report = {
      testResults: [file('tests/integration/c8-claim-race.test.ts', [['a', 'passed']])],
    };
    expect(findUnexpectedSkips(report)).toEqual([]);
  });

  it('allows the known intentional skip (A15 describe.skip) and todo (B81)', () => {
    const report = {
      testResults: [
        file('tests/integration/a15-subscription-checkout.test.ts', [['x', 'skipped']]),
        file('tests/integration/b81-cancel-race.test.ts', [['y', 'todo']]),
      ],
    };
    expect(findUnexpectedSkips(report)).toEqual([]);
  });

  it('fails a new skip in any other file', () => {
    const report = {
      testResults: [file('tests/integration/c8-claim-race.test.ts', [['quiet', 'skipped']])],
    };
    expect(findUnexpectedSkips(report)).toEqual([
      'skipped: tests/integration/c8-claim-race.test.ts > quiet',
    ]);
  });

  it('fails a new todo in any other file', () => {
    const report = {
      testResults: [file('tests/integration/c8-claim-race.test.ts', [['later', 'todo']])],
    };
    expect(findUnexpectedSkips(report)).toEqual([
      'todo: tests/integration/c8-claim-race.test.ts > later',
    ]);
  });

  it('ignores failed tests; the vitest exit code already reports them', () => {
    const report = {
      testResults: [file('tests/integration/a15-subscription-checkout.test.ts', [['z', 'failed']])],
    };
    expect(findUnexpectedSkips(report)).toEqual([]);
  });

  it('rejects a report without testResults', () => {
    expect(() => findUnexpectedSkips({} as never)).toThrow(/no testResults array/);
  });
});
