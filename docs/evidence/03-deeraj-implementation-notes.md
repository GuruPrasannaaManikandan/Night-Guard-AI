# Deeraj — implementation notes (verification, persistence, recovery)

Branch: `feat/deeraj-verification-recovery`. Scope = doc 03 only.

## Implemented (unit/integration tested; `npm test`)

| Function | Module | Status |
|---|---|---|
| F54 build | `src/verification/BuildVerifier.ts`, `CommandRunner.ts` | implemented |
| F55 tests | `src/verification/TestVerifier.ts`, `testOutput.ts` | implemented |
| F56 regression | `src/verification/RegressionVerifier.ts` | implemented |
| F57/F58 Sonar analysis + gate | `src/verification/SonarAnalysis.ts`, `QualityGate.ts` | implemented against `SonarClientPort`; **needs live run (NG_IT_SONAR) + V-SQ-02/04 spikes** |
| F59/F60 acceptance | `src/verification/AcceptancePolicy.ts` | implemented (pure, exhaustive table test) |
| F61 isolation | `src/workspace/WorkspaceManager.ts` | implemented (real git in tests) |
| F62 PR | `src/verification/PrService.ts` | implemented against `GitHubPort`; **needs live PR** |
| F63 state | `src/persistence/FileStateStore.ts`, `atomicWrite.ts`, `jsonl.ts`, `lock.ts` | implemented; SIGKILL test (`NG_CRASH_ITERATIONS`, default 10; spec says 50) |
| F64 checkpoints | `src/core/checkpoints/CheckpointService.ts` | implemented (read-only dir test skipped on Windows) |
| F65/F67/F68 recovery | `src/recovery/RecoveryService.ts` | implemented with fake stages; **pull-the-plug (§9) pending full integration** |
| F66 dedup | `src/persistence/TaskRegistry.ts` | implemented |
| F69 retry | `src/recovery/RetryPolicy.ts` | implemented |
| F70 history | `FileStateStore.appendHistory/listHistory`, `runs/index.json` | implemented |
| F71 idempotency | `src/persistence/IdempotencyLedger.ts` | implemented |
| F24–F26 flaky | `src/testing-analysis/FlakyTestAnalyzer.ts` | implemented (P1) |
| F27–F30 | — | deferred (P2), `FlakyTestAnalyzer.DEFERRED` |

None is marked `verified`. Per §20, that needs live evidence under `docs/evidence/<Fxx>/`.

## Integration seams (ports to swap for the real modules)

- Prasannaa: `RecoveryDeps.transition` → `TaskStateMachine.transition`; `RecoveryDeps.resume` → `WorkflowEngine.resume`; pause dispatch when `CheckpointService.failed`.
- Chetan: `SonarClientPort` (`getCeTask`, `getQualityGate`); `PipelineDeps.checkIssueResolved`.
- Agneay: `src/workspace/git.ts` (`Git` port) → `src/repository/git.ts`; `GitHubPort` / `findPullRequestByHead`.

## Proposed `src/contracts` changes (need all-four approval, §19)

1. `StateStore.appendEvent(e: Omit<ExecutionEvent,'eventId'|'seq'|'ts'>): Promise<ExecutionEvent>`: the store assigns `seq` (§7.9 says so), so it can't take a full event.
2. `RunState.verifications?: Record<executionId, VerificationResult>` and `RunState.recoveries?: RecoveryRecord[]`: PrService guard and recovery need a persisted accepted result.
3. `Checkpoint.lastEventSeq`: needed to replay "events after the checkpoint".
4. `PullRequestRecord.body?`: needed to check the `nightguard:task=` marker.
5. `CommandSpec.secretEnv?`: SONAR_TOKEN goes to the scanner only.
6. Acceptance reason `revision_mismatch` (evidence revision ≠ worktree HEAD); the doc lists the rule but no reason code.
7. `ErrorCode` includes `NOT_IMPLEMENTED` for Phase 0 stubs.

## Recovery note

§9 persists `state.json` before emitting `task.state_changed`, so a valid `state.json` may be one transition ahead of the log. Recovery treats a valid `state.json` as authoritative and logs `recovery.state_reconciled`. It falls back to the checkpoint snapshot plus replayed events only when `state.json` is corrupt.

## Tooling

npm + TypeScript 5.9 + vitest + tsx (pnpm not installed here; switching is mechanical). `package.json`/`tsconfig.json` are a minimal Phase-0 skeleton; merge them into the shared one.
