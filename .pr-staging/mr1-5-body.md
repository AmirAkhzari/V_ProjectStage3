# MR1-5 — frozen-guard: authoritative freeze check

**The real guard is the `frozen-guard` job** (`.github/workflows/frozen-guard.yml`, job name exactly `frozen-guard`). It runs on `pull_request_target` (types `opened`, `synchronize`, `reopened`, `edited`; base `main`) and on `push` to `main`. The `pnpm lint:frozen` step inside `backend-ci` is **an early warning only**: it runs the PR's own copy of the script, so a PR can edit it. Do not treat a green `lint:frozen` as the freeze.

No frozen migration (`0000`–`0030`) is edited. Contract v1.2.0 is unchanged (`e3dc40d5a8755d2639b77415f321bf9b7c852a7f6e4f3bb23c5102165e054601`). The pin fixture is unchanged. `backend-ci.yml` is **not** touched. No secrets, no environment, no cache.

## Files

| Path | Change |
| --- | --- |
| `.github/workflows/frozen-guard.yml` | new workflow, 65 lines |
| `backend/scripts/check-frozen-base.mjs` | new checker, Node builtins only |
| `backend/tests/unit/frozen-base-lint.test.ts` | new tests, 60 cases; authoritative cases run against real throwaway git repos |
| `backend/package.json` | `lint:frozen` script and its entry in the `lint` chain |

## The job and its security model

**Runs the BASE copy only.** `actions/checkout` is pinned to a full sha (`11d5960a…`, v4.4.0) with `ref` = `pull_request.base.sha` (or `github.sha` on push), `fetch-depth: 0`, `persist-credentials: false`. The PR head is **never checked out, installed, built, or executed**. It is fetched as git objects only (`git fetch --no-write-fetch-head`) and read with `git ls-tree`, `git cat-file`, `git show` and `git diff`.

**No PR text in the shell.** Shas and the base ref reach the shell only through `env:`. No `${{ github.event.pull_request.* }}` appears inside any `run:` block.

**Permissions:** `contents: read` only. No `if:` skip, no `continue-on-error`, `set -euo pipefail` everywhere, and `timeout-minutes: 10`.

**Diff range:** pull_request_target uses `merge-base(base.sha, head.sha)..head.sha`. Push to `main` uses `event.before..event.after`. A missing sha, the zero sha, a sha that cannot be fetched, a shallow checkout, or a missing merge-base **exits non-zero**. This closes L-32-1: a push to main with an empty frozen diff is now compared against `before`, not skipped.

**Base must be main.** `FG_BASE_REF` (from `github.base_ref`) must match `^main$` on `pull_request_target`, including on `edited`, or the job fails.

**Logged:** the base sha, the merge-base sha, and the sha256 of the guard script that ran.

## What fails, and what only warns

| Control | Behaviour |
| --- | --- |
| T-1 check-name spoofing | **Fails** if any other workflow in the head tree defines a job or check named `frozen-guard`. |
| GUARD-CHANGED | **Warns** for any change under `.github/workflows/**` and for the other guard files. |
| T-2 protected controls | **Fails** on any change to `frozen-guard.yml`, `check-frozen-base.mjs` (its only imports are Node builtins), the pin fixture, `backend-ci.yml`, or `_journal.json`. |
| Frozen migration edited or deleted | **Fails**. |
| Fixture hash changed, entry removed, or `lintExemptThrough` raised | **Fails**. |
| T-4 head-tree bytes | **Fails** if any pinned migration's blob in the **head tree** does not hash (sha256) to the base pin. The diff alone is not trusted. |
| Missing or unreadable base fixture | **Fails**. It is never treated as "no pins". |
| Submodule (gitlink) anywhere in the head tree | **Fails**. |
| Head has no readable fixture | **Fails**. |

Adding a new migration file that is not pinned is allowed by the diff rules. See the consequence below.

**T-3 git hardening:** every git call runs with `-c core.hooksPath=/dev/null`. Diffs use `--no-textconv --no-ext-diff --no-renames --no-color`. Paths are parsed from `-z` output as data, and no shell is involved. The head's `.gitattributes` and `.gitmodules` are never read or honoured.

**T-5:** no `actions/cache`, no `setup-node` cache. Node is the runner's own binary, and the checker uses builtins only.

## Consequence to decide before merge

The fixture says new migrations must be **added to `pinned`**. Under T-2, **any change to the fixture fails the job**. That means **every future PR that adds a migration will fail `frozen-guard` by design** until someone decides how to permit it. The options are: (a) allow pure additions of new `pinned` keys with every existing entry unchanged, or (b) keep the strict rule and require a maintainer override for each new migration. This PR implements (b), as specified. Please decide before the first migration after this merges.

## Bootstrap and acceptance

The workflow file exists only on the base once this PR merges. A `pull_request_target` workflow runs the base copy, so **this PR cannot exercise the job itself**. Acceptance is a throwaway PR after merge that:

1. edits migration `0030`;
2. re-pins `0030` in the fixture; and
3. adds `exit(0)` to the checker.

**The `frozen-guard` job must fail on that PR.** Until that run is green-as-expected, the freeze is verified only by the local evidence below. Nothing here is a claim about a CI run that has not happened.

## Local verification (off `origin/main` `28c8968`)

* `pnpm typecheck` — exit 0
* `pnpm lint` — exit 0 (eslint, prettier, deps, structure, SQL guard 301 files, `lint:frozen`)
* `prettier --check` on the workflow, checker and tests — clean
* `frozen-base-lint.test.ts` — **60 passed**; `migration-immutability.test.ts` — **37 passed**, no re-pin
* full unit project — **611 passed**
* **Forced-fail mutation:** disabling the T-4 blob check makes `fails when the base pin does not match the frozen bytes in the head tree (T-4)` fail; restored, all 60 pass.
* Authoritative CLI: a no-op PR passes and logs base, merge-base and guard sha256; a zero base sha, and a base ref other than `main`, each exit 1.
* A real depth-1 clone is refused as shallow.
* The workflow was checked as YAML: triggers, `permissions`, job name, a full-sha pin on the only `uses:`, and no `${{ }}` inside any `run:`. **actionlint could not be run** because its binary download is blocked in this environment. Treat this as unvalidated until CI runs it.

## Not claimed

No CI run is quoted for this payload. The line that will appear in the job log is `frozen-guard ok (base <sha>, merge-base <sha>, N changed path(s) compared, 31 pinned, exempt<=29)`. Quote that from the throwaway run, not from this PR. No review is claimed.
