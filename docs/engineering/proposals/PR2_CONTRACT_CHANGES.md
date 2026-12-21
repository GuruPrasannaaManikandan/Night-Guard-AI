# Proposed INTEGRATION_MATRIX changes from PR #2 (needs four-way confirmation)

**Status: proposal. `INTEGRATION_MATRIX.md` has not been changed.** It raises Gemini review finding #3 on PR #2: `src/contracts/` differs from the matrix without four-way approval. PR #2 implements the recommended option of each review-package decision (D1–D18). Once the owners below confirm, the matrix is edited in a separate docs PR. If an owner rejects a change, the code is reverted to the matrix text in this PR before merge.

Every change is **additive or type-compatible** unless marked ⚠.

| # | Decision | Matrix today | Branch today (`src/contracts/…`) | Owners to confirm | Proposed matrix edit |
|---|---|---|---|---|---|
| C1 | D1 discovery ids | `AgentMessage.taskId: TaskId`, `AgentStatusRecord.currentTaskId?: TaskId` (§7.3), `ExecutionEvent.taskId?: TaskId` (§7.9), `TaskStage = 'plan'\|'repair'\|'verify'\|'publish'\|'report'` (§7.4) | `DiscoveryTaskId` (`dt-<runId>-NNN`) and `WorkItemId = TaskId \| DiscoveryTaskId` in `common.ts`. Those three fields become `WorkItemId`. `TaskStage` gains `'discover'`. New `Task.discoveryTaskId?`, `RunState.discoveries`, `DiscoveryCycle`. | Agneay (event sink, report), Deeraj (`RunState`), Chetan (`PlanInput`) | §6.1: add the `DiscoveryTaskId` format. §7.1/7.3/7.4/7.8/7.9: the fields above. ⚠ Readers that assume every `taskId` starts with `t-` must accept `dt-…`. |
| C2 | D2 event types | §8 catalogue | Adds `task.started`, `task.finished`, `recovery.state_reconciled`, `agent.message_rejected`, `discovery.started`, `discovery.completed` | All, especially Agneay (Logger, report) | §8: add the six rows with producer P (D for `recovery.state_reconciled`). |
| C3 | D3 error codes | §10 | Adds `NOT_IMPLEMENTED` (internal, no retry, P), `DEP_REGISTRY_UNAVAILABLE` and `DEP_AUDIT_UNAVAILABLE` (retryable, C) | Chetan, all | §10: add the three rows. |
| C4 | D4 state reasons | `stateReason?: string` | `StateReason` union (`no_change`, `retries_exhausted`, `DEPENDENCY_FAILED`, `BLOCKED_PERMISSIONS`, `INSUFFICIENT_CONTEXT`, `quality_gate_failed`, `agent_unavailable`, `shutdown`, `limit_exceeded`) plus `string & {}`, so any string still type-checks | Deeraj, Agneay | §7.4: list the reasons tests assert on. The engine also sets `not_reconciled_by_recovery` (see C15); a failed dispatch takes its reason from `RetryPolicy`. |
| C5 | D5 `rejected → failed` | The §9 table has no edge; the §9 prose (line ~719) already says a rejected task with no retry "is moved to `failed`" | Edge present; `rejected` is never terminal | Deeraj | §9 table: add `rejected → failed` (reason `retries_exhausted`). |
| C6 | D6/D7 behaviour | Not specified | Only TaskStateMachine changes `attempt`, on `retry_pending → queued` (`keepAttempt` for work that never started). Order: validate → update → `task.state_changed` → checkpoint. | Deeraj (recovery must **not** increment `attempt` itself) | §9: add both rules. |
| C7 | D12 limits/progress | — | New `ExecutionLimits`, `RunProgress` in `orchestration.ts` | Agneay (`status` command) | §7.3: add both types. |
| C8 | D13 config/plan input | Config shape in §11.1, `PlanInput` only in doc 02 | `NightGuardConfig` type in `contracts/config.ts` (loader stays Agneay's); `PlanInput` in `maintenance.ts` | Agneay, Chetan | §7: list `config.ts`; §7.5: add `PlanInput`. |
| C9 | D14 workspace | `Workspace` in §7.6 (`repair.ts`) | Moved to `workspace.ts`; `repair.ts` re-exports it, so old imports still compile | Deeraj, Chetan | §7.6 → new §7.6a `workspace.ts`. |
| C10 | D15 artifacts | — | `StateStore.writeArtifact(runId, relPath, data): Promise<Result<string>>` | **Deeraj** | §7.8: add it. Paths in use: `stage-outputs/<executionId>.json`, `heartbeat.json`, `pid.json`. |
| C11 | event seq | ⚠ `appendEvent(e): Promise<void>` (§7.8) | `Promise<ExecutionEvent>` (returns the event with its `seq`) | **Deeraj** | §7.8: change the return type. EventBus needs it to return the stored event (§7.9 says the store assigns `seq`). |
| C12 | **new** | — | Not in code yet | **Deeraj** | Add `StateStore.readArtifact(runId, relPath): Promise<Result<unknown \| null>>`. Without it, `WorkflowEngine.resume` can't reload the `RepairExecution` for `rerun_verification`, so it restarts the stage instead (safe, but a repeat repair). `StatusProvider` reads `heartbeat.json` straight from disk. |
| C13 | **new** | — | Ports in `src/orchestration/ports.ts`: `ReportBuilder.build(runId): Promise<Result<MorningReport>>`, `ReportRenderer.renderAll(report, narrative?): Promise<Result<string[]>>` | **Agneay** | Doc 04 §6: confirm or replace these signatures. The reporter agent's tools call them. |
| C14 | **new** | Doc 03 §5 step 5: "`apply` hands to `WorkflowEngine.resume`" | `WorkflowEngine.resume(session, record)` calls `RecoveryService.apply(record)` and then continues the recovered tasks | **Deeraj** | Doc 03 §5: state that `apply` does **not** call the engine; the CLI calls `plan` then `engine.resume`. Otherwise `apply` would run twice. |
| C15 | **new** | Doc 03 §5 classification table | After `apply`, the engine makes every non-terminal task runnable: `retry_pending → queued` (attempt kept if interrupted from `assigned`); `verifying → retry_pending → queued`; leftover `interrupted` / `assigned` / `running` → `awaiting_human_review` (`not_reconciled_by_recovery`); `accepted` untouched | **Deeraj** | Doc 03 §5: add the post-`apply` states the engine expects. |
| C16 | text only | F75 says the lock is `runs/.lock-<repositoryId>`; F74 says `runs/<runId>/pid`; F44 lists `role` in `AgentStatusRecord` | Lock at `.nightguard/locks/<repositoryId>.lock`, which **matches matrix §6 already**; `pid.json`; no `role` (matches §7.3) | All | Fix the F75, F74 and F44 rows in §13 and doc 01 §8. |
| C17 | informational | — | `src/index.ts` package entry re-exports `contracts` and the orchestration public interface (doc 01 §5) | All | None; just so imports are known. |
| C18 | **new** | Doc 04 §4.2: `nightguard run` "creates session, prints runId, starts WorkflowEngine" | `runSession(input): Promise<RunSessionOutcome>` and `exitCodeFor(error)`, exported from `src/orchestration/index.ts`; returns `{ state, runId, exitCode, error? }` | **Agneay** | Doc 04 §4.2: the CLI calls `runSession` for the foreground run and for `--internal-child`, and exits with its `exitCode` (doc 04 §4.1). |
| C19 | **new** | §6.2 lists `locks/<repositoryId>.lock` | Also `locks/<id>.lock.<pid>.<rand>.tmp` (for a moment) and `locks/<id>.lock.break/` (only while a stale lock is broken) | All | §6.2: list both; `.nightguard/` is already gitignored. |

## Sign-off

| Owner | Items | Decision |
|---|---|---|
| Deeraj | C1, C4, C5, C6, C9, C10, **C11**, **C12**, **C14**, **C15** | pending |
| Chetan | C1, C3, C8, C9 | pending |
| Agneay | C1, C2, C4, C7, C8, **C13**, **C18** | pending |
| Prasannaa | all (author) | proposed |

The same decisions D1–D18 are also in the shared review doc (sign-off table with dropdowns).
