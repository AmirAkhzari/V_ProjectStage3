# MR1-5 — ready-to-apply handover

This session is pinned to one branch (`arena/c10f187b-v-projectstage3`, PR #32), so I cannot create or push the MR1-5 branch myself. This folder is committed to that branch as a single TEMP commit so you can fetch it. It will be removed in a follow-up commit.

## Files

| Path | What it is |
| --- | --- |
| `.pr-staging/mr1-5.patch` | The whole PR: **4 files, 1011 changed lines** (65 workflow, 3 `package.json`, 409 checker, 534 tests). Applies cleanly to `origin/main` `28c8968`. |
| `.pr-staging/mr1-5-body.md` | PR description, ready to paste. |
| `.pr-staging/mr1-5-README.md` | This file. |

## To open it

```bash
git fetch origin arena/c10f187b-v-projectstage3
git switch -c mr1-5-frozen-guard origin/main
git show origin/arena/c10f187b-v-projectstage3:.pr-staging/mr1-5.patch > /tmp/mr1-5.patch
git show origin/arena/c10f187b-v-projectstage3:.pr-staging/mr1-5-body.md > /tmp/mr1-5-body.md
git apply /tmp/mr1-5.patch
git add .github/workflows/frozen-guard.yml \
        backend/scripts/check-frozen-base.mjs \
        backend/tests/unit/frozen-base-lint.test.ts \
        backend/package.json
git commit -m "MR1-5: frozen-guard, the authoritative freeze check"
git push -u origin mr1-5-frozen-guard
gh pr create --base main --title "MR1-5" --body-file /tmp/mr1-5-body.md
```

Do not `git add` the `.pr-staging/` files on the MR1-5 branch.

## Verify before you open it

```bash
git apply --check .pr-staging/mr1-5.patch   # against a clean origin/main 28c8968
git apply --numstat .pr-staging/mr1-5.patch
```

Expected numstat: `65 0 .github/workflows/frozen-guard.yml`, `2 1 backend/package.json`, `409 0 backend/scripts/check-frozen-base.mjs`, `534 0 backend/tests/unit/frozen-base-lint.test.ts`.

## Already verified locally (off `origin/main` `28c8968`)

* `pnpm typecheck` exit 0; `pnpm lint` exit 0; prettier clean on all changed files
* `frozen-base-lint.test.ts` 60 passed; `migration-immutability.test.ts` 37 passed; full unit project 611 passed
* forced-fail mutation on the T-4 check makes its test fail, then restored
* authoritative CLI: no-op PR passes; zero base sha and base ref `release` each exit 1; real depth-1 clone refused as shallow

Not verified here: actionlint (binary download blocked) and any real GitHub run of `frozen-guard`. The throwaway acceptance PR after merge is the real test (see the body).
