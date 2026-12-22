# `integration/cli` combined with PR #4

`integration/cli` (`55a65f8`) and PR #4 (`9ea334a`) are two independent ports of the same older version of PR #4
(`40f1c69`). This branch has both as parents, so neither history is lost, and combines them file by file.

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

## Defects found and fixed on this branch

| Defect | Cause | Fix | Test |
|---|---|---|---|
| The test "F91, F92, F93, F94 & stop" timed out | Every command loaded every module (Omega's engine, Octokit, the scanner, Ajv), about 2 s per start, and the test started 14 processes one after another | `src/cli/index.ts` loads a command's modules when it is used (`status`, `stop`, `logs`: about 0.7 s); one test per command. The time limit is unchanged. | `tests/cli/cli.test.ts` |
| A failed `run` or `doctor` took 13 s | Omega was loaded only to say that the key is missing; slow checks ran one after another | A missing `OPENAI_API_KEY` is reported at once; the scanner, Omega and Tirion checks run together | F90 in `tests/cli/cli.test.ts` |
| **Data loss on Windows:** files outside a worktree were deleted | `git worktree remove --force` of Git for Windows (2.50.1) follows junctions, and `npm link` and `file:../x` create them | `WorkspaceManager.drop` deletes the directory itself, without following links, before git forgets it | "deletes installed packages that are links" in `tests/verification/realTools.test.ts` |
| **Token leak:** `npm outdated` and `npm audit` were started with all tokens | The target's `.npmrc` may name any registry and put `${SONAR_TOKEN}` in its address | npm gets the minimal environment, like every other command | F78 in `tests/dependencies/dependencies.test.ts` |
| `returns REPO_NOT_GIT` failed when the home directory is a git repository | The test's temporary directory was inside it | `GIT_CEILING_DIRECTORIES` in the test | `tests/repository/connection.test.ts` |
