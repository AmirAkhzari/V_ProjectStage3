/**
 * CI guard: a skipped or todo test must be listed here, or CI fails.
 * Reads the vitest JSON report (`--reporter=json`). Pure logic is exported for unit tests.
 *
 * Why: a suite that quietly skips in CI reports green while proving nothing. Docker-backed suites
 * already fail when Docker is missing (containers.ts rethrows), so this guards the remaining gap.
 */

/** Files whose skips are intentional. Keep this list short; every entry needs a reason. */
export const ALLOWED_SKIPPED_FILES = new Map([
  // Whole-file describe.skip (A15/A34/A35 subscription purchase) pending its own requirement.
  [
    'tests/integration/a15-subscription-checkout.test.ts',
    'skipped: describe.skip, pending A15/A34/A35',
  ],
]);

/** Files whose todo tests are intentional. B81 is pending until the Admin app calls its cancel route. */
export const ALLOWED_TODO_FILES = new Map([
  ['tests/integration/b81-cancel-race.test.ts', 'todo: B81 pending (no Admin cancel call)'],
]);

/**
 * @param {{ testResults: Array<{ name: string, assertionResults: Array<{ fullName: string, status: string }> }> }} report
 * @returns {string[]} one message per unexpected skipped or todo test; empty when clean.
 */
export function findUnexpectedSkips(report) {
  if (!report || !Array.isArray(report.testResults)) {
    throw new Error('check-test-skips: report has no testResults array');
  }
  const problems = [];
  for (const file of report.testResults) {
    const rel = file.name.replace(/^.*?\/(tests\/)/, '$1');
    for (const test of file.assertionResults ?? []) {
      if (test.status === 'skipped' && !ALLOWED_SKIPPED_FILES.has(rel)) {
        problems.push(`skipped: ${rel} > ${test.fullName}`);
      }
      if (test.status === 'todo' && !ALLOWED_TODO_FILES.has(rel)) {
        problems.push(`todo: ${rel} > ${test.fullName}`);
      }
    }
  }
  return problems;
}

async function main() {
  const { readFileSync } = await import('node:fs');
  const path = process.argv[2];
  if (!path) throw new Error('usage: node scripts/check-test-skips.mjs <vitest-report.json>');
  const report = JSON.parse(readFileSync(path, 'utf8'));
  const problems = findUnexpectedSkips(report);
  if (problems.length > 0) {
    console.error(`check-test-skips: ${problems.length} unexpected skipped/todo test(s):`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  const total = report.testResults.reduce((n, f) => n + (f.assertionResults?.length ?? 0), 0);
  console.log(`check-test-skips ok (${total} test(s) reported, no unexpected skips)`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
