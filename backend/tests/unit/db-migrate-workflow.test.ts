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
const JOBS = Object.keys(wf.jobs);
const apply = steps('apply');
const index = (name: string): number => apply.findIndex((s) => s.name?.startsWith(name));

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
      expect(steps(name)[0]?.run).toContain('refs/heads/main');
    }
  });

  it('puts the production environment on apply only, and gates apply on plan and confirmation', () => {
    expect(job('plan').environment).toBeUndefined();
    expect(job('apply').environment).toBe('production');
    expect(job('apply').needs).toBe('plan');
    expect(job('apply').if).toContain(
      "inputs.mode == 'apply' && inputs.confirm == 'apply-production'",
    );
    expect(steps('apply')[0]?.run).toContain('apply-production');
  });

  it('keeps secrets out of job-level env, inputs out of run:, and each secret in its own job', () => {
    for (const name of JOBS) {
      expect(JSON.stringify(job(name).env ?? {})).not.toContain('secrets.');
      expect(runs(name)).not.toContain('${{');
    }
    expect(JSON.stringify(steps('plan'))).not.toContain('secrets.MIGRATION_DATABASE_URL');
    expect(apply.find((s) => s.name === 'Apply migrations')?.env?.['MIGRATION_DATABASE_URL']).toBe(
      '${{ secrets.MIGRATION_DATABASE_URL }}',
    );
  });

  it('runs the MR-1 gate and backup validation before any step that touches a secret', () => {
    const firstSecret = apply.findIndex((s) => JSON.stringify(s).includes('secrets.'));
    expect(index('MR-1 gate')).toBeGreaterThan(-1);
    expect(index('MR-1 gate')).toBeLessThan(firstSecret);
    expect(index('Validate backup reference')).toBeLessThan(firstSecret);
    expect(apply[index('MR-1 gate')]?.env?.['MR1_CLOSED']).toBe('${{ vars.MR1_CLOSED }}');
    expect(runs('apply')).toContain('"$BACKUP_REF" =~ ^[a-z0-9]');
  });

  it('pins actions to full SHAs, checks out main without credentials, and requires Node 24 from .nvmrc', () => {
    for (const name of JOBS) {
      for (const s of steps(name)) {
        if (s.uses) expect(s.uses).toMatch(/@[0-9a-f]{40}$/);
        if (s.uses?.startsWith('actions/checkout@')) {
          expect(s.with).toEqual({ ref: 'main', 'persist-credentials': false });
        }
        if (s.uses?.startsWith('actions/setup-node@')) {
          expect(s.with?.['node-version-file']).toBe('backend/.nvmrc');
        }
      }
      expect(runs(name)).toContain('process.versions.node.split');
      expect(runs(name)).toContain('pnpm install --frozen-lockfile --ignore-scripts');
    }
  });

  it('runs the PM-2 drift check after apply', () => {
    const names = apply.map((s) => s.name);
    expect(names.indexOf('Apply migrations')).toBeLessThan(
      names.indexOf('Post-apply security golden check (drift fails the run)'),
    );
    expect(runs('apply')).toContain('pnpm db:golden');
  });
});
