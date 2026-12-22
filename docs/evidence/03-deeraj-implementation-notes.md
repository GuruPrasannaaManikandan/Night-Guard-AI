# Deeraj: verification, persistence and recovery (doc 03)

Branch `feat/deeraj-on-orchestration` is built on `feature/prasannaa-omega-orchestration` (PR #2). It uses
Prasannaa's contracts, error helpers, EventBus and TaskStateMachine, and it replaces PR #3 (which had its own
contracts and conflicted with #2). No new dependencies: execa, string-argv and tsx from the doc are replaced
by Node built-ins, so `package.json` and the lockfile are unchanged.

## What is implemented

| Function | Module | Tests |
|---|---|---|
| F63 state | `src/persistence/FileStateStore.ts`, `atomicWrite.ts`, `jsonl.ts`, `lock.ts`, `schemas.ts` | `tests/persistence`, SIGKILL crash test `tests/crash` (`NG_CRASH_ITERATIONS`, default 10, doc says 50 on the run host) |
| F64 checkpoints | `FileStateStore.writeCheckpoint` (emits `checkpoint.written` / `checkpoint.failed`) | `tests/persistence` (read-only dir case skipped on Windows) |
| F65/F67/F68 recovery | `src/recovery/RecoveryService.ts` | `tests/recovery`: runs through the real TaskStateMachine |
| F66 dedup | `src/persistence/TaskRegistry.ts` (emits `task.created` / `task.deduplicated`) | `tests/persistence` |
| F69 retry | `src/recovery/RetryPolicy.ts` | `tests/persistence` |
| F70 history | `appendHistory` / `listHistory`, `runs/index.json` | `tests/persistence` |
| F71 idempotency | `src/persistence/IdempotencyLedger.ts` | `tests/persistence` |
| F54–F56 build/tests/regression | `src/verification/*Verifier.ts`, `CommandRunner.ts`, `testOutput.ts` | `tests/verification` |
| F57/F58 Sonar | `SonarAnalysis.ts`, `QualityGate.ts` (against `SonarClientPort`) | unit only; **live run + V-SQ-02/04 spikes pending** |
| F59/F60 acceptance | `AcceptancePolicy.ts` (pure) | exhaustive table |
| F61 isolation | `src/workspace/WorkspaceManager.ts` | real git |
| F62 PR | `PrService.ts` (against `GitHubPort`) | unit; **live PR pending** |
| Pipeline | `VerificationPipeline.ts` | real worktree end to end |
| F24–F26 flaky | `src/testing-analysis/FlakyTestAnalyzer.ts` | unit. F27–F30 deferred (P2) |

`src/orchestration/ports.ts` now re-exports `RetryPolicy`, `TaskRegistry` and `RecoveryService` from my modules.
A compile-time check in `tests/verification/workspace-pr.test.ts` proves my classes satisfy every port.

Nothing is marked `verified`: §20 needs the live Sonar run, a live PR and the pull-the-plug procedure.

## Answers to OMEGA_INTEGRATION_NOTES §4 (Prasannaa's questions)

| Question | Answer |
|---|---|
| `appendEvent(e): Promise<ExecutionEvent>` | **Agreed.** The store assigns `seq`, keeps the bus's `eventId` and `ts`, and returns the stored event. |
| `writeArtifact(runId, relPath, data)` (D15) | **Agreed and implemented**: atomic JSON write, refuses paths outside the run dir. |
| Reading `heartbeat.json` | Added `FileStateStore.readArtifact(runId, relPath)`. Propose adding it to `StateStore` in the contract. |
| `TaskRegistry` emits `task.created` / `task.deduplicated` | **Yes**, through the EventBus. |
| `RecoveryService.apply` reconciles through the state machine | **Yes.** `plan()` is read-only. `apply()` uses `transition(..., { recovery: true })`, resets worktrees and brings resumable tasks to **`queued`**, because the engine only launches queued tasks. `keepAttempt` is used when the interrupted work never started (D6). Wire it as `transition: sm.transition.bind(sm)`. |
| Does PrService push? | **No.** PrService only creates or reuses the draft PR. PublishStage commits and pushes first (your I4 order). |
| Lock `.nightguard/locks/<repositoryId>.lock` (D16), `pid.json` | **Agreed.** Recovery reads `runs/<runId>/pid.json` and returns `RUN_LOCKED` while that pid is alive. |

## Open items for Prasannaa (engine)

1. **Re-verify only after a crash.** The engine has no path to rerun just verification for a task left in
   `verifying`. Until it does, recovery falls back to `restart_stage` (reset the worktree and requeue) and logs
   `recovery.state_reconciled` with `fallback`. `RecoveryDeps.rerunVerification` is the hook to wire when ready.
2. **Accepted but no PR after a crash.** `RecoveryDeps.publishAccepted` is the hook. Without it, recovery leaves
   the task `accepted` with `lastError = PR_CREATE_FAILED`, so the report shows it.
3. **VerificationResults are persisted as artifacts** (`verification/<executionId>/result.json`), not in
   `RunState`. PrService's guard and recovery read them from there. No contract change was needed.
4. **Flaky test in your suite:** `tests/orchestration/engine.test.ts` expects `peakConcurrency` to be 2. It
   failed once in a full run on Windows (and once on the untouched branch), and passed 3 out of 3 when run alone.
   It looks timing-sensitive.
5. **Windows `pnpm format:check`** flags 10 untouched config files because of CRLF line endings on checkout
   (`core.autocrlf`). Linux CI is unaffected. A `.gitattributes` with `* text=auto eol=lf` would fix it.

## Implementation notes

- `FileStateStore`: use **one instance per process**. Two instances on the same run would overwrite each other's
  cached state.
- A valid `state.json` is authoritative, because the state machine persists before it emits (D7). Recovery falls
  back to the checkpoint snapshot plus replayed `task.state_changed` events only when `state.json` is corrupt.
- Checkpoint files carry an extra `lastEventSeq` (not part of the shared `Checkpoint` type) for that replay.

## Response to the PR #3 review (Issue #6)

| Review item | Status on `feat/deeraj-on-orchestration` |
|---|---|
| Remove npm `package.json` / `package-lock.json` / `tsconfig.json` | Done. This branch sits on the unified pnpm root from #2 (zod 4.6.7, ulid 3.0.2) and adds no dependencies. |
| Duplicate `src/workspace/git.ts` | Removed. `WorkspaceManager` takes a `GitRunner`, which is the `run(cwd, args)` subset of Agneay's `Git`, so you pass `new ExecaGit()`. Tests use a stand-in until #4 lands. |
| `StateStore.writeArtifact` | Implemented (atomic, path-escape checked). |
| Contracts: `appendEvent`, `DiscoveryTaskId`, `RunState.discoveries` | Uses the #2 contracts as they are (C1, C5, C6). `RunStateSchema` validates `discoveries`. My 7 proposals are reduced to 2: `StateStore.readArtifact` and `PullRequestRecord.body?`. VerificationResults are artifacts, `lastEventSeq` lives in a sidecar file, and recoveries are artifacts, so the other 5 need no contract change. |
| `VerificationPipeline.verify`, `WorkspaceManager.verifyIsolation` signatures | Match `ports.ts`, which is checked at compile time in `tests/verification/workspace-pr.test.ts`. |
| `PrService.createForAcceptedTask` | Signature matches `ports.ts`. URLs are canonical (`<repo htmlUrl>/pull/<n>`). An existing PR is reused only if its body contains `nightguard:task=<taskId>`; an unmarked PR gives `ILLEGAL_STATE` and nothing is created. The port is Agneay's `GitHubAdapter` with his exact shapes, and the adapter should return `body` from `pulls.list`. |
| Verification events go through `EventBus.emit` | Yes for the pipeline, recovery and registry. The store's own `checkpoint.*` events go through the bus too once `store.attachBus(bus)` is called. |
| `RecoveryService.apply()` ↔ `WorkflowEngine.resume()` cycle | No cycle. `apply()` never calls the engine: `resume(session, record)` calls `apply`, then launches the queued tasks. |
| Attempt double-increment | One owner: the state machine (`retry_pending → queued`). `keepAttempt` is used when the work never started. |
| Residual `retry_pending` | Included: requeued (or `failed` when the retry budget is spent). |
| `{ recovery: true }` | On every recovery transition. |
| `pid.json` + `.nightguard/locks/<repoId>.lock` | Both checked (`RecoveryDeps.locksDir`). A live pid gives `RUN_LOCKED`. |
| `RegressionVerifier.recordBaseline` | Wired. The pipeline records the baseline once per run in a throw-away detached checkout of `baseSha` (`WorkspaceManager.withCleanCheckout`). |
| Sonar `pull_request` fallback | If the branch scan fails and a PR exists (`PipelineDeps.pullRequestFor`), it rescans with `sonar.pullrequest.key/branch/base`. |
| CI | typecheck, lint, prettier, madge, 298 tests, build: all green locally. CI sets `autocrlf false`, so the Windows CRLF warnings do not apply there. |
