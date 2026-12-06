import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

/** PC: the db-migrate workflow is a production control, so its structure is pinned in the normal run. */
const ROOT = join(import.meta.dirname, '../../..');
const source = readFileSync(join(ROOT, '.github/workflows/db-migrate.yml'), 'utf8');
interface Step {
  name?: string;
  run?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Job {
  if?: string;
  env?: Record<string, string>;
  environment?: string;
  needs?: string;
  'timeout-minutes'?: number;
  steps: Step[];
}
const wf = parse(source) as {
  on: object;
  permissions: object;
  concurrency: object;
  jobs: Record<string, Job>;
};
const job = (name: string): Job =>
  wf.jobs[name] ??
  (() => {
    throw new Error(`no job ${name}`);
  })();
const steps = (name: string): Step[] => job(name).steps;
const runs = (name: string): string =>
  steps(name)
    .map((s) => s.run ?? '')
    .join('\n');
const JOBS = ['plan', 'apply', 'verify'];
const apply = steps('apply');
const at = (list: Step[], name: string): number => list.findIndex((s) => s.name?.startsWith(name));
const secretSteps = (list: Step[]): number =>
  list.findIndex((s) => JSON.stringify(s).includes('secrets.'));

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

  it('guards every job to main, caps it at 15 minutes, and checks the ref in its first step', () => {
    for (const name of JOBS) {
      expect(job(name).if).toContain("github.ref == 'refs/heads/main'");
      expect(job(name)['timeout-minutes']).toBe(15);
    }
    expect(steps('plan')[0]?.run).toContain('refs/heads/main');
    expect(steps('verify')[0]?.run).toContain('refs/heads/main');
    expect(steps('apply')[0]?.run).toContain('refs/heads/main');
  });

  it('splits the environments: plan and verify use production-plan, apply uses production', () => {
    expect(job('plan').environment).toBe('production-plan');
    expect(job('verify').environment).toBe('production-plan');
    expect(job('apply').environment).toBe('production');
    expect(job('apply').needs).toBe('plan');
    expect(job('verify').needs).toBe('apply');
    expect(job('apply').if).toContain(
      "inputs.mode == 'apply' && inputs.confirm == 'apply-production'",
    );
    expect(steps('apply')[0]?.run).toContain('apply-production');
  });

  it('keeps the plan URL in its environment only; apply never sees it', () => {
    const plan = 'MIGRATION_PLAN_DATABASE_URL';
    expect(JSON.stringify(steps('apply'))).not.toContain(plan);
    expect(JSON.stringify(job('apply').env ?? {})).not.toContain('secrets.');
    for (const name of JOBS) {
      expect(JSON.stringify(job(name).env ?? {})).not.toContain('secrets.');
      expect(runs(name)).not.toContain('${{');
    }
    expect(apply.find((s) => s.name === 'Apply migrations')?.env?.['MIGRATION_DATABASE_URL']).toBe(
      '${{ secrets.MIGRATION_DATABASE_URL }}',
    );
  });

  it('gates apply before any secret: confirmation, checkout, APPLY_ENABLED, MR-1 gate, backup ref', () => {
    const first = secretSteps(apply);
    expect(at(apply, 'Ref and confirmation guard')).toBe(0);
    expect(at(apply, 'APPLY_ENABLED gate')).toBeGreaterThan(at(apply, 'Checked-out commit'));
    expect(at(apply, 'APPLY_ENABLED gate')).toBeLessThan(first);
    expect(at(apply, 'MR-1 gate')).toBeLessThan(first);
    expect(at(apply, 'Validate backup reference')).toBeLessThan(first);
    expect(apply[at(apply, 'MR-1 gate')]?.env?.['MR1_CLOSED']).toBe('${{ vars.MR1_CLOSED }}');
    expect(runs('apply')).toContain('db/APPLY_ENABLED');
    expect(runs('apply')).toContain('"$BACKUP_REF" =~ ^[a-z0-9]');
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
      expect(runs(name)).toContain('process.versions.node.split');
      expect(runs(name)).toContain('pnpm install --frozen-lockfile --ignore-scripts');
    }
  });

  it('keeps the pnpm cache out of apply and verify', () => {
    for (const name of ['apply', 'verify']) {
      const setup = steps(name).find((s) => s.uses?.startsWith('actions/setup-node@'));
      expect(JSON.stringify(setup?.with ?? {})).not.toContain('cache');
    }
  });

  it('masks host, user, password and database name of both URLs before use', () => {
    for (const name of JOBS) {
      expect(runs(name)).toContain('d(u.password)');
      expect(runs(name)).toContain('d(u.pathname.slice(1))');
      expect(runs(name)).toContain('::add-mask::');
    }
  });

  it('runs the plan without --fail-if-pending before apply, and the verify plan with it, then the golden check', () => {
    expect(runs('plan')).not.toContain('--fail-if-pending');
    expect(runs('verify')).toContain('pnpm db:plan --fail-if-pending');
    expect(runs('verify')).toContain('pnpm db:golden');
    expect(runs('verify').indexOf('pnpm db:plan --fail-if-pending')).toBeLessThan(
      runs('verify').indexOf('pnpm db:golden'),
    );
  });
});
