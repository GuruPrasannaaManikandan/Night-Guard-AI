# `integration/cli` combined with PR #4 and PR #9

`integration/cli` (`55a65f8`) and PR #4 (`9ea334a`) are two independent ports of the same older version of PR #4
(`40f1c69`). This branch (`integration/final`, PR #10) has both as parents, so neither history is lost, and combines
them file by file. It also contains #3 (`18086ab`), #7 (`a746ead`) and Chetan's #9 (`0f0ea5c`), each as an ancestor.

## What came from where

| Area | Taken from | Why |
|---|---|---|
| `run`, `resume`, `status`, `stop`, `logs`, `report`, `doctor`, `init`, `src/cli/compose.ts` | `integration/cli` | It is wired to the real engine, verification, recovery, SonarQube and Tirion modules. In `9ea334a` a run without injected services ends with exit code 2 (`NOT_IMPLEMENTED`). |
| `ReportBuilder` | `integration/cli` | It reads the paths the modules really write: `verification/<executionId>/result.json` and `recovery/`. |
| Open pull request preferred over a closed one with the same head; `body` of listed pull requests | PR #4 | Correct for a branch that was used before. |
| `pnpm` build and test commands found from `pnpm-lock.yaml` or `packageManager` | PR #4 | |
| Log records accept the ids of discovery steps (`dt-…`, C1) | PR #4 | |
| Limits checked against `HARD_CAPS` | PR #4 | One source for the numbers. |
| `renderAll` accepts the narrative as text or as an object | PR #4 | Secrets in it are now redacted as well. |
| ESLint rule against empty `catch` blocks; `scripts/` type-checked | PR #4 | |
| `@octokit/*`, `commander`, `dotenv`, `pino` versions | PR #4 | |
| `resume --dry-run` refuses a run that is still working (exit 6) | PR #4 | |
| README | `integration/cli` | Unchanged here; Agneay is finishing it. |

## PR #9: is the issue really gone (F14)

SonarQube Cloud hides issues that `main` has too on a short-lived branch, so an unfixed issue looked resolved. #9 asks a
second scan on a long-lived branch ([measurements](spikes/sonar-branches.md)). Its code and tests are unchanged; this
branch adds what it needs around it:

- `src/cli/compose.ts` passes `analysis: () => sonarAnalysis` to `createTechDebtServices()`. The first and the second scan
  use the same `SonarAnalysis`.
- The time limit of a whole verification covers the second scan and its polling (`src/runtime/limits.ts`).
- `nightguard stop` and that limit also end a second scan that is running (an optional `AbortSignal`).
- The SonarQube stand-in of the end-to-end tests now behaves as measured: short-lived branches hide issues, the first scan
  of a long-lived branch has no gate, an unknown branch has 0 issues. `night` checks that a repair that fixes nothing is
  rejected with `issue_not_resolved` although the quality gate passed; `modes` checks that nothing is accepted without
  the branch pattern.

**The SonarQube project needs the branch pattern `(branch|release)-.*|nightguard-full/.*` before the first run.**

## Defects found and fixed on this branch

| Defect | Cause | Fix | Test |
|---|---|---|---|
| The test "F91, F92, F93, F94 & stop" timed out | Every command loaded every module (Omega's engine, Octokit, the scanner, Ajv), about 2 s per start, and the test started 14 processes one after another | `src/cli/index.ts` loads a command's modules when it is used (`status`, `stop`, `logs`: about 0.7 s); one test per command. The time limit is unchanged. | `tests/cli/cli.test.ts` |
| A failed `run` or `doctor` took 13 s | Omega was loaded only to say that the key is missing; slow checks ran one after another | A missing `OPENAI_API_KEY` is reported at once; the scanner, Omega and Tirion checks run together | F90 in `tests/cli/cli.test.ts` |
| **Data loss on Windows:** files outside a worktree were deleted | `git worktree remove --force` of Git for Windows (2.50.1) follows junctions, and `npm link` and `file:../x` create them | `WorkspaceManager.drop` deletes the directory itself, without following links, before git forgets it | "deletes installed packages that are links" in `tests/verification/realTools.test.ts` |
| **Token leak:** `npm outdated` and `npm audit` were started with all tokens | The target's `.npmrc` may name any registry and put `${SONAR_TOKEN}` in its address | npm gets the minimal environment, like every other command | F78 in `tests/dependencies/dependencies.test.ts` |
| **Linux:** a second attempt ended as `CHANGE_OUT_OF_SCOPE` instead of being tried | `npm install` marks `bin` files of the repository's own packages as executable. `WorkspaceManager.reset` ran with `core.fileMode=false` and left that in place, and the scope check then blamed the repair. Found by the end-to-end job on Ubuntu. | The reset uses the repository's own `core.fileMode` | "a reset puts file modes back" in `tests/verification/realTools.test.ts`, `night` and `nights` on Ubuntu |
| `returns REPO_NOT_GIT` failed when the home directory is a git repository | The test's temporary directory was inside it | `GIT_CEILING_DIRECTORIES` in the test | `tests/repository/connection.test.ts` |

## Results

2026-12-22, Windows 10, Node 24.17, Git 2.50.1.

| Check | Result | Services |
|---|---|---|
| typecheck, lint, format, import cycles, build | passed | none |
| `pnpm test` | before #9 was added, on Windows: 605 passed, 0 failed, 20 skipped. For `6f95fb1` in CI: 613 passed on Ubuntu, 608 on Windows | stand-ins; git, npm and processes are real |
| `pnpm test:e2e` | 9 of 9 passed: run, `--dry-run`, detach, stop, kill, resume, report | stand-ins for the model, SonarQube, GitHub and Tirion (see [04](04-cli-integration.md)); Omega itself is real |
| `tests/crash/engine.crash.test.ts` with `NG_CRASH_ENGINE=1` | 5 of 5 passed: killed in five states and resumed in a new process | stand-ins |

**No test here talked to a real SonarQube, GitHub, Tirion or model.** This branch was not run on Linux by hand; CI does that.

## Open

| Issue | Where | How to see it |
|---|---|---|
| git is started with all variables, tokens included, so a hook in the target repository can read them | `src/repository/git.ts` (`ExecaGit.run`) | Put `echo "$SONAR_TOKEN" > /tmp/seen` into the target's `.git/hooks/pre-commit` and let a repair commit. Before removing them, decide what `git push` needs: a credential helper may use `GITHUB_TOKEN`. |
| `Git.worktreeRemove` still follows junctions on Windows | `src/repository/git.ts` | Nothing calls it. Use `WorkspaceManager` instead, or remove it. |
| Ctrl+C of a complete run on Linux has no end-to-end test | `tests/e2e/` | The engine alone is tested in `tests/runtime/runSession.int.test.ts`: first SIGTERM 0, second 130 (skipped on Windows, runs in CI on Ubuntu). |
| The engine does not use `FileStateStore.readArtifact` (C12); its signature also differs from the proposal | `src/orchestration/WorkflowEngine.ts`, `src/persistence/FileStateStore.ts` | After a kill between repair and verification the repair is done again: safe, but slower. |
| NightGuard has not made the second scan of F14 on the real SonarQube yet | `src/repair/fullScan.ts` | Set the branch pattern, run one repair on demo-target and look at `issueResolution` in `runs/<runId>/verification/*/result.json`. |
| No six-hour run with real services yet | | Needs tokens, a model provider and the Linux host. |

## Merging

1. Merge PR #10 when CI is green on Ubuntu and Windows and the reviewers approve. #3 does not have to be merged first.
2. Then close #3, #4 and #9 as included. Check it with `git merge-base --is-ancestor <commit> origin/integration/final`
   for `18086ab`, `9ea334a` and `0f0ea5c`. #7 is already merged.
3. A squash merge drops the teammates' commits from the history of `main`. Use a merge commit, or name Prasannaa, Chetan,
   Agneay and Deeraj as co-authors.
4. Do not force-push to any of these branches.
