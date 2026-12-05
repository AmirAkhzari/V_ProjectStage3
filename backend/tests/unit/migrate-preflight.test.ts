import { describe, expect, it } from 'vitest';
import {
  assertMissingRolesPreflight,
  isMissingRolesBypass,
  MISSING_ROLES_GUC,
  type SettingReader,
} from '../../src/platform/db/migrate.js';

/** Returns whatever the server would report for the bypass GUC; null means unset. */
const reader = (setting: string | null): SettingReader => ({
  query: (sql: string) => {
    expect(sql).toContain(MISSING_ROLES_GUC);
    expect(sql).toContain('current_setting');
    return Promise.resolve({ rows: [{ setting }] });
  },
});

const LOCAL = 'postgresql://vproject_migrator@127.0.0.1:5432/db';
const HOSTED = 'postgresql://vproject_migrator@ep-x.eu-central-1.aws.neon.tech/db?sslmode=require';

const rejected = async (setting: string | null, url: string, nodeEnv: string): Promise<string> => {
  try {
    await assertMissingRolesPreflight(reader(setting), url, nodeEnv);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected the preflight to refuse, but it passed');
};

describe('MR-1 migrate preflight', () => {
  it("refuses 'on' when NODE_ENV=production, even on loopback", async () => {
    expect(await rejected('on', LOCAL, 'production')).toMatch(/must not be set/);
  });

  it('refuses a merely present flag in production, including an explicit off', async () => {
    expect(await rejected('off', LOCAL, 'production')).toMatch(/must not be set/);
  });

  it('refuses a persisted flag on a hosted target outside production', async () => {
    expect(await rejected('on', HOSTED, 'test')).toMatch(/must not be set/);
    expect(await rejected('off', HOSTED, 'test')).toMatch(/must not be set/);
  });

  it('allows an unset flag in production', async () => {
    await assertMissingRolesPreflight(reader(null), LOCAL, 'production');
  });

  it('treats an empty flag as absent', async () => {
    await assertMissingRolesPreflight(reader(''), LOCAL, 'production');
  });

  it("allows 'on' on a loopback test target", async () => {
    await assertMissingRolesPreflight(reader('on'), LOCAL, 'test');
  });

  it('allows an unset flag on a hosted target', async () => {
    await assertMissingRolesPreflight(reader(null), HOSTED, 'production');
  });

  it('refuses an unparseable target rather than assuming it is local', async () => {
    expect(await rejected(null, 'not-a-url', 'test')).toMatch(/must be a valid URL/);
  });

  it('reads the setting through COALESCE(current_setting(..., true), ""), never bare', async () => {
    const sql: string[] = [];
    await assertMissingRolesPreflight(
      {
        query: (text: string) => {
          sql.push(text);
          return Promise.resolve({ rows: [{ setting: null }] });
        },
      },
      LOCAL,
      'test',
    );
    // A-29-2: the preflight's own read must satisfy the same lint rule it enforces.
    expect(sql[0]).toBe(
      `SELECT COALESCE(current_setting('${MISSING_ROLES_GUC}', true), '') AS setting`,
    );
  });
});

/**
 * MR1-9: the SQL hands the raw value to TypeScript, so the caller must decide with strict equality.
 * Any truthiness test here would let 'ON', 'true' or '1' enable a bypass the SQL never granted.
 */
describe('MR1-9: the TypeScript caller compares strictly against on', () => {
  it("accepts only the exact string 'on'", () => {
    expect(isMissingRolesBypass('on')).toBe(true);
  });

  it('rejects case variants, other truthy strings, and absent values', () => {
    for (const value of [
      'ON',
      'On',
      'oN',
      'true',
      '1',
      'yes',
      'off',
      '',
      ' on',
      'on ',
      null,
      undefined,
    ]) {
      expect(isMissingRolesBypass(value), JSON.stringify(value)).toBe(false);
    }
  });
});

/**
 * A-32-2 / F-1: `restricted` is now the negation of allowMissingRoles, so the ONLY permissive context
 * is NODE_ENV=test on a loopback/socket target. Development, staging and unset env no longer inherit
 * the old private-IP allowance, and a flag cannot be smuggled in via libpq `options`.
 */
describe('A-32-2: the bypass flag is refused outside test mode', () => {
  const refuse = async (
    url: string,
    nodeEnv: string | undefined,
    env: Record<string, string> = {},
    setting: string | null = 'on',
  ): Promise<void> => {
    // Passing `undefined` explicitly would fall back to the default parameter, which reads the
    // ambient NODE_ENV (vitest sets 'test'). Unset has to be exercised through the environment.
    const saved = process.env['NODE_ENV'];
    if (nodeEnv === undefined) delete process.env['NODE_ENV'];
    let message = '';
    try {
      await assertMissingRolesPreflight(reader(setting), url, nodeEnv, env);
    } catch (error) {
      message = (error as Error).message;
    } finally {
      if (saved === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = saved;
    }
    expect(message, `${url} NODE_ENV=${String(nodeEnv)} ${JSON.stringify(env)}`).toMatch(
      /must not be set/,
    );
  };
  const at = (host: string): string => `postgresql://vproject_migrator@${host}:5432/db`;

  it('refuses with NODE_ENV unset on loopback and on a private IP', async () => {
    await refuse(at('127.0.0.1'), undefined);
    await refuse(at('10.0.0.5'), undefined);
  });

  it('refuses in staging on loopback and on a private IP', async () => {
    await refuse(at('127.0.0.1'), 'staging');
    await refuse(at('10.0.0.5'), 'staging');
  });

  it('refuses in development on loopback and on private IPs', async () => {
    await refuse(at('127.0.0.1'), 'development');
    await refuse(at('10.0.0.5'), 'development');
    await refuse(at('192.168.1.4'), 'development');
  });

  it('refuses a remote hostaddr even when the URL host is loopback', async () => {
    await refuse(`${at('127.0.0.1')}?hostaddr=203.0.113.9`, 'test');
  });

  it('refuses a remote PGHOST', async () => {
    await refuse('postgresql:///db', 'test', { PGHOST: 'db.example.ir' });
  });

  it('refuses a session-level ?options flag, in every environment', async () => {
    const url = `${at('127.0.0.1')}?options=-c%20vproject.allow_missing_roles%3Don`;
    for (const nodeEnv of ['test', 'development', 'staging', 'production', undefined]) {
      await refuse(url, nodeEnv);
    }
  });

  /** F-3: current_setting is case-insensitive, so an uppercase persisted name still reports a value. */
  it('refuses an uppercase persisted name', async () => {
    for (const nodeEnv of ['development', 'staging', 'production', undefined]) {
      await refuse(at('127.0.0.1'), nodeEnv, {}, 'on');
    }
  });

  it('still allows the sanctioned test-mode loopback bypass, and an unset flag anywhere', async () => {
    await assertMissingRolesPreflight(reader('on'), at('127.0.0.1'), 'test', {});
    const saved = process.env['NODE_ENV'];
    try {
      for (const nodeEnv of ['production', 'development', undefined]) {
        if (nodeEnv === undefined) delete process.env['NODE_ENV'];
        await assertMissingRolesPreflight(reader(null), at('127.0.0.1'), nodeEnv, {});
      }
    } finally {
      if (saved === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = saved;
    }
  });
});
