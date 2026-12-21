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
