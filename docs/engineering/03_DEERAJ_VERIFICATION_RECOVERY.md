# 03 — C S Deeraj: Verification, Persistent State, and Crash Recovery

> **NightGuard AI** — Autonomous Overnight Software Maintenance Platform · *Your repository sleeps. NightGuard works.*
> Shared contract: [INTEGRATION_MATRIX.md](INTEGRATION_MATRIX.md) (authoritative).

| | |
|---|---|
| Developer | **C S Deeraj** |
| Primary functions | F54–F62 (M8 Automated Verification and Quality Control), F63–F71 (M9 Persistent Memory and Crash Recovery), F24–F30 (M4 Flaky Test Detection and Analysis) |
| Contributes to | F77 Graceful Shutdown (primary Prasannaa): you implement `StateStore.flush()` and recovery-side reconciliation of interrupted work |
| Priority | F54–F71 P0 · F24–F26 P1 · F27–F30 P2 (deferred) |
| Status | all `planned` |

**Boundary with Prasannaa:** Prasannaa owns task lifecycle logic (`TaskStateMachine`, `WorkflowEngine`). You own the concrete storage, checkpoints, recovery planning, dedup, retries, idempotency and the verification pipeline. Your code never decides the next stage; it reports facts and `RetryDecision`s.

---

## 1. Source directories

```
src/workspace/WorkspaceManager.ts        # F61 git worktrees, commit, push (uses Agneay's git wrapper)
src/verification/
  CommandRunner.ts                       # execa, shell:false, timeout, output to files
  BuildVerifier.ts  TestVerifier.ts  RegressionVerifier.ts   # F54–F56
  SonarAnalysis.ts                       # F57 scanner run + CE polling (uses Chetan's SonarClient)
  QualityGate.ts                         # F58
  AcceptancePolicy.ts                    # F59, F60 (pure)
  VerificationPipeline.ts                # orchestrates the above for one execution
  PrService.ts                           # F62 (uses Agneay's GitHubAdapter)
src/persistence/
  FileStateStore.ts                      # F63, F70 (implements StateStore)
  atomicWrite.ts  jsonl.ts  lock.ts
  TaskRegistry.ts                        # F66
  IdempotencyLedger.ts                   # F71
src/core/checkpoints/CheckpointService.ts  # F64
src/recovery/
  RecoveryService.ts                     # F65, F67, F68
  RetryPolicy.ts                         # F69
src/testing-analysis/FlakyTestAnalyzer.ts  # F24–F30
tests/verification/**, tests/persistence/**, tests/recovery/**, tests/crash/**, scripts/pull-the-plug.sh
```

---

## 2. Verification pipeline (F54–F58)

### 2.1 CommandRunner

```ts
export interface CommandSpec { id: string; argv: string[]; cwd: string; timeoutSec: number; env?: Record<string, string>; logDir: string; }
export interface CommandRunner { run(spec: CommandSpec, signal?: AbortSignal): Promise<CommandResult>; }
```
`execa(argv[0], argv.slice(1), { cwd, shell: false, timeout, killSignal: 'SIGTERM', forceKillAfterDelay: 10_000, all: false })`, stdout/stderr streamed to `logDir/<id>.stdout.log|.stderr.log` (cap 10 MB each). Config strings (`npm run build`) are split with `string-argv`; no shell metacharacters allowed (`; | & > < $ \``) — rejected with `CONFIG_INVALID`. Environment: minimal (`PATH`, `HOME`, `CI=1`), never `GITHUB_TOKEN`/`SONAR_TOKEN`.

### 2.2 Build, tests, regression

- Build (F54): `verification.buildCommand` or `scan.detectedCommands.build`; none ⇒ `skipped` with reason `no build command configured or detected`.
- Tests (F55): `verification.testCommand` / detected; none ⇒ `unavailable`. Summary parsed from JUnit XML if `verification.junitPath` configured, else from vitest/jest summary line regexes, else counts omitted.
- Regression (F56): once per run, after scout, run tests on a clean worktree at `baseSha` → baseline failing set cached in `runs/<runId>/verification/baseline.json`. Candidate `newFailures = candidateFailing − baselineFailing`. If the test runner gives no per-test names, compare exit codes only and set `baselineAvailable` accordingly.

### 2.3 SonarQube analysis and quality gate (F57, F58)

Primary (`sonar.analysisMode: "branch"`):
1. In the worktree: `npx --yes @sonar/scan -Dsonar.organization=<org> -Dsonar.projectKey=<key> -Dsonar.branch.name=<branch> -Dsonar.host.url=https://sonarcloud.io` with `SONAR_TOKEN` in the child env (scanner only).
2. Read `.scannerwork/report-task.txt` → `ceTaskId`.
3. Poll `SonarClient.getCeTask(ceTaskId)` every 10 s up to `qualityGateTimeoutSec` → `SUCCESS` (+`analysisId`) / `FAILED` / timeout ⇒ `pending` then `unavailable`.
4. `SonarClient.getQualityGate({ analysisId })` → `OK`→`passed`, `ERROR`→`failed`, `NONE`/HTTP error/timeout → `unavailable`.

