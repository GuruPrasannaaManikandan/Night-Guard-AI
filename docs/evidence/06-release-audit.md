# Release audit of `main` at `6f95fb1`

2026-12-22. The whole source was read and tested again after #10 joined the four modules.

## Defects found and fixed

| Defect | Where | Regression test |
|---|---|---|
| A stop request that came while Tirion was starting never reached it: Tirion worked on until its own time limit, after NightGuard had ended | `RepairStage` in `techDebtWorkflow.ts` | `stages.test.ts` |
| One missed tool call or a busy service in the first discovery ended the whole night | `WorkflowEngine.run` | `engine.test.ts`, "release audit" |
| `run` started although SonarQube was not set up for the second scan, so no repair could ever be accepted | new check `sonar.branches` in `doctor` | `modes.e2e.test.ts`, `sonarClient.test.ts` |
| A failed commit or push was no event, and its old error stayed on the task after a later success (C23) | `WorkflowEngine.recordPublish`, `PrService` | `engine.test.ts` |
| Resuming a run with `createPullRequests: false` marked its finished repairs as failed | `PublishStage` | `stages.test.ts` |
| Hooks and filters of the target repository could read all tokens | `core/secretEnv.ts`, used by `ExecaGit` and `ChangeDetector` | `secretEnv.test.ts` with a real hook |
| A model that called `run_verification` twice started two verifications in one worktree | `agents/tools.ts` | `stages.test.ts` |
| A repair in a file with an accent in its name was rejected as out of scope | `WorkspaceManager` | `realTools.test.ts` |
| Words such as `disk-usage-...` were redacted as `sk-` keys, also in the code sent to Tirion | `Redactor` | `logging.test.ts` |
| No test counts in pull requests for `node --test`, which demo-target uses | `testOutput.ts` | `checks.test.ts` |
| The first Ctrl+C ended with 130 instead of 0 | `cli/shared.ts` | exit code of `runSession` is passed on |

`Git.worktreeRemove` was removed: nothing used it, and on Windows it can delete files outside the worktree.

A `pre-push` hook still gets the GitHub token, because a credential helper may need it.

## Tested against the real services

Read-only and without an account, because demo-target is public:

| Checked with NightGuard's own code | Result |
|---|---|
| Project, quality gate, branch types, rule and settings from sonarcloud.io | all answers have the shape the client expects |
| Open issues of demo-target | 68 of 68 read; 67 are repairable by the default rules; 67 plans in 27 files |
| F14 on a real long-lived branch in which one of five unused imports is fixed | exactly that one is reported as gone |
| Long-lived branches pattern of demo-target | set to `(branch|release)-.*|nightguard-full/.*`; Automatic Analysis is off |
| demo-target in a real worktree: install, build, tests | passed; the build leaves the revision unchanged |

SonarQube returns no rule description without an account, so the prompt then says that none was available.

## Never run for real

- A scan by NightGuard from a git worktree, and with it the second scan of F14.
- Omega with a real model, and Tirion started by NightGuard with one.
- A push and a pull request on GitHub.
- The 30-minute rehearsal, the six-hour run, and pull-the-plug with real services.
