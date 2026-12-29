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
  'working-directory'?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Job {
  if?: string;
  env?: Record<string, string>;
  environment?: string;
  defaults?: { run?: { 'working-directory'?: string } };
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

  it('runs pre-checkout shell steps and the always-run summary from the existing workspace', () => {
    for (const name of JOBS) {
      const list = steps(name);
      const checkout = list.findIndex((step) => step.uses?.startsWith('actions/checkout@'));
      expect(checkout).toBeGreaterThan(-1);
      for (const step of list.slice(0, checkout)) {
        if (!step.run) continue;
        const directory =
          step['working-directory'] ?? job(name).defaults?.run?.['working-directory'];
        expect([undefined, '.']).toContain(directory);
      }
    }
    expect(apply.find((step) => step.name === 'Step summary (always)')?.['working-directory']).toBe(
      '.',
    );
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

/**
 * A-36-3: the gate and apply checks are pinned by their exact `run:` text, in the workflow and in the mirror.
 * A change to a comparison, an exit code or an appended `|| true` changes the text and fails here.
 */
const mirrorSource = readFileSync(join(ROOT, 'backend/docs/db-migrate.workflow.yml'), 'utf8');
const COPIES: Array<[string, string]> = [
  ['workflow', source],
  ['mirror', mirrorSource],
];
const stepRun = (text: string, jobName: string, match: (s: Step) => boolean): string => {
  const doc = parse(text) as { jobs: Record<string, Job> };
  const step = doc.jobs[jobName]?.steps.find(match);
  if (!step || step.run === undefined) throw new Error(`no run step in ${jobName}`);
  return step.run;
};
const byName = (prefix: string) => (s: Step) => s.name?.startsWith(prefix) === true;
const byId = (id: string) => (s: Step) => s.id === id;

const PINNED: Array<{ label: string; job: string; match: (s: Step) => boolean; run: string }> = [
  {
    label: 'gate: APPLY_ENABLED file must exist (exit 1 when absent)',
    job: 'gate',
    match: byName('APPLY_ENABLED gate'),
    run: [
      'if [ ! -f backend/db/APPLY_ENABLED ]; then',
      '  echo "::error::Refusing to apply: backend/db/APPLY_ENABLED is not committed in this sha."',
      '  exit 1',
      'fi',
      '',
    ].join('\n'),
  },
  {
    label: 'gate: MR1_CLOSED must equal true (exit 1 otherwise)',
    job: 'gate',
    match: byName('MR-1 gate ('),
    run: [
      'if [ "$MR1_CLOSED" != "true" ]; then',
      '  echo "::error::Refusing to apply: MR-1 is not closed (repo variable MR1_CLOSED must be \'true\')."',
      '  exit 1',
      'fi',
      '',
    ].join('\n'),
  },
  {
    label: 'apply: MR1_CLOSED re-check, before any secret is read',
    job: 'apply',
    match: byName('MR-1 gate at apply time'),
    run: `test "$MR1_CLOSED" = "true" || { echo "::error::MR1_CLOSED is not 'true'."; exit 1; }`,
  },
  {
    label: 'apply: preflight must print the marker, or the step fails',
    job: 'apply',
    match: byId('preflight'),
    run: [
      'set -o pipefail',
      'pnpm db:migrate --preflight-only 2>&1 | tee "$RUNNER_TEMP/preflight.txt"',
      '# The marker proves the preflight passed and nothing was applied. Without it, this step fails.',
      `grep -qxF 'MR-1 preflight passed; nothing applied' "$RUNNER_TEMP/preflight.txt" || { echo "::error::MR-1 preflight did not report success; refusing to continue."; exit 1; }`,
      '',
    ].join('\n'),
  },
  {
    label: 'apply: migrate must print the marker, or the step fails',
    job: 'apply',
    match: byId('apply'),
    run: [
      'set -o pipefail',
      'pnpm db:migrate 2>&1 | tee "$RUNNER_TEMP/apply.txt"',
      '# Without the marker, the step fails: a silent exit 0 is not a success.',
      `grep -qxF 'migrations applied' "$RUNNER_TEMP/apply.txt" || { echo "::error::migrate did not report 'migrations applied'; not reporting success."; exit 1; }`,
      '',
    ].join('\n'),
  },
];

describe('A-36-3: gate and apply checks are pinned by exact run text, in both copies', () => {
  for (const [copy, text] of COPIES) {
    for (const pin of PINNED) {
      it(`${copy}: ${pin.label}`, () => {
        expect(stepRun(text, pin.job, pin.match)).toBe(pin.run);
      });
    }
  }
});

/**
 * N-36-6 / item 7: the gate steps are never advisory. Matched by name in every job, so either copy is caught.
 * Returns the problems found, and how many gate steps were seen.
 */
type Doc = { jobs: Record<string, { steps: (Step & { 'continue-on-error'?: unknown })[] }> };
const GATE_STEP = /^(APPLY_ENABLED gate|MR-1 gate|MR-1 preflight)/;
function gateCheck(doc: Doc): { problems: string[]; seen: number } {
  const problems: string[] = [];
  let seen = 0;
  for (const [jobName, job] of Object.entries(doc.jobs)) {
    for (const step of job.steps) {
      if (!step.name || !GATE_STEP.test(step.name)) continue;
      seen += 1;
      if ('continue-on-error' in step) problems.push(`${jobName}/${step.name}: continue-on-error`);
      if (step.if !== undefined) problems.push(`${jobName}/${step.name}: if=${step.if}`);
    }
  }
  return { problems, seen };
}
/** A copy of the workflow with `mutate` applied to every gate step. */
const mutateGates = (mutate: (step: Step & { 'continue-on-error'?: unknown }) => void): Doc => {
  const doc = structuredClone(wf) as unknown as Doc;
  for (const job of Object.values(doc.jobs)) {
    for (const step of job.steps) if (step.name && GATE_STEP.test(step.name)) mutate(step);
  }
  return doc;
};

describe('db-migrate gate steps are never advisory (N-36-6, item 7)', () => {
  it('the committed workflow has the gate steps, with no continue-on-error and no if:', () => {
    const { problems, seen } = gateCheck(wf as unknown as Doc);
    expect(seen).toBeGreaterThanOrEqual(4);
    expect(problems).toEqual([]);
  });

  it('fails when continue-on-error: true is set on every gate step (both copies)', () => {
    const { problems } = gateCheck(mutateGates((step) => (step['continue-on-error'] = true)));
    expect(problems.length).toBeGreaterThanOrEqual(4);
  });

  it('fails when if: false is set on every gate step (both copies)', () => {
    const { problems } = gateCheck(mutateGates((step) => (step.if = 'false')));
    expect(problems.length).toBeGreaterThanOrEqual(4);
  });

  it('fails when only the apply-time MR-1 copy is made advisory', () => {
    const doc = structuredClone(wf) as unknown as Doc;
    const apply = Object.values(doc.jobs)
      .flatMap((j) => j.steps)
      .find((s) => s.name?.startsWith('MR-1 gate at apply time'));
    expect(apply).toBeDefined();
    apply!['continue-on-error'] = true;
    expect(gateCheck(doc).problems).toEqual([expect.stringContaining('continue-on-error')]);
  });
});
