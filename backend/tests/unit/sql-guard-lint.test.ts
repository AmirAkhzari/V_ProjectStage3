import { describe, expect, it } from 'vitest';
// @ts-expect-error — plain-JS lint module, no type declarations; exercised behaviourally here.
import { classify, isExemptMigration, stripComments } from '../../scripts/sql-guard-classify.mjs';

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

/**
 * MR1-9: safe only when the default is a plain literal, directly compared with = or IS NOT DISTINCT
 * FROM to another plain literal that differs case-insensitively. Confirmed on PG16 that a matching
 * default bypasses the guard when the GUC is unset.
 */
describe('MR1-9: only a fail-closed plain-literal COALESCE comparison passes', () => {
  const one = (sql: string, file?: string): Finding => {
    const found = (file === undefined ? classify(sql) : classify(sql, file)) as Finding[];
    expect(found).toHaveLength(1);
    return found[0] as Finding;
  };

  const unsafeForms: [string, string][] = [
    ["E'on' default", "SELECT COALESCE(current_setting('g', true), E'on') = 'on';"],
    ["'on'::text default", "SELECT COALESCE(current_setting('g', true), 'on'::text) = 'on';"],
    ['a cast after COALESCE', "SELECT COALESCE(current_setting('g', true), 'off')::text = 'on';"],
    ['lower() wrapper', "SELECT lower(COALESCE(current_setting('g', true), 'off')) = 'on';"],
    ['trim() wrapper', "SELECT trim(COALESCE(current_setting('g', true), 'off')) = 'off';"],
    ['an IN list', "SELECT COALESCE(current_setting('g', true), 'off') IN ('on', 'yes');"],
    [
      "reversed 'on' = COALESCE(x,'on')",
      "SELECT 'on' = COALESCE(current_setting('g', true), 'on');",
    ],
    [
      "COALESCE(x,'true')::boolean",
      "SELECT COALESCE(current_setting('g', true), 'true')::boolean;",
    ],
    ['<> instead of =', "SELECT COALESCE(current_setting('g', true), 'off') <> 'on';"],
    [
      'IS DISTINCT FROM instead of IS NOT',
      "SELECT COALESCE(current_setting('g', true), 'off') IS DISTINCT FROM 'on';",
    ],
  ];
  for (const [label, sql] of unsafeForms) {
    it(`rejects ${label}`, () => {
      expect(one(sql).safe).toBe(false);
    });
  }

  it('rejects a default equal to the compared value case-insensitively', () => {
    expect(one("SELECT COALESCE(current_setting('g', true), 'ON') = 'on';").category).toBe(
      'UNSAFE:coalesce-default-matches',
    );
  });

  it('accepts = and IS NOT DISTINCT FROM with differing plain literals', () => {
    for (const sql of [
      "SELECT COALESCE(current_setting('g', true), 'off') = 'on';",
      "SELECT COALESCE(current_setting('g', true), 'off') IS NOT DISTINCT FROM 'on';",
    ]) {
      expect(one(sql).category).toBe('safe:coalesce');
    }
  });
});

describe('MR1-9: the value-read allowlist is file-scoped and shape-exact', () => {
  const FILE = 'src/platform/db/migrate.ts';
  const read = (body: string): string => `const q = \`${body}\`;`;
  const shape = "SELECT COALESCE(current_setting('g', true), '') AS setting";

  it('allows the bare SELECT-list value read in the allowlisted file', () => {
    const found = classify(read(shape), FILE) as Finding[];
    expect(found[0]?.category).toBe('safe:allowlisted-value-read');
    expect(found[0]?.safe).toBe(true);
  });

  it('refuses the identical shape in any other file', () => {
    expect((classify(read(shape), 'src/other.ts') as Finding[])[0]?.safe).toBe(false);
  });

  for (const context of [
    `${shape} FROM t WHERE id = 1`,
    `CREATE POLICY p ON t USING (${shape})`,
    `SELECT CASE WHEN (${shape}) = 'on' THEN 1 END`,
    `${shape} FROM t CHECK (x)`,
  ]) {
    it(`refuses the shape inside a decision context: ${context.slice(0, 40)}`, () => {
      expect((classify(read(context), FILE) as Finding[])[0]?.safe).toBe(false);
    });
  }

  it('refuses a bare COALESCE with a non-empty default even in the allowlisted file', () => {
    const body = "SELECT COALESCE(current_setting('g', true), 'off') AS setting";
    expect((classify(read(body), FILE) as Finding[])[0]?.safe).toBe(false);
  });
});

describe('MR1-12 / L-29-R3: exemption is an exact db/migrations/<name> match', () => {
  const fixture = { pinned: { '0001_a.sql': 'h', '0030_b.sql': 'h' }, lintExemptThrough: 29 };
  const cases: [string, boolean][] = [
    ['db/migrations/0001_a.sql', true], // pinned, at or below the boundary
    ['db/migrations/0030_b.sql', false], // pinned but above the boundary
    ['db/migrations/backup/0001_a.sql', false], // subfolder copy
    ['db/migrations/a/b/0001_a.sql', false], // deeper subfolder
    ['db/migrations/0002_unpinned.sql', false], // not pinned
    ['db/0001_a.sql', false], // outside the directory
    ['src/0001_a.sql', false],
  ];
  for (const [label, expected] of cases) {
    it(`${expected ? 'exempts' : 'lints'} ${label}`, () => {
      expect(isExemptMigration(label, fixture)).toBe(expected);
    });
  }
});
