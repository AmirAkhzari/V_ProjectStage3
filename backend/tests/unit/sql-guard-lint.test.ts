import { describe, expect, it } from 'vitest';
// @ts-expect-error — plain-JS lint module, no type declarations; exercised behaviourally here.
import { classify, stripComments } from '../../scripts/sql-guard-classify.mjs';

interface Finding {
  line: number;
  guc: string;
  category: string;
  safe: boolean;
}
const run = (sql: string): Finding[] => classify(sql) as Finding[];

/**
 * A-29-2 / L-29-1: one fixture per form, each shape confirmed against PG16. NULLIF is unsafe
 * (NULLIF(NULL,off) is still NULL); only COALESCE and IS DISTINCT FROM are safe.
 */
describe('GUC guard lint: unsafe forms are rejected', () => {
  it('NULLIF is NOT a safe wrapper (A-29-2)', () => {
    const found = run(`SELECT NULLIF(current_setting('app.x', true), 'off') = 'on';`);
    expect(found).toHaveLength(1);
    expect(found[0]?.category).toBe('UNSAFE:nullif');
    expect(found[0]?.safe).toBe(false);
  });

  const forms: [string, string, string][] = [
    [
      'uppercase TRUE is the same call',
      "DO $ DECLARE b boolean := current_setting('app.x', TRUE) = 'on'; BEGIN END $;",
      'UNSAFE:boolean-assign',
    ],
    ['a ::bool cast', "SELECT current_setting('app.x', true)::bool;", 'UNSAFE:bool-cast'],
    [
      'a boolean := assignment',
      "DO $ DECLARE b boolean := current_setting('app.x', true) = 'on'; BEGIN END $;",
      'UNSAFE:boolean-assign',
    ],
    ['an unclassified read', "SELECT current_setting('app.x', true);", 'UNSAFE:unclassified'],
  ];
  for (const [label, sql, category] of forms) {
    it(label + ' is caught', () => {
      const found = run(sql);
      expect(found).toHaveLength(1);
      expect(found[0]?.category).toBe(category);
      expect(found[0]?.safe).toBe(false);
    });
  }

  it('a decision keyword on a PREVIOUS line is still caught (L-29-1)', () => {
    const found = run(
      "DO $ BEGIN\n  IF NOT\n     current_setting('app.x', true)\n  THEN NULL; END IF; END $;",
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.safe).toBe(false);
    expect(found[0]?.category).toBe('UNSAFE:bare-comparison');
    expect(found[0]?.line).toBe(3);
  });

  it('bare comparison, <> and IN are caught', () => {
    for (const sql of [
      `SELECT current_setting('app.x', true) = 'on';`,
      `SELECT current_setting('app.x', true) <> 'on';`,
      `SELECT current_setting('app.x', true) IN ('on','yes');`,
    ]) {
      const found = run(sql);
      expect(found).toHaveLength(1);
      expect(found[0]?.safe).toBe(false);
    }
  });
});

describe('GUC guard lint: the two safe forms pass', () => {
  it('COALESCE is safe', () => {
    const found = run(`SELECT COALESCE(current_setting('app.x', true), 'off') = 'on';`);
    expect(found).toHaveLength(1);
    expect(found[0]?.category).toBe('safe:coalesce');
    expect(found[0]?.safe).toBe(true);
  });

  /**
   * L-29-R1 / MR1-9: COALESCE only fails closed when the default differs from the compared value.
   * Confirmed on PG16: with the GUC unset, COALESCE(x,'on')='on' is TRUE, so the guard is bypassed.
   */
  const matchingDefault: [string, string][] = [
    ["COALESCE(x,'on') = 'on'", "SELECT COALESCE(current_setting('g', true), 'on') = 'on';"],
    [
      "COALESCE(x,'on') IS NOT DISTINCT FROM 'on'",
      "SELECT COALESCE(current_setting('g', true), 'on') IS NOT DISTINCT FROM 'on';",
    ],
    ["COALESCE(x,'') = ''", "SELECT COALESCE(current_setting('g', true), '') = '';"],
    [
      'the matching default spanning lines',
      "SELECT COALESCE(\n  current_setting('g', true),\n  'on'\n) = 'on';",
    ],
  ];
  for (const [label, sql] of matchingDefault) {
    it(`rejects ${label} — the default fails open`, () => {
      const found = run(sql);
      expect(found).toHaveLength(1);
      expect(found[0]?.category).toBe('UNSAFE:coalesce-default-matches');
      expect(found[0]?.safe).toBe(false);
    });
  }

  it("accepts COALESCE(x,'off') = 'on' — a fail-closed default", () => {
    const found = run("SELECT COALESCE(current_setting('g', true), 'off') = 'on';");
    expect(found[0]?.category).toBe('safe:coalesce');
    expect(found[0]?.safe).toBe(true);
  });

  it('COALESCE spanning lines is safe', () => {
    const found = run(`SELECT COALESCE(\n  current_setting('app.x', true),\n  'off'\n) = 'on';`);
    expect(found).toHaveLength(1);
    expect(found[0]?.safe).toBe(true);
  });

  it('IS DISTINCT FROM and IS NOT DISTINCT FROM are safe', () => {
    for (const sql of [
      `SELECT current_setting('app.x', true) IS DISTINCT FROM 'on';`,
      `SELECT current_setting('app.x', true) IS NOT DISTINCT FROM 'on';`,
    ]) {
      const found = run(sql);
      expect(found).toHaveLength(1);
      expect(found[0]?.category).toBe('safe:is-distinct-from');
      expect(found[0]?.safe).toBe(true);
    }
  });

  it('the two-argument form current_setting(x) is not a nullable read and is ignored', () => {
    expect(run(`SELECT current_setting('app.x') = 'on';`)).toHaveLength(0);
  });
});

describe('GUC guard lint: comments are not findings', () => {
  it('ignores SQL line comments, block comments and JS line comments', () => {
    const sql = [
      `-- current_setting('app.x', true) = 'on'`,
      `/* current_setting('app.y', true) = 'on' */`,
      `// current_setting('app.z', true) = 'on'`,
      `SELECT 1;`,
    ].join('\n');
    expect(run(sql)).toHaveLength(0);
  });

  it('stripComments preserves line numbers', () => {
    const text = `a\n-- x\nb`;
    expect(stripComments(text).split('\n')).toHaveLength(3);
  });

  it('a real read after a commented example is still found', () => {
    const found = run(
      `-- current_setting('a', true) = 'on'\nSELECT current_setting('b', true) = 'on';`,
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.guc).toBe('b');
    expect(found[0]?.line).toBe(2);
  });
});
