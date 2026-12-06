import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

/** PC/C2: the db-migrate workflow is a production control, so its structure is pinned in the normal run. */
const ROOT = join(import.meta.dirname, '../../..');
const source = readFileSync(join(ROOT, '.github/workflows/db-migrate.yml'), 'utf8');
interface Step {
  name?: string;
  id?: string;
  if?: string;
  run?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Job {
  if?: string;
  env?: Record<string, string>;
  environment?: string;
  needs?: string | string[];
  'timeout-minutes'?: number;
  steps: Step[];
}
const wf = parse(source) as {
  on: object;
  permissions: object;
  concurrency: object;
  jobs: Record<string, Job>;
};
const job = (name: string): Job => {
  const j = wf.jobs[name];
  if (!j) throw new Error(`no job ${name}`);
  return j;
};
const steps = (name: string): Step[] => job(name).steps;
const runs = (name: string): string =>
  steps(name)
    .map((s) => s.run ?? '')
    .join('\n');
const JOBS = ['gate', 'plan', 'apply', 'verify'];
const INSTALL_JOBS = ['plan', 'apply', 'verify'];
const apply = steps('apply');
const gate = steps('gate');
const at = (list: Step[], name: string): number => list.findIndex((s) => s.name?.startsWith(name));
const firstSecret = (list: Step[]): number =>
  list.findIndex((s) => JSON.stringify(s).includes('secrets.'));

/** The exact gate expression. Any edit to it fails here, so the production gate cannot be quietly weakened. */
const APPLY_IF =
  "github.ref == 'refs/heads/main' && inputs.mode == 'apply' && inputs.confirm == 'apply-production'";

describe('C-3: the docs mirror is byte-identical to the workflow', () => {
  it('backend/docs/db-migrate.workflow.yml equals .github/workflows/db-migrate.yml', () => {
    expect(readFileSync(join(ROOT, 'backend/docs/db-migrate.workflow.yml'), 'utf8')).toBe(source);
  });
});

describe('PC: db-migrate workflow structure', () => {
  it('is dispatch-only, read-only at top level, one fixed serial group', () => {
    expect(Object.keys(wf.on)).toEqual(['workflow_dispatch']);
    expect(wf.permissions).toEqual({ contents: 'read' });
    expect(wf.concurrency).toEqual({ group: 'db-migrate-production', 'cancel-in-progress': false });
  });

  it('guards every job to main and caps it at 15 minutes', () => {
    for (const name of JOBS) {
      expect(job(name).if).toContain("github.ref == 'refs/heads/main'");
      expect(job(name)['timeout-minutes']).toBe(15);
    }
    for (const name of ['plan', 'apply', 'verify', 'gate']) {
      expect(steps(name)[0]?.run).toContain('refs/heads/main');
    }
  });

  it('pins the apply gate exactly: its if, and its confirmation check', () => {
    expect(job('apply').if).toBe(APPLY_IF);
    expect(job('gate').if).toBe(APPLY_IF);
    expect(steps('apply')[0]?.run).toContain('apply-production');
  });

  it('keeps the APPLY_ENABLED gate, the MR1_CLOSED check and the backup check in the no-secret gate job', () => {
    expect(job('gate').environment).toBeUndefined();
    expect(JSON.stringify(gate)).not.toContain('secrets.');
    expect(at(gate, 'APPLY_ENABLED gate')).toBeGreaterThan(at(gate, 'Checked-out commit'));
    expect(runs('gate')).toContain('-f backend/db/APPLY_ENABLED');
    expect(gate[at(gate, 'MR-1 gate')]?.env?.['MR1_CLOSED']).toBe('${{ vars.MR1_CLOSED }}');
    expect(runs('gate')).toContain('"$MR1_CLOSED" != "true"');
    expect(runs('gate')).toContain('"$CONFIRM" != "apply-production"');
    expect(runs('gate')).toContain('"$BACKUP_REF" =~ ^[a-z0-9]');
  });

  it('splits the environments and the needs graph: plan and verify use production-plan, apply uses production', () => {
    expect(job('plan').environment).toBe('production-plan');
    expect(job('verify').environment).toBe('production-plan');
    expect(job('apply').environment).toBe('production');
    expect(job('apply').needs).toEqual(['plan', 'gate']);
    expect(job('verify').needs).toBe('apply');
  });

  it('keeps every secret in its own job; apply sees only the migrator URL, and the plan URL never reaches it', () => {
    expect(JSON.stringify(job('apply').env ?? {})).not.toContain('secrets.');
    expect(JSON.stringify(steps('apply'))).not.toContain('MIGRATION_PLAN_DATABASE_URL');
    expect(apply.find((s) => s.name === 'Apply migrations')?.env?.['MIGRATION_DATABASE_URL']).toBe(
      '${{ secrets.MIGRATION_DATABASE_URL }}',
    );
    for (const name of JOBS) {
      expect(JSON.stringify(job(name).env ?? {})).not.toContain('secrets.');
      expect(runs(name)).not.toContain('${{');
    }
  });

  it('runs the fail-closed apply preflight before any migration, and logs MR1_CLOSED and the preflight result', () => {
    const preflight = at(apply, 'MR-1 preflight');
    expect(preflight).toBeGreaterThan(-1);
    expect(preflight).toBeLessThan(at(apply, 'Apply migrations'));
    expect(apply[preflight]?.run).toContain('pnpm db:migrate --preflight-only');
    expect(at(apply, 'MR-1 gate at apply time')).toBe(1);
    expect(at(apply, 'MR-1 gate at apply time')).toBeLessThan(firstSecret(apply));
    const summary = apply.find((s) => s.name === 'Step summary (always)');
    expect(summary?.if).toBe('always()');
    expect(summary?.env?.['MR1_CLOSED']).toBe('${{ vars.MR1_CLOSED }}');
    expect(summary?.env?.['PREFLIGHT']).toBe('${{ steps.preflight.outcome }}');
    expect(runs('apply')).toContain('>> "$GITHUB_STEP_SUMMARY"');
  });

  it('checks out the exact sha in every job and fails unless HEAD is GITHUB_SHA', () => {
    for (const name of JOBS) {
      const checkout = steps(name).find((s) => s.uses?.startsWith('actions/checkout@'));
      expect(checkout?.with).toEqual({ ref: '${{ github.sha }}', 'persist-credentials': false });
      expect(runs(name)).toContain('git rev-parse HEAD)" = "$GITHUB_SHA"');
    }
  });

  it('pins actions to full SHAs, requires Node 24 from .nvmrc, installs with --ignore-scripts', () => {
    for (const name of JOBS) {
      for (const s of steps(name)) {
        if (s.uses) expect(s.uses).toMatch(/@[0-9a-f]{40}$/);
        if (s.uses?.startsWith('actions/setup-node@')) {
          expect(s.with?.['node-version-file']).toBe('backend/.nvmrc');
        }
      }
    }
    for (const name of INSTALL_JOBS) {
      expect(runs(name)).toContain('process.versions.node.split');
      expect(runs(name)).toContain('pnpm install --frozen-lockfile --ignore-scripts');
    }
  });

  it('keeps the pnpm cache out of apply, verify and the plan job', () => {
    for (const name of ['plan', 'apply', 'verify']) {
      const setup = steps(name).find((s) => s.uses?.startsWith('actions/setup-node@'));
      expect(JSON.stringify(setup?.with ?? {})).not.toContain('cache');
    }
  });

  it('masks host, user, password and database name of the URLs before use', () => {
    for (const name of ['plan', 'apply', 'verify']) {
      expect(runs(name)).toContain('d(u.password)');
      expect(runs(name)).toContain('d(u.pathname.slice(1))');
      expect(runs(name)).toContain('::add-mask::');
    }
  });

  it('runs the plan without --fail-if-pending, and the verify plan with it, before the golden check', () => {
    expect(runs('plan')).not.toContain('--fail-if-pending');
    expect(runs('verify')).toContain('pnpm db:plan --fail-if-pending');
    expect(runs('verify').indexOf('pnpm db:plan --fail-if-pending')).toBeLessThan(
      runs('verify').indexOf('pnpm db:golden'),
    );
  });

  it('does not add backend/db/APPLY_ENABLED in this change', () => {
    expect(existsSync(join(ROOT, 'backend/db/APPLY_ENABLED'))).toBe(false);
  });
});
