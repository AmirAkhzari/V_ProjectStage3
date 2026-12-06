import { describe, expect, it } from 'vitest';
import {
  assertPlanPreflight,
  MISSING_ROLES_GUC,
  type SettingReader,
} from '../../src/platform/db/migrate.js';

/** A clean catalog, with the bypass GUC reading as `setting`. */
const reader = (setting: string | null): SettingReader => ({
  query: () => Promise.resolve({ rows: [{ setting }] }),
});
const HOSTED = 'postgresql://vproject_plan@ep-x.eu-central-1.aws.neon.tech/db?sslmode=require';

describe('PC: plan preflight is the migrate.ts preflight', () => {
  it('passes on a clean hosted target', async () => {
    await expect(assertPlanPreflight(reader(null), HOSTED, 'production')).resolves.toBeUndefined();
  });

  it('refuses a persisted bypass in production, even when it is exactly on', async () => {
    await expect(assertPlanPreflight(reader('on'), HOSTED, 'production')).rejects.toThrow(
      MISSING_ROLES_GUC,
    );
  });
});
