# The CLI with all modules together (PR #4)

`src/cli/compose.ts` is the composition root: it builds the engine with the real modules of all four developers.
`nightguard run` calls `runSession`, `nightguard resume` calls `resumeSession`.

## What the end-to-end tests run

`pnpm test:e2e` starts the built program (`dist/cli.js`) as a user would, in a process of its own. Nothing inside
NightGuard is replaced. What is real and what is a stand-in (`tests/e2e/world.ts`):

| Real | Stand-in |
|---|---|
| engine, scheduler, lock, heartbeat, shutdown, recovery, state files, logs, reports | the model: an HTTP server that speaks the OpenAI streaming protocol and calls each agent's tools in order |
| Omega 1.9.0 with its OpenAI provider, agents, tools and durable runs | SonarQube: an HTTP server; the scanner behind `npx` |
| the SonarQube, GitHub (Octokit) and Tirion clients | GitHub: an HTTP server for the REST calls |
| git, worktrees, commits, pushes to a bare repository | Tirion: a program that makes a scripted edit |
| an npm project with a dependency: install, build and tests in every worktree | |

## Results

| Test | Shows |
|---|---|
| `night` | Three issues: two repaired, verified and published as draft pull requests with exactly one file each; the third fails after two attempts. The target's `main` and checkout are unchanged. The report agrees with the run's files (`compare-report`), the log is valid, and no credential is in any file. |
| `nights` | After `main` moved, the next run opens no second pull request for the same issue. A refused pull request gives exit code 1, and `resume` publishes it. |
| `modes` | `--dry-run`; without GitHub; PR monitoring and flaky tests without Omega; a missing prerequisite (exit 3, nothing written). |
| `kill` | A detached run holds the lock (exit 6 for a second one). Killed during a repair, then `resume`: every task finishes, one pull request each, no gap in the event numbers. |
| `stop` | `stop` ends a detached run in order; `resume --detach` continues it. |

2026-12-22, Windows 11, Node 22.14: 9 of 9 passed. CI runs them on Ubuntu and Windows with Node 22.18 (job "end to end").
The local Node.js is older than `engines` allows, so the tests hide its version from `doctor`; CI needs no such help.

## Defects that only the built program showed

1. Worktrees with npm's or pnpm's links stayed on disk on Windows and blocked the same task in the next run.
2. Fresh worktrees had no dependencies, so every repair of an npm project was rejected at the build.
3. An empty `NIGHTGUARD_RUNS_DIR=` (as in `.env.example`) made commands look for runs in the wrong directory when the
   configuration could not be loaded.

## Not shown by any test

No credentials were available, so these were **never run against the real service**:

- SonarQube Cloud: field names, branch analysis on the project's plan (V-SQ-01 to V-SQ-03), and whether issues of a short-lived branch are visible in time.
- Tirion with a model provider (its command line was tested with a scripted model, see [tirion-cli.md](spikes/tirion-cli.md)).
- GitHub: permissions of a fine-grained token, rate limits, check runs and job logs.
- Omega with a real model: whether a model calls every required tool. If it does not, the stage fails and is retried.
- A whole night: the longest run in the tests takes about a minute.