Fallback (`"pull_request"`, if V-SQ-02 shows branch analysis unavailable): commit + push repair branch (no PR body claims), create **draft** PR, wait for the GitHub Action scan to finish (poll check run named `SonarCloud`/scan job via Agneay's `getChecks`), then `getQualityGate({ pullRequest })`. The PR stays draft and is labelled `nightguard:unverified` until acceptance; rejection closes it (draft PR close is the only GitHub write NightGuard does on rejection).

Verification tasks you own: **V-SQ-02** (branch analysis availability) and **V-SQ-04** (scanner package and report-task file) — spike in Phase 1, record in `docs/evidence/spikes/sonar-analysis.md`.

### 2.4 Acceptance policy (F59, F60)

```ts
export interface AcceptancePolicy { decide(e: VerificationEvidence): VerificationResult; } // pure, no I/O
```

Accept iff **all**: `isolation.verified` and `outOfScopeFiles=[]` and default-branch SHA unchanged; `build.status==='passed'` (or `'skipped'` only when `requirements.build==='skip'`); `tests.status==='passed'` (`unavailable` never passes when `required`); `regression.newFailures=[]` and status `passed`; `analysis.status==='success'`; `qualityGate.status==='passed'`; `issueResolution.resolved==='yes'`; and `evidence.revision` equals the worktree HEAD after commit-candidate staging. Otherwise reject with one reason per failing condition (`build_failed`, `tests_failed`, `tests_unavailable`, `regression_detected`, `analysis_unavailable`, `quality_gate_failed`, `quality_gate_unavailable`, `issue_not_resolved`, `issue_resolution_inconclusive`, `isolation_violated`). The function has no parameter through which an agent or Tirion message can enter.

### 2.5 Change isolation (F61) and PR generation (F62)

```ts
export interface WorkspaceManager {
  create(task: Task, baseSha: string): Promise<Result<Workspace>>;   // git worktree add -b <branch> <dir> <baseSha>
  reset(ws: Workspace): Promise<void>;                                // git -C <wt> reset --hard <baseSha> && git clean -fdx
  verifyIsolation(ws: Workspace, before: BranchInfo): Promise<VerificationEvidence['isolation']>;
  commit(ws: Workspace, task: Task, msg: string, acceptedRevision?: string): Promise<string>; // only after accepted; refuses any other revision (C25); returns sha
  push(ws: Workspace): Promise<Result<void>>;                         // git push origin <branch> (no --force); idempotent
  remove(ws: Workspace): Promise<void>;
}
export interface PrService { createForAcceptedTask(task: Task, result: VerificationResult): Promise<Result<PullRequestRef>>; }
```

Isolation checks: target repo's main checkout `git status --porcelain` unchanged; `git rev-parse <defaultBranch>` before == after; worktree branch matches `^nightguard/`. Failure ⇒ `ISOLATION_FAILED`, no Tirion run.

Because the commit happens after verification, verification runs on the **working tree**, and `revision` is recorded as `baseSha+worktree-diff-sha256`; after `commit` the PR head SHA is linked to it. For the PR-analysis fallback, the commit happens before analysis and `revision` is the commit SHA.

`PrService` guard: `task.state === 'accepted'` and a persisted `VerificationResult(decision='accepted')` for `task.lastExecutionId`, else `ILLEGAL_STATE`. Dedupe: `IdempotencyLedger.get('pr:'+branch)` → else `GitHubAdapter.findPullRequestByHead(branch)` → else create. Body includes the verification table and `<!-- nightguard:task=<taskId> run=<runId> -->`.

---

## 3. Persistence (F63, F64, F70)

### 3.1 What persists

`runs/<runId>/state.json` (`RunState`), `events.jsonl`, `history.jsonl`, `checkpoints/<seq>.json` (+ `checkpoints/<seq>.state.json` snapshot), `ledger.json` (idempotency), `runs/index.json`. Omega's own stores live in `.nightguard/omega/` and are referenced from checkpoints (`omegaRefs`).

### 3.2 Write discipline

- `atomicWrite(path, data)`: write `path.tmp-<pid>-<n>` → `fsync(fd)` → `rename` → `fsync(dir)` (dir fsync skipped on Windows; documented).
- `appendEvent`: single `fs.appendFile` of one JSON line + `\n` (O_APPEND), `seq` from an in-memory counter initialised from the last line on load. A truncated final line on load is discarded and logged as `STATE_CORRUPT` warning (not fatal); any other unparsable line is fatal.
- `update(runId, mutate)`: per-run async mutex; `structuredClone` → mutate → zod validate `RunStateSchema` → atomic write. Never partial.
- `schemaVersion` mismatch ⇒ `STATE_INCOMPATIBLE`; invalid JSON ⇒ `STATE_CORRUPT` (exit code 5, message names the file). No silent reset ever.

### 3.3 Checkpoints (F64)

Written by `CheckpointService.write(runId, reason)` at: `run_started`; `planning_completed`; every `task.state_changed` into `verifying`, a terminal state, or `interrupted`; `shutdown`; `recovery_completed`; and `periodic` every 10 minutes. Order: `StateStore.update` committed → snapshot copy → `stateSha256` → checkpoint file atomic write → `checkpoint.written` event. Failure ⇒ `checkpoint.failed` + `CHECKPOINT_WRITE_FAILED` and the engine pauses dispatch (Prasannaa consumes this).

### 3.4 History (F70)

`AttemptRecord` appended per stage attempt. `runs/index.json` lists all runs (updated on create/finish). Query via `StateStore.listHistory` and `nightguard status --run-id <id> --history` (Agneay renders).

---

## 4. Dedup, retries, idempotency (F66, F69, F71)

```ts
export interface TaskRegistry { upsert(runId: RunId, candidate: Task): Promise<DedupDecision>; }
export interface DedupDecision { taskId: TaskId; action: 'created' | 'linked_existing' | 'skipped_completed'; existingState?: TaskState; }
export interface RetryPolicy { decide(error: NightGuardError, attempt: number, maxAttempts: number): RetryDecision; }
export interface RetryDecision { retry: boolean; delayMs: number; reason: string; nextState: 'retry_pending' | 'failed' | 'awaiting_human_review'; }
export interface IdempotencyLedger { get(opKey: string): Promise<unknown | undefined>; record(opKey: string, result: unknown): Promise<void>; }
```

- Dedup key = deterministic `taskId`. Same run: existing returns `linked_existing`. Across runs (rediscovery or a new run): scan `runs/index.json` runs for accepted tasks with that `taskId` whose PR is open ⇒ `skipped_completed`.
- Retry: retryable only if `error.retryable`; delays 30 s, 120 s, 300 s…; `attempt` persisted on the task before relaunch; exhausted ⇒ `failed` (reason `retries_exhausted`) or `awaiting_human_review` for safety codes.
- Idempotency keys: `task:<taskId>`, `worktree:<branch>`, `push:<branch>:<sha>`, `pr:<branch>`, `checkpoint:<runId>#<seq>`. Tirion invocation is **not idempotent**; reconciliation = `WorkspaceManager.reset` to `baseSha` before every re-run.

---

## 5. Recovery (F65, F67, F68) and the Omega boundary

Omega's `FileDurableRunStore` recovers stale Omega runs at-least-once and may resend the in-flight model turn; Omega `FileSubagentSessionStore` records Tirion sessions. **NightGuard does not rely on either to decide task outcomes.** `RecoveryService` decides from NightGuard state + git + GitHub; Omega records are evidence only.

```ts
export interface RecoveryService { plan(runId: RunId): Promise<Result<RecoveryRecord>>; apply(record: RecoveryRecord): Promise<void>; }
```

`plan(runId)`:
1. Load `state.json`; verify against latest checkpoint `stateSha256` (if state newer than checkpoint, replay events after checkpoint seq to validate; mismatch ⇒ use checkpoint snapshot + events, log `recovery.state_reconciled`).
2. Check lock: if pid in lock file alive ⇒ `RUN_LOCKED`.
3. Emit `recovery.started`. Classify each task:

| Last persisted state | Evidence check | Action |
|---|---|---|
| `accepted`, `failed`, `skipped`, `cancelled`, `awaiting_human_review` | — | keep; emit `task.skipped_on_resume` |
| `assigned` | — | → `interrupted` → `retry_pending` (attempt unchanged: nothing ran; `apply` never changes `attempt`, C6) |
| `running` (stage repair) | worktree exists? | `interrupted`; `reset` worktree; → `retry_pending` attempt+1 (`restart_stage`) |
| `verifying` | ChangeSet patch on disk matches worktree diff hash? | yes ⇒ `interrupted → verifying` (`rerun_verification`); no ⇒ restart stage |
| `verifying` (or `accepted` without persisted PR ref) | `findPullRequestByHead(branch)` returns PR with marker | persisted accepted `VerificationResult` exists ⇒ `interrupted → accepted` (`reconcile_pr`), `pr.reused` |
| any | state inconsistent (e.g., PR exists but no accepted result) | `awaiting_human_review` (`needs_human`) |

4. Emit `recovery.interrupted_detected` (list), write `RecoveryRecord` into state, checkpoint `recovery_completed`, emit `recovery.completed` or `recovery.failed`.
5. `apply` does **not** call the engine (C14). The CLI calls `resumeSession` (C22), which calls `plan` and then `WorkflowEngine.resume(session, record)` (Prasannaa); the engine calls `apply`, continues the recovered tasks (C15) and publishes accepted tasks that have no pull request (C21). Session `interrupted → recovering → running`; `session.resumedFrom` appended.

### 5.1 Recovery sequence

```mermaid
sequenceDiagram
  autonumber
  participant U as Developer
  participant CLI as nightguard resume (A)
  participant RS as RecoveryService (D)
  participant ST as FileStateStore (D)
  participant WS as WorkspaceManager (D)
  participant GH as GitHubAdapter (A)
  participant ENG as WorkflowEngine (P)
  U->>CLI: nightguard resume --run-id ng-…
  CLI->>RS: plan(runId)
  RS->>ST: load state + latest checkpoint + events since seq
  RS->>RS: classify tasks (completed / interrupted / reconcile)
  RS->>WS: reset worktrees of interrupted repair tasks
  RS->>GH: find PRs by head branch for verifying tasks
  RS->>ST: write RecoveryRecord, checkpoint(recovery_completed)
  RS-->>CLI: RecoveryRecord
  CLI->>ENG: resume(runId, record)
  ENG->>ENG: skip completed, relaunch eligible (same taskId, new attempt)
```

---

## 6. Flaky tests (F24–F30)

`FlakyTestAnalyzer` uses `CommandRunner` + JUnit parsing. P1: detection (F24), bounded reruns (F25, `flaky.maxReruns` default 5, hard max 20), pattern verdict (F26). P2 deferred: root cause (F27), recommendation (F28), automated repair (F29), stability verification (F30); CLI flag `--workflows flaky_tests` runs only F24–F26 and the report marks F27–F30 `not_attempted`.

## 7. Public interface

`CommandRunner`, `VerificationPipeline` (`verify(execution: RepairExecution, plan: RepairPlan, ws: Workspace, signal?: AbortSignal): Promise<VerificationResult>`; `signal` ends the running command, C25), `AcceptancePolicy`, `WorkspaceManager`, `PrService`, `StateStore` (INTEGRATION_MATRIX §7.8), `CheckpointService`, `RecoveryService`, `TaskRegistry`, `RetryPolicy`, `IdempotencyLedger`, `FlakyTestAnalyzer`.

## 8. Dependencies on other developers

| Need | From | Interface |
|---|---|---|
| Sonar HTTP calls | Chetan | `SonarClient.getCeTask`, `getQualityGate`; `RepairService.checkIssueResolved` |
| Git wrapper, PR API, checks | Agneay | `src/repository/git.ts`, `GitHubAdapter.createPullRequest/findPullRequestByHead/getChecks` |
| State transitions, resume entry | Prasannaa | `TaskStateMachine.transition`, `WorkflowEngine.resume` |

## 9. Pull-the-plug demonstration (reproducible; F63–F68, F82, F93)

Run on the six-hour host (Linux/WSL2), against `demo-target` with ≥ 6 real open SonarQube issues. Everything is real: real Omega, real Tirion, real SonarQube, real GitHub. Nothing is edited by hand.

```bash
# 1. preconditions
nightguard doctor                                  # all checks pass
nightguard run --unattended --detach --max-tasks 6 # prints RUN_ID
export RUN_ID=ng-…

# 2. wait until ≥2 tasks accepted and one task is in 'running' (Tirion active)
watch -n 10 nightguard status --run-id $RUN_ID
#    evidence: status shows accepted ≥ 2, running = 1; checkpoints/ has ≥ 4 files

# 3. pull the plug: SIGKILL the engine (no graceful shutdown) — and Tirion with it
kill -9 $(node -p "require('./runs/$RUN_ID/pid.json').pid"); pkill -9 -f "tirion --prompt" || true
nightguard status --run-id $RUN_ID                 # shows stale heartbeat, session not completed

# 4. restart with the ORIGINAL run id
nightguard resume --run-id $RUN_ID
#    expected stdout: recovered from checkpoint #N; completed: 2 (skipped); resumed: 1 (restart_stage, attempt 2); queued: 3

# 5. let it finish, then
nightguard report --run-id $RUN_ID --format all
grep -E '"type":"(recovery\.|task\.skipped_on_resume)' runs/$RUN_ID/events.jsonl
```

Pass criteria: (a) the two accepted tasks are not re-executed (no new `tirion.started` for their taskIds after `recovery.started`); (b) the interrupted task has attempt 2 with the same taskId; (c) no duplicate PRs (`gh pr list --search "nightguard:task=<id>"` returns ≤ 1 each); (d) report `recoveries[0]` lists the same task sets; (e) `scripts/compare-report.ts` returns 0 mismatches. `scripts/pull-the-plug.sh` automates steps 2–5 for rehearsal; the **video recording uses the manual steps**.

## 10. Tests

| Test | Type | Covers |
|---|---|---|
| CommandRunner: exit codes, timeout kill, output cap, metachar rejection | unit | F54, F78 |
| Build/test/regression fixtures (passing, failing, none) | integration | F54–F56 |
| CE polling state machine with MockAgent; gate mapping OK/ERROR/NONE/500 | unit | F57, F58 |
| Live analysis of a demo branch; gate equals UI | live `NG_IT_SONAR=1` | F57, F58 |
| AcceptancePolicy exhaustive table (every single-check failure + all-pass) | unit | F59, F60 |
| Worktree isolation: default-branch SHA unchanged, failure when dir exists | integration | F61 |
| PrService guard + dedupe (ledger hit, GitHub hit, create) with stub adapter; live PR on test repo | unit + live | F62, F71 |
| FileStateStore atomicity: child process SIGKILLed at random during 1,000 updates × 50 iterations; every load valid | crash integration | F63 |
| Corrupt / incompatible state files | unit | F63 |
| Checkpoint boundaries + read-only dir failure | integration | F64 |
| Recovery classification for kills in assigned/running/verifying/PR-created | crash integration with fake stages | F65, F67, F68, X-06, X-07 |
| Dedup across rediscovery and resume | integration | F66, X-09 |
| RetryPolicy table + attempt persisted across restart | unit + integration | F69 |
| History retains all attempts across runs | integration | F70 |
| Repeat each idempotent op twice | integration | F71 |
| Flaky analyzer fixtures (deterministic pass/fail, seeded random) | unit | F24–F26 |

## 11. Function acceptance specifications

Each block below is the binding acceptance specification for one function you own (25 functions). A function moves to `verified` only after its test procedure has actually been executed and the evidence is stored under `docs/evidence/<ID>/` or linked to a CI run. Mock-only tests never verify a real external integration. Owner, priority and status are mirrored in the INTEGRATION_MATRIX §13 table.

### M4 Flaky Test Detection and Analysis

#### F24 — Test Failure Detection

| Field | Specification |
|---|---|
| **Priority / owner / status** | P1 · C S Deeraj · planned |
| **Priority rationale** | Builds on the P0 test runner. |
| **Dependencies** | F55 |
| **Expected behaviour** | Parses test-runner output (JUnit XML via configurable reporter, else exit code + stdout) into per-test results; distinguishes runner crash. |
| **Preconditions** | Test command configured. |
| **Input** | `CommandResult`, optional JUnit XML path. |
| **Expected output** | `TestRunResult { tests[{ suite, name, status, errorMessage? }], runnerStatus: 'ok'\|'crashed'\|'no_output' }`. |
| **Success condition** | Fixture suite yields expected passes/failures; runner crash yields `crashed`. |
| **Failure condition** | Missing output yields `no_output`, never 'all passed'. |
| **Test procedure** | Unit test with JUnit fixtures and a crashing command. |
| **Evidence required to mark verified** | Test output. |

#### F25 — Test Rerun

| Field | Specification |
|---|---|
| **Priority / owner / status** | P1 · C S Deeraj · planned |
| **Priority rationale** | Needed to classify flakiness. |
| **Dependencies** | F24 |
| **Expected behaviour** | Reruns selected tests up to `flaky.maxReruns` (default 5, hard max 20). |
| **Preconditions** | F24 identified failing tests. |
| **Input** | Test IDs, limit. |
| **Expected output** | `TestRunResult[]`, one per repetition, each with its own `executionId`. |
| **Success condition** | Exactly N executions recorded for limit N. |
| **Failure condition** | Exceeding the limit is impossible: a counter assertion throws `RETRY_LIMIT_EXCEEDED`. |
| **Test procedure** | Unit test with counting fake command. |
| **Evidence required to mark verified** | Test output. |

#### F26 — Failure Pattern Analysis

| Field | Specification |
|---|---|
| **Priority / owner / status** | P1 · C S Deeraj · planned |
| **Priority rationale** | Classifies flaky vs deterministic. |
| **Dependencies** | F25 |
| **Expected behaviour** | Computes pass/fail counts; flaky only if both >0 and runs >= `flaky.minRuns` (default 5). |
| **Preconditions** | Rerun results. |
| **Input** | `TestRunResult[]`. |
| **Expected output** | `FlakinessVerdict { testId, passes, failures, total, verdict: 'stable_pass'\|'stable_fail'\|'flaky'\|'insufficient_evidence' }`. |
| **Success condition** | Deterministic pass, deterministic fail, and seeded-random fixtures classified correctly. |
| **Failure condition** | Fewer than minRuns yields `insufficient_evidence`. |
| **Test procedure** | Unit test. |
| **Evidence required to mark verified** | Test output. |

#### F27 — Root Cause Investigation

| Field | Specification |
|---|---|
| **Priority / owner / status** | P2 · C S Deeraj · planned |
| **Priority rationale** | LLM-heavy, low demo value. |
| **Dependencies** | F26, F39 |
| **Expected behaviour** | Planning agent analyses failing outputs and test source; findings carry evidence refs. |
| **Preconditions** | Flaky verdict. |
| **Input** | Verdict + outputs + source. |
| **Expected output** | `Diagnosis` (shared type). |
| **Success condition** | Findings reference collected output lines. |
| **Failure condition** | No evidence gives `inconclusive`. |
| **Test procedure** | Unit test with stubbed LLM. |
| **Evidence required to mark verified** | Test output. |
| **Hackathon status** | Deferred (P2). Not implemented in the hackathon build; CLI/report must state it is unavailable. |

#### F28 — Fix Recommendation

| Field | Specification |
|---|---|
| **Priority / owner / status** | P2 · C S Deeraj · planned |
| **Priority rationale** | Follows F27. |
| **Dependencies** | F27 |
| **Expected behaviour** | Produces a structured recommendation, never applied automatically. |
| **Preconditions** | Diagnosis. |
| **Input** | `Diagnosis`. |
| **Expected output** | `FixRecommendation { testId, pattern, evidenceRefs[], proposedChange, expectedEffect, status: 'recommended' }`. |
| **Success condition** | Recommendation links to verdict evidence. |
| **Failure condition** | Status other than `recommended` fails. |
| **Test procedure** | Unit test. |
| **Evidence required to mark verified** | Test output. |
| **Hackathon status** | Deferred (P2). Not implemented in the hackathon build; CLI/report must state it is unavailable. |

#### F29 — Automated Test Repair

| Field | Specification |
|---|---|
| **Priority / owner / status** | P2 · C S Deeraj · planned |
| **Priority rationale** | Reuses repair stack; deferred. |
| **Dependencies** | F28, F13 |
| **Expected behaviour** | Converts a recommendation into a `RepairPlan` of kind `flaky_test` and runs it through the repair pipeline. |
| **Preconditions** | Recommendation; repair stack working. |
| **Input** | `FixRecommendation`. |
| **Expected output** | `RepairExecution`. |
| **Success condition** | Controlled flaky test is modified in a worktree. |
| **Failure condition** | Unsafe changes go to human review. |
| **Test procedure** | Live controlled test. |
| **Evidence required to mark verified** | Diff. |
| **Hackathon status** | Deferred (P2). Not implemented in the hackathon build; CLI/report must state it is unavailable. |

#### F30 — Stability Verification

| Field | Specification |
|---|---|
| **Priority / owner / status** | P2 · C S Deeraj · planned |
| **Priority rationale** | Follows F29. |
| **Dependencies** | F29, F25 |
| **Expected behaviour** | Reruns the repaired test `flaky.verifyRuns` times (default 10); stable only if all pass. |
| **Preconditions** | F29 revision. |
| **Input** | Revision, test ID. |
| **Expected output** | `FlakinessVerdict` pre and post. |
| **Success condition** | Pre shows flaky, post shows 10/10 passes. |
| **Failure condition** | Any failure keeps verdict `flaky`; report shows distribution. |
| **Test procedure** | Unit + live controlled test. |
| **Evidence required to mark verified** | Test output. |
| **Hackathon status** | Deferred (P2). Not implemented in the hackathon build; CLI/report must state it is unavailable. |

### M8 Automated Verification and Quality Control

#### F54 — Build Verification

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · C S Deeraj · planned |
| **Priority rationale** | Mandatory verification. |
| **Dependencies** | F61, F06 |
| **Expected behaviour** | Runs `verification.buildCommand` (or detected `npm run build`) in the worktree via `CommandRunner` with timeout. |
| **Preconditions** | Worktree. |
| **Input** | `CommandSpec`. |
| **Expected output** | `BuildResult { status: 'passed'\|'failed'\|'skipped'\|'timed_out', command, exitCode, durationMs, outputTail }`. |
| **Success condition** | Passing and failing fixture builds report correctly. |
| **Failure condition** | No command gives `skipped` with reason; non-zero exit gives `failed`. |
| **Test procedure** | Unit tests on fixture projects. |
| **Evidence required to mark verified** | Test output. |

#### F55 — Unit Test Execution

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · C S Deeraj · planned |
| **Priority rationale** | Mandatory verification. |
| **Dependencies** | F54 |
| **Expected behaviour** | Runs `verification.testCommand`; parses summary where possible. |
| **Preconditions** | Worktree. |
| **Input** | `CommandSpec`. |
| **Expected output** | `TestResult { status, exitCode, summary?{ passed, failed, skipped }, revision, durationMs }`. |
| **Success condition** | Passing and failing fixture suites recorded with revision SHA. |
| **Failure condition** | Missing test command yields `unavailable`, which fails acceptance when tests are mandatory. |
| **Test procedure** | Unit tests. |
| **Evidence required to mark verified** | Test output. |

#### F56 — Regression Testing

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · C S Deeraj · planned |
| **Priority rationale** | Detects regressions vs baseline. |
| **Dependencies** | F55 |
| **Expected behaviour** | Runs the test command on the base SHA once per run (cached baseline) and compares failing test sets. |
| **Preconditions** | Baseline run. |
| **Input** | Baseline + candidate `TestResult`. |
| **Expected output** | `RegressionResult { baselineAvailable, newFailures[], fixed[], status }`. |
| **Success condition** | Preserving change passes; change adding a failing test rejected. |
| **Failure condition** | No baseline gives `baselineAvailable:false` reported explicitly. |
| **Test procedure** | Unit test with fixtures. |
| **Evidence required to mark verified** | Test output. |

#### F57 — Static Code Analysis

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · C S Deeraj · planned |
| **Priority rationale** | Mandatory SonarQube verification. |
| **Dependencies** | F07, F61 |
| **Expected behaviour** | Triggers analysis of the repair branch by running the scanner (`npx @sonar/scan` with `-Dsonar.branch.name=<branch>`) in the worktree, reads `.scannerwork/report-task.txt` `ceTaskId`, polls `GET /api/ce/task?id=` until SUCCESS/FAILED. |
| **Preconditions** | Scanner available; token; branch analysis allowed by plan (else PR-analysis fallback via CI). |
| **Input** | Worktree, branch. |
| **Expected output** | `AnalysisResult { analysisId?, ceTaskId, projectKey, branch?, pullRequest?, revision, status: 'success'\|'failed'\|'pending'\|'unavailable' }`. |
| **Success condition** | Real analysis shows in SonarQube Cloud for the branch and the returned analysisId matches. |
| **Failure condition** | Scanner failure or CE FAILED gives `failed`; timeout gives `pending`→`unavailable`; never synthesised. |
| **Test procedure** | Live test on demo repo; unit test for CE polling states. |
| **Evidence required to mark verified** | Test output + SonarQube Cloud screenshot/URL. |
| **Requires external validation** | Branch analysis availability on free plan and scanner package name (V-SQ-02, V-SQ-04). |

#### F58 — Quality Gate Verification

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · C S Deeraj · planned |
| **Priority rationale** | Mandatory. |
| **Dependencies** | F57 |
| **Expected behaviour** | `GET /api/qualitygates/project_status?analysisId=<id>` (or `projectKey`+`branch`/`pullRequest`) maps `OK`/`ERROR`/`NONE`. |
| **Preconditions** | Analysis succeeded. |
| **Input** | `AnalysisResult`. |
| **Expected output** | `QualityGateResult { status: 'passed'\|'failed'\|'pending'\|'unavailable', conditions[], analysisId, retrievedAt }`. |
| **Success condition** | Matches SonarQube Cloud UI for a passing and a deliberately failing branch. |
| **Failure condition** | `ERROR`, `NONE`, or HTTP failure never yields `passed`. |
| **Test procedure** | Live test + unit mapping test. |
| **Evidence required to mark verified** | Test output + UI URL. |
| **Requires external validation** | Endpoint deprecation status in Web API v1/v2 (V-SQ-01). |

#### F59 — Repair Acceptance

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · C S Deeraj · planned |
| **Priority rationale** | Single decision point. |
| **Dependencies** | F54-F58, F14, F61 |
| **Expected behaviour** | `AcceptancePolicy.decide(evidence)` is a pure function: accepted iff every mandatory check is `passed` and F14 `resolved==='yes'` and isolation verified. |
| **Preconditions** | All evidence collected. |
| **Input** | `VerificationEvidence`. |
| **Expected output** | `VerificationResult { decision: 'accepted', reasons[], evidenceRefs, revision }`. |
| **Success condition** | Fully passing fixture accepted; each check failing in turn yields rejection (table test). |
| **Failure condition** | Agent/Tirion 'success' text has no input path into `decide` (type-level: not a parameter). |
| **Test procedure** | Table-driven unit test (2^n combos for 6 checks). |
| **Evidence required to mark verified** | Test output. |

#### F60 — Repair Rejection

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · C S Deeraj · planned |
| **Priority rationale** | Transparency. |
| **Dependencies** | F59 |
| **Expected behaviour** | Same function returns `rejected` with reasons; task moves to `rejected`; worktree preserved for inspection until cleanup. |
| **Preconditions** | Evidence. |
| **Input** | `VerificationEvidence`. |
| **Expected output** | `VerificationResult { decision: 'rejected', reasons[], evidenceRefs }`. |
| **Success condition** | Failed/unsafe fixtures rejected with reasons; history retains attempt. |
| **Failure condition** | Rejected task reaching `PrService.create` throws `ILLEGAL_STATE`. |
| **Test procedure** | Unit test. |
| **Evidence required to mark verified** | Test output. |

#### F61 — Change Isolation

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · C S Deeraj · planned |
| **Priority rationale** | Protects main. |
| **Dependencies** | F04 |
| **Expected behaviour** | `WorkspaceManager.create(task)` runs `git worktree add -b nightguard/<runId>/<taskKey> <worktreesDir>/<taskKey> <baseSha>`; verifies default branch SHA before/after. |
| **Preconditions** | Clean base; branch info. |
| **Input** | Task, base SHA. |
| **Expected output** | `Workspace { path, branch, baseSha, createdAt }`. |
| **Success condition** | Default branch SHA and main checkout status unchanged after a repair. |
| **Failure condition** | If worktree creation fails or default branch would be checked out, `ISOLATION_FAILED` and no Tirion invocation. |
| **Test procedure** | Integration test with temp repo. |
| **Evidence required to mark verified** | Test output. |

#### F62 — PR Generation

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · C S Deeraj · planned |
| **Priority rationale** | Delivery of verified repairs. |
| **Dependencies** | F59, F02, F71 |
| **Expected behaviour** | Pushes the repair branch and calls `POST /repos/{o}/{r}/pulls` (draft by default); before creating, `GET /pulls?head=<owner>:<branch>&state=all` to dedupe. |
| **Preconditions** | Task `accepted`; token Contents: write + Pull requests: write. |
| **Input** | Accepted task, `VerificationResult`. |
| **Expected output** | `PullRequestRef { number, url, head, base, createdAt, reused: boolean }`. |
| **Success condition** | Verified repair yields one PR with verification summary in body; second call returns `reused:true`. |
| **Failure condition** | Non-accepted task cannot create PR; API failure gives `PR_CREATE_FAILED` recorded. |
| **Test procedure** | Live test against test repo; unit test of guard and dedupe. |
| **Evidence required to mark verified** | PR URL + test output. |

### M9 Persistent Memory and Crash Recovery

#### F63 — Persistent State Management

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · C S Deeraj · planned |
| **Priority rationale** | Recovery differentiator; judged pull-the-plug. |
| **Dependencies** | — |
| **Expected behaviour** | `FileStateStore` writes `runs/<runId>/state.json` via write-temp + fsync + rename, and append-only `events.jsonl`; schemaVersion checked on load. |
| **Preconditions** | Writable `runs/` dir. |
| **Input** | `RunState` mutations. |
| **Expected output** | Durable files. |
| **Success condition** | Kill -9 during a run; restart loads identical task states as last checkpoint. |
| **Failure condition** | Corrupt JSON or unknown schemaVersion gives `STATE_CORRUPT`/`STATE_INCOMPATIBLE`; never resets silently. |
| **Test procedure** | Integration test with child process killed (`process.kill(pid,'SIGKILL')`) at random points (50 iterations). |
| **Evidence required to mark verified** | Test output. |

#### F64 — Checkpoint Creation

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · C S Deeraj · planned |
| **Priority rationale** | Recovery points. |
| **Dependencies** | F63 |
| **Expected behaviour** | Writes `Checkpoint` at: run start, after planning, after each task state transition to a terminal or `verifying` state, before shutdown. |
| **Preconditions** | State consistent. |
| **Input** | `RunState`. |
| **Expected output** | `Checkpoint { checkpointId, runId, seq, schemaVersion, createdAt, completedTaskIds[], pendingTaskIds[], workflowState, omegaRefs }`. |
| **Success condition** | Checkpoints exist at each documented boundary with increasing seq. |
| **Failure condition** | Write failure (read-only dir) emits `checkpoint.failed` and pauses the run. |
| **Test procedure** | Integration test incl. read-only directory. |
| **Evidence required to mark verified** | Test output. |

#### F65 — Execution Recovery

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · C S Deeraj · planned |
| **Priority rationale** | Pull-the-plug. |
| **Dependencies** | F63, F64, F67 |
| **Expected behaviour** | `RecoveryService.recover(runId)` loads latest valid checkpoint, replays events after it, reconciles worktrees/Tirion/PRs, returns `RecoveryPlan`. |
| **Preconditions** | Run exists. |
| **Input** | runId. |
| **Expected output** | `RecoveryRecord { runId, recoveredAt, fromCheckpointSeq, completed[], toResume[], toReconcile[], needsHuman[] }`. |
| **Success condition** | Pull-the-plug test resumes with completed tasks preserved. |
| **Failure condition** | Unreconstructable state gives `RECOVERY_UNSAFE` with explanation; exit code 5. |
| **Test procedure** | Pull-the-plug procedure (doc 03 §9). |
| **Evidence required to mark verified** | Recorded terminal session + logs + report. |

#### F66 — Task Deduplication

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · C S Deeraj · planned |
| **Priority rationale** | No double work. |
| **Dependencies** | F12, F63 |
| **Expected behaviour** | `TaskRegistry.upsert` keyed by deterministic `taskId`; existing terminal task returns existing; active returns link. |
| **Preconditions** | StateStore. |
| **Input** | Candidate tasks. |
| **Expected output** | `DedupDecision { taskId, action: 'created'\|'linked_existing'\|'skipped_completed' }` events. |
| **Success condition** | Duplicate issue inputs create one task; resume skips accepted tasks. |
| **Failure condition** | Duplicate execution of an accepted task during resume fails test. |
| **Test procedure** | Unit + recovery test. |
| **Evidence required to mark verified** | Test output. |

#### F67 — Interrupted Task Detection

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · C S Deeraj · planned |
| **Priority rationale** | Recovery input. |
| **Dependencies** | F63 |
| **Expected behaviour** | On recovery, any task whose state is non-terminal (`assigned\|running\|verifying`) is marked `interrupted` with `lastStage`. |
| **Preconditions** | Run state loaded. |
| **Input** | `RunState`. |
| **Expected output** | List of interrupted tasks + `recovery.interrupted_detected` events. |
| **Success condition** | Kills during assigned, running (Tirion), verifying stages detected correctly. |
| **Failure condition** | Completed/failed tasks misclassified fails test. |
| **Test procedure** | Crash integration test at three stages. |
| **Evidence required to mark verified** | Test output. |

#### F68 — Automatic Resumption

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · C S Deeraj · planned |
| **Priority rationale** | Pull-the-plug. |
| **Dependencies** | F65-F67, F43 |
| **Expected behaviour** | Interrupted tasks in `running` stage get worktree reset to baseSha and move to `retry_pending` (attempt+1); `verifying` tasks rerun verification only; tasks with an open PR found remotely reconcile to `accepted`. |
| **Preconditions** | Recovery plan. |
| **Input** | `RecoveryRecord`. |
| **Expected output** | Tasks re-queued with same taskId and new attempt. |
| **Success condition** | Only eligible unfinished tasks resume; completed skipped (`task.skipped_on_resume` events). |
| **Failure condition** | Tasks needing reconciliation are not blindly restarted. |
| **Test procedure** | Pull-the-plug procedure. |
| **Evidence required to mark verified** | Logs + report. |

#### F69 — Retry Management

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · C S Deeraj · planned |
| **Priority rationale** | Bounded autonomy. |
| **Dependencies** | F63 |
| **Expected behaviour** | `RetryPolicy` with `maxAttempts` (default 2, hard max 5), exponential backoff (30s, 120s), retryable codes list; attempts persisted. |
| **Preconditions** | — |
| **Input** | `NightGuardError`, attempt. |
| **Expected output** | `RetryDecision { retry: boolean, delayMs, reason }`. |
| **Success condition** | Retryable error retried up to limit then `failed`/`awaiting_human_review`; non-retryable not retried. |
| **Failure condition** | Attempt count reset after restart fails test. |
| **Test procedure** | Unit test + restart test. |
| **Evidence required to mark verified** | Test output. |

#### F70 — Execution History

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · C S Deeraj · planned |
| **Priority rationale** | Reports and audits. |
| **Dependencies** | F63 |
| **Expected behaviour** | `HistoryStore` appends `AttemptRecord` per attempt to `runs/<runId>/history.jsonl` and maintains `runs/index.json`. |
| **Preconditions** | — |
| **Input** | Attempt data. |
| **Expected output** | Retrievable via `StateStore.listRuns()`, `history.list({runId, taskId})`, `nightguard status --run-id`. |
| **Success condition** | Multiple runs and retries all retrievable. |
| **Failure condition** | A retry overwriting earlier record fails test. |
| **Test procedure** | Integration test. |
| **Evidence required to mark verified** | Test output. |

#### F71 — Idempotent Operations

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · C S Deeraj · planned |
| **Priority rationale** | Safe recovery. |
| **Dependencies** | F66, F62 |
| **Expected behaviour** | Idempotency keys: taskId (task creation), branch name (worktree/push), head branch query (PR), checkpoint seq (restore). `IdempotencyLedger` records `opKey -> result`. |
| **Preconditions** | — |
| **Input** | Operation + key. |
| **Expected output** | Existing result on repeat. |
| **Success condition** | Repeating create-task, push, create-PR, restore yields no duplicates. |
| **Failure condition** | Non-idempotent op (Tirion invocation) documented with reconciliation: reset worktree to baseSha before rerun. |
| **Test procedure** | Integration tests repeating each op twice. |
| **Evidence required to mark verified** | Test output. |


## 12. Integration procedure

1. Phase 0: merge `src/contracts/persistence.ts`, `verification.ts`; implement `FileStateStore` first (everyone needs it), then `EventBus` persistence hook with Prasannaa.
2. Phase 1 spikes V-SQ-02, V-SQ-04; worktree spike on demo-target.
3. Implement CommandRunner → build/test/regression → AcceptancePolicy (pure) → SonarAnalysis/QualityGate → VerificationPipeline.
4. IC-2 with Prasannaa and Chetan (verification stage + PrService).
5. Checkpoints, TaskRegistry, RetryPolicy, RecoveryService → crash tests → IC-4 pull-the-plug twice.
6. Configure the GitHub Action SonarQube analysis for NightGuard's own `main` (event gate) and keep it green.
