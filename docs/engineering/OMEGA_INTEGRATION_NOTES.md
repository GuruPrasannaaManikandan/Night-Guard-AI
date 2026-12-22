# Omega integration notes (Prasannaa — F39–F46, F72–F78)

Status: **implemented on `feature/prasannaa-omega-orchestration`, not yet reviewed or merged.**
Every behaviour below has an automated test that was run (see §6). Nothing here is marked `verified` in
INTEGRATION_MATRIX §13: that needs the live procedures in §7 (a real model key, teammates' real modules
and the 30-minute rehearsal).

## 1. Versions

| Item | Value |
|---|---|
| `@future-agi/omega-core` | `1.9.0`, pinned exactly (`.npmrc save-exact=true`) |
| Node | `engines >=22.18.0` (Omega's own minimum). Tested locally on **22.14.0**: Omega imports and runs, pnpm warns. **Upgrade to ≥22.18 before the live runs.** |
| TypeScript / Vitest / zod | 6.0.3 / 5.1.2 / 4.6.7 |

Only `src/runtime/omega.ts` imports `@future-agi/omega-core` (checked by grep; tests also import `@future-agi/omega-core/testing`).

## 2. Omega API as used, and differences from doc 01 §4.1

Verified in the spikes (`docs/evidence/spikes/`) and against the installed typings:

- `createOmega({ providers, agents })`, `agent({ id, name, instructions, model, tools, handoffs })`, `tool({ name, description, inputSchema, execute })`. The root import re-exports the framework API.
- `createProviderFromModel(spec)`: the provider id is the **full spec**, so `agent.model` is the same string.
- `app.run(id, input, { maxHandoffs, signal, onAgentStart, onAgentEnd, onHandoff })`. Hooks only observe: a thrown error is swallowed and traced as `hook.failed`. `context.runId` was `undefined` inside the hooks, so NightGuard never relies on it.
- A routed handoff shows up as `RunOutput.metadata.handoffChain` (for example `['scout','planner']`); `result.handoff` is `undefined` after routing.
- Tool `execute` receives an extra `callId` argument. The wrapper strips it.
- `DurableRunController({ runtime: app.runtime, store: new FileDurableRunStore(path), maxRunDurationMs })`, then `submit(agent.spec, { input }, { metadata })` and `dispatch(id)`. The store file is AES-256-GCM encrypted (`OMEGA_STORE_KEY`, or Omega's home `store.key`).
- `SubagentSupervisor` + `createShellSubagentProfile` + `LocalSandbox({ mode:'local', root, inheritEnv:false, secretEnv })`. The task arrives on stdin. Statuses are `succeeded | failed | timed_out | cancelled`. **A timed-out process reports exit code 1 on Windows, not `null`**, so code keys on `status`.

The handle differs from doc 01 §4.1 on purpose. `OmegaRuntimeHandle` exposes `runAgent / runDurable / startSubagent / waitSubagent / cancelSubagent / dispose` instead of the raw `app / durable / supervisor`, so no other module can import or misuse Omega types.

## 3. Design decisions made while implementing (and why)

| # | Decision | Rationale |
|---|---|---|
| I1 | Stage results come from **tool records**, never from model text. Each Omega call runs inside an `AsyncLocalStorage` execution scope (`src/agents/scope.ts`). Tools read their inputs from the host scope and record the real service output. | Doc 01 §3.4 says the decision is computed in code. Concurrent verifier runs can't see each other's inputs (tested). |
| I2 | If an agent skips a required tool, the stage fails with `AGENT_RUN_FAILED` (retryable) and goes through F46. | Fail closed: no hidden host-side substitute for the agent's work. |
| I3 | Scout→planner uses the **native Omega handoff** (`maxHandoffs: 1`). If the model does not hand off, the engine starts the planner itself in the same scope, and the handoff is recorded with `via: 'host'`. | Keeps discovery robust without hiding which path was taken. Every other handoff (planner→repair→verifier→reporter) is host-side through HandoffManager. |
| I4 | Order on acceptance: `verifying → accepted` → `WorkspaceManager.commit` → `push` → `PrService.createForAcceptedTask`. A PR failure **does not un-accept** the task: it is stored in `task.lastError`, and recovery's `reconcile_pr` picks it up. | Doc 03 §2: PrService requires `task.state === 'accepted'`, and `commit` runs "only after accepted". |
| I5 | Verification `rejected` with attempts left goes `rejected → retry_pending → queued` immediately (delay 0). Infrastructure errors use `RetryPolicy.decide` delays. | Rejection is a verdict, not a transient fault. |
| I6 | `AgentFailureHandler` never retries past `maxAttempts`, whatever the policy says. A retryable error that ran out of attempts gets reason `retries_exhausted` (D4). From `verifying` the §9 path to `failed` is `retry_pending → failed`. | F78 says counters are asserted; only legal §9 edges are used. |
| I7 | Same-file edges: tasks that already exist rank before new ones, so new tasks wait for them (`requiredState: 'terminal'`). A dependency cycle among new tasks marks them `skipped` (`TASK_DEPENDENCY_CYCLE`). | F45, doc 01 §4.5. |
| I8 | `maxTasksPerRun` counts **distinct** tasks started, so retries do not use up the budget. Hitting it emits `limit.exceeded` once, and the run then ends when the started tasks finish. | F78. |
| I9 | Workflows other than `tech_debt` are recorded `skipped` in `RunState.workflows`. | They belong to other owners' modules. Nothing is faked. |
| I10 | `GITHUB_TOKEN`, `SONAR_TOKEN` and `OMEGA_STORE_KEY` are filtered out of the Tirion sandbox `secretEnv`, even if passed in. | Tested with the real LocalSandbox. |
| I11 | A stage that **throws** (instead of returning a failed `Result`) becomes `AGENT_RUN_FAILED` and takes the normal F46 path. Any other exception in a task's run goes through a safety net: active task → AgentFailureHandler (or `interrupted` while stopping); a task already in `retry_pending` is re-queued. | Before `b5cbfbd` such a task stayed in `running` forever. |
| I12 | The verify stage is dispatched through TaskDispatcher after the repair→verifier handoff: verifier availability is checked and `task.assigned` emitted, without a state change (§9 has no `running → assigned`). An unavailable verifier fails the task through AgentFailureHandler (`AGENT_UNAVAILABLE` is not retryable). | F40. Never verifies or accepts without a dispatched verifier. |
| I13 | Omega 1.9.0 assigns run ids itself (`RunInput` has no id), so `TaskAssignment.omegaRunId` is bound when the verifier's Omega run returns (`StageContext.onOmegaRun` → `TaskDispatcher.bindOmegaRun`). It is persisted in the verifier's stage output. Repair assignments have none: Tirion is an Omega subagent session (`RepairExecution.omegaSessionId`). | F40. |
| I14 | `resume()` continues every task `RecoveryService.apply` left non-terminal (see the proposal, C15), so no `retry_pending` or `verifying` task is stranded. `rerun_verification` currently restarts the stage, because the `RepairExecution` can't be read back without `StateStore.readArtifact` (proposal C12). | Gemini review #1. |
| I15 | A task whose repair agent is unavailable stays `queued`, gives its `maxTasksPerRun` slot back and is reported once (`task.handoff_failed`, reason `AGENT_UNAVAILABLE`) until the agent is available again. It no longer keeps an idle run alive or hot-loops. | Gemini review #2. |
| I16 | A discovery cut short by a stop request is recorded `interrupted` (not `failed`). `providers: []` means no override (it used to crash). `src/index.ts` is the package entry for `main` / `exports`. | Gemini review #6, #5, #4. |
| I17 | Verifier and reporter run as Omega durable runs (`submitDurable` + `dispatchDurable`); the durable run id is the assignment's `omegaRunId`. Scout/planner discovery stays a direct `app.run`, because it needs a native Omega handoff inside one run. | F40, doc 01. |
| I18 | `runSession` (`src/orchestration/runSession.ts`) is the one entry point for `nightguard run` and the detached child; exit codes follow doc 04 §4.1 (`exitCodeFor`). | Proposal C18. |
| I19 | Lock files: the lock is hard-linked from `<lock>.<pid>.<rand>.tmp`; breaking a stale lock is guarded by the directory `<lock>.break`. Both live in `.nightguard/locks/`. | F75, proposal C19. |
| I20 | A stage that ignores the abort signal past the 30 s shutdown grace has its task marked `interrupted` (`shutdown_grace_expired`). If that stage returns later, it can only emit `agent.failed`; the task does not advance. | F77. |
| I21 | The intermittent F43 failure ("expected 3 to be <= 2") was in the test's metric (intervals that intersect one interval), not in the engine. The test now uses a sweep-line maximum and a clock-free in-flight counter. | Commit `0702ab6`. |
| I22 | A run ends `completed` only when no work was lost. `finish()` marks every task still active as `interrupted` (retrying a failed write) and ends the session `failed` (`unfinished_tasks`, exit 1) if a task was lost: found active, `retry_pending` or `rejected` at an idle end, or `queued` without a reason (budget, unavailable agent). A requeue now counts as pending work until it is persisted. | Audit 2026-12-22: 5 of 12 runs on Deeraj's real store ended `completed` with unfinished tasks. |
| I23 | `maxDurationMinutes` is measured from when the engine starts working, not from `session.startedAt`. | Proposal C20. |
| I24 | An error in `RecoveryService.apply` ends the session `failed` with that error (`RECOVERY_UNSAFE`); `WorkflowEngine.resume` does not reject. | Same rule as `start()`. |
| I25 | After recovery the engine publishes tasks that were accepted before the crash and have no PR, using the stored `VerificationResult` of the accepting execution only. Any other result, or a read error, is recorded on the task (`PR_CREATE_FAILED`) and in `pr.failed`. Does not work with Deeraj's modules until C21 is settled. | Proposal C21. |
| I26 | `resumeSession` is the entry point for `nightguard resume`, with the same lock, heartbeat, shutdown and cleanup as `runSession`. Until the recovery plan succeeds, the engine side does not change the persisted run. | Proposal C22. |
| I27 | On resume, queued dependents of a prerequisite that ended `failed` / `awaiting_human_review` during recovery are `skipped` (`DEPENDENCY_FAILED`). A discovery cycle still `running` is closed as `interrupted`, and the engine discovers again at once when the last cycle was cut short or none completed. | Audit of `a6c9e36`. |

## 4. Interfaces that affect other developers (please confirm)

| Owner | Item | What orchestration does now |
|---|---|---|
| Deeraj | `StateStore.appendEvent(e): Promise<ExecutionEvent>` (matrix §7.8 says `void`) | EventBus needs the stored event with its `seq`. |
| Deeraj | `StateStore.writeArtifact(runId, relPath, data)` (D15) | Used for `stage-outputs/<executionId>.json`, `heartbeat.json`, `pid.json`. |
| Deeraj | Reading `heartbeat.json` | `StatusProvider` reads `<runsDir>/<runId>/heartbeat.json` directly through `fileHeartbeatReader`. A `StateStore.readArtifact` would be cleaner. **Proposal.** |
| Deeraj | `TaskRegistry.upsert` emits `task.created` / `task.deduplicated` (matrix §8) | The engine does not emit them. |
| Deeraj | `RecoveryService.apply(record)` reconciles interrupted tasks through the state machine (`recovery: true`) | `resumeSession` calls `plan`; `WorkflowEngine.resume` calls `apply`, then rebuilds the graph and continues the loop. Please also wire `verificationResults` (C21). |
| Deeraj | `PrService.createForAcceptedTask` is called after commit and push (I4) | Please confirm PrService does not also push. |
| Chetan | `PlanInput` (D13) and `RepairService.prepare/complete`, `TirionAdapter.buildArgs` | Used exactly as transcribed in `src/orchestration/ports.ts`. Supervisor timeout = `tirion.timeoutSec × 1000 + 60 s`. |
| Agneay | `ReportBuilder.build(runId): Promise<Result<MorningReport>>` and `ReportRenderer.renderAll(report, narrative?)` | **Assumption.** Doc 04 gives no signatures. The reporter agent's tools call these. |
| Agneay | Detached child entry: `node <cli> run … --internal-child --run-id <id>` | `spawnDetached` waits up to 30 s for `session.started` / `session.failed_to_start`. The CLI must create the session with that runId. |
| Agneay | `nightguard stop` → `writeStopFile(runsDir, runId)`; cron → `CRON_NOT_IMPLEMENTED` (exit 2) | Exported from `src/orchestration/index.ts`. |
| All | Lock path `.nightguard/locks/<repositoryId>.lock` (D16), not `runs/.lock-<id>` as F75's text says | D16 recommendation applied. |
| All | `runs/<runId>/pid.json` (JSON) instead of `runs/<runId>/pid` | It goes through `writeArtifact`, which writes JSON. |

Every review-package decision D1–D18 that orchestration touches was implemented with the **recommended option**. They are still pending four-way confirmation. The exact matrix edits, including the new items C12–C15 found while fixing review findings, are in [proposals/PR2_CONTRACT_CHANGES.md](proposals/PR2_CONTRACT_CHANGES.md) with a sign-off table. `INTEGRATION_MATRIX.md` is unchanged until the owners confirm.

## 5. Function status and evidence

Status words: **Implemented** = the behaviour is in `src/`. **Tested** = automated tests of it pass
(other owners' services are test doubles). **Verified** = the verification method named in
INTEGRATION_MATRIX §13 is fully met. **Blocked** = what is left needs a teammate's module or credentials.
Results are from `pnpm validate` on 2026-12-22 (Windows, Node 22.14): 312 passed, 3 skipped (two
credential-gated live tests, and the real-SIGTERM test, which cannot run on Windows). See §7.

| ID | Implemented behaviour | Tests (file › case) | Result | Remaining limitation | Status |
|---|---|---|---|---|---|
| F39 | Real Omega init registers 5 agents, liveness probe, `agent.initialised`; missing model / failed probe / unknown vendor / `providers: []` ⇒ `OMEGA_INIT_FAILED`; `runSession` then marks the session `failed_to_start` (never `running`) | `omegaRuntime.test.ts` › F39 ×5; `runSession.test.ts` › init failure | pass | Live provider init (`NG_IT_OMEGA=1`) not run: no model key here | Tested; live **blocked (credentials)** |
| F40 | plan/repair/verify routed to planner/repair/verifier; unavailable ⇒ `AGENT_UNAVAILABLE`, task stays `queued` (no budget used, reported once); verifier dispatched with `task.assigned`; verifier and reporter run as Omega **durable runs** (`DurableRunController.submit` + `dispatch`); `omegaRunId` = durable run id, bound before the agent runs | `dispatchHandoff.test.ts` › F40 ×6; `engine.test.ts` › F40 verify ×4, Gemini #2 ×2; `omegaRuntime.test.ts` › durable id before run | pass | Live slice not run | Tested; live **blocked (credentials)** |
| F41 | Messages persisted with sender, recipient, taskId, type, correlationId = executionId; invalid envelope / unknown correlationId ⇒ `AGENT_MESSAGE_INVALID` + `agent.message_rejected`; the task never reaches `verifying` or `accepted` | `dispatchHandoff.test.ts` › F41/F42; `engine.test.ts` › F41/F42 ×4 | pass | Live slice not run | Tested; live **blocked** |
| F42 | scout→planner→repair→verifier→reporter handoffs with one taskId; failed persistence ⇒ `HANDOFF_FAILED` (manager leaves the state alone), then F46 retries; a failed handoff is never `accepted` | `engine.test.ts` › handoff chain, F41/F42 ×4; `omegaRuntime.test.ts` › native handoff | pass | Live slice not run | Tested; live **blocked** |
| F43 | Dependent tasks wait; at most `maxConcurrentTasks` at once; `TaskGraph.assertReady` guarded assertion fails the run closed if a blocked task is ever offered | `engine.test.ts` › F43 ×3, 8-task stress, guarded assertion, `maxSimultaneous`; `taskGraph.test.ts` › assertReady | pass, 5/5 repeated; a `<=` mutation fails both limit tests | — | **Verified** |
| F44 | `initialising→idle→running→idle`, `running→failed`; stale records reported `stale` by `StatusProvider` (never persisted) | `agentStatus.test.ts` ×5; `runtime.test.ts` › F76 | pass | Display in `nightguard status` is Agneay's CLI | **Verified** (unit, as specified); CLI display blocked (Agneay) |
| F45 | Chain, independent, failed predecessor (`skipped`, `DEPENDENCY_FAILED`), cycle (`TASK_DEPENDENCY_CYCLE`), same-file edges | `taskGraph.test.ts` ×8; `engine.test.ts` › F45 | pass | — | **Verified** |
| F46 | Retry to the limit then `failed`; other tasks' attempts untouched; thrown stages, crashes between stages, loop crashes, discovery and reporter crashes all end in a non-active state | `engine.test.ts` › F45/F46, F46 regression ×5, exceptions ×3, lost work ⇒ failed ×2; `endToEnd.int.test.ts` › Tirion exit 1 | pass | The "missing from report" check needs Agneay's report; the real RetryPolicy is Deeraj's | Tested; report **blocked (Agneay)**, RetryPolicy **blocked (Deeraj)** |
| F72 | Unattended loop with rediscovery and limits; nothing reads stdin; a durable run that asks for input fails without retry | `runSession.int.test.ts` › detached run with stdin closed; `omegaRuntime.test.ts` › parked run; `engine.test.ts` › F72/F78 | pass | Live 30-min rehearsal and 6-hour run; Tirion `fail-on-ask` is Chetan's | Tested; live **blocked (credentials, Chetan)** |
| F73 | `--start-at` only; `session.scheduled`; ≤ 60 s chunks; invalid or past ⇒ `CONFIG_INVALID`; cron ⇒ not implemented (exit 2); a stop during the wait ends `stopped` before Omega init | `scheduler.fakeclock.test.ts` ×3 (120 s ± 5 s, clock jump); `runtime.test.ts` › F73 ×3; `runSession.test.ts` › scheduled, stop during wait | pass | — | **Verified** |
| F74 | Detached child, `pid.json`, waits ≤ 30 s for `session.started`, child failure reported | `detach.int.test.ts` ×3; `runSession.int.test.ts` › detach + status from a second process, child that cannot start | pass | Manual check (close the terminal, `nightguard status` in a new shell) needs Agneay's CLI | Tested; manual step **blocked (Agneay CLI)** |
| F75 | runId per §6.1; one run per repository; lock created atomically (temp file + hard link), stale lock broken under an exclusive guard, ownership checked on create and release; `RUN_NOT_FOUND`; `RUN_LOCKED` ⇒ exit 6 | `lock.int.test.ts` › 8 real processes (free and stale lock), edge cases ×3; `runtime.test.ts` › F75 ×4; `runSession.test.ts` › RUN_LOCKED | pass; the old code fails the stale-lock race 3/3 | Listing runs uses Deeraj's `listRuns` (a fake here) | **Verified** (lock); listing with the real store blocked (Deeraj) |
| F76 | Heartbeat every 15 s (`heartbeat.json`), started with the run and always stopped; status counts from `state.json`; > 60 s ⇒ `stale: true` | `runSession.int.test.ts` › counts equal `state.json` from a second process, killed run ⇒ stale; `runSession.test.ts` › heartbeat stops; `runtime.test.ts` › F76 ×2 | pass | `state.json` is written by the test-only `FileMirrorStore`, not Deeraj's FileStateStore | Tested; real store **blocked (Deeraj)** |
| F77 | SIGINT/SIGTERM/STOP file ⇒ stop launching, cancel Tirion, active tasks `interrupted` (also when a stage ignores the abort past the grace), flush, checkpoint, `session.stopped`, exit 0; second signal ⇒ 130; `resumeSession` continues every recovered task and publishes accepted ones without a PR | `runSession.int.test.ts` › STOP file from another process, real SIGTERM (Linux CI), killed run; `runSession.test.ts` › SIGTERM ×2, resumeSession ×4; `engine.test.ts` › resume after the window, apply throws, publish after a crash ×4, dependents and discovery after a crash ×7; `engine.test.ts` › stop, grace, Gemini #1; `endToEnd.int.test.ts` › stop mid-repair | pass on Windows; the real-SIGTERM case runs only on Linux CI | `resume` with Deeraj's real RecoveryService; `rerun_verification` needs proposal C12; `flush` is Deeraj's | Tested; recovery **blocked (Deeraj)** |
| F78 | Hard caps; `maxTasksPerRun`, `maxDurationMinutes`, `maxConcurrentTasks`, `maxAttempts`; Tirion supervisor timeout; per-call Omega deadline (`omega.maxRunDurationMs`) on every durable run, with `limit.exceeded`; cancel is not a timeout | `runtime.test.ts` › F78; `engine.test.ts` › F72/F78; `endToEnd.int.test.ts` › supervisor timeout; `omegaRuntime.test.ts` › deadline, cancel | pass | `commandTimeoutSec` is enforced by Deeraj's CommandRunner (passed through, not run here); live Tirion timeout | Tested; live **blocked** |

**Counts:** Implemented 15/15. Tested 15/15. Verified 5/15 (F43, F44, F45, F73, F75) = 33 %. The other
rows are held back by the item in their last column and by the open points in §8, some of which are orchestration code.

Test fakes for other owners' services live only under `tests/fakes/` and never ship. No production adapter for persistence, retry policy or task registry exists in `src/`.

## 6. How to run

```
pnpm validate                                  # typecheck, lint, format, cycles, tests, build
NG_IT_OMEGA=1 OMEGA_MODEL=<vendor:model> <PROVIDER_KEY>=… pnpm test:live
```

## 7. Test runs

- `pnpm validate` passed three times in a row on 2026-12-22. The CI runs on ubuntu-latest and
  windows-latest are linked from PR #2.
- Multi-process tests start real Node processes with `--experimental-transform-types` and
  `tests/fixtures/register-ts.mjs`, which resolves `./x.js` to `./x.ts` before the build.

## 8. Not done yet

- Live runs: they need a model key, Node ≥ 22.18, and teammates' real modules (IC-2).
- `docs/evidence/omega-trace/<runId>/events.jsonl` (deliverable 7) comes from the first live slice.
- The CLI wiring (`nightguard run/status/stop/doctor`) is Agneay's. `nightguard run` calls `runSession`; `resume` calls `resumeSession`; `status` uses `StatusProvider`; `stop` uses `writeStopFile`; `doctor` uses `OmegaRuntimeFactory.probe`.
- **Publishing does not work with Deeraj's real modules yet** (proposal C21). The verification result is stored
  under the repair's execution id and looked up under the verify id, so every accepted task ends without a PR,
  in a normal run and after a crash. An earlier version of this section said that resume on the real modules had
  produced one PR per task. **That was wrong:** the probe behind it wrote the result under the id the engine
  expected, which hid the mismatch.
- CI and `pnpm validate` use fakes for Deeraj's modules, so they cannot show this. On 2026-12-22 this branch was
  merged locally with `feat/deeraj-on-orchestration` (`4adde35`) and tested with the real FileStateStore,
  TaskRegistry, RetryPolicy, RecoveryService, VerificationPipeline, WorkspaceManager and PrService, real git
  worktrees and a child process that is really killed (local branch `local/pr2-deeraj-integration`).
  SonarQube, the issue check, planner, Tirion and the GitHub API were stand-ins. Results: a kill during
  discovery, repair or verification is recovered; dependents of a failed task are skipped; a failing `apply()`
  ends `failed` with exit 5. Publishing passes only with the change held for C21.
- `FileStateStore.load()` can race with a write on Windows (EPERM). When that loses work, the run now ends
  `failed`. The race itself is in Deeraj's module and still open.
- A worktree edited after acceptance is still committed: nothing compares it with the verified revision before
  the PR is created. The check needs `WorkspaceManager.worktreeRevision` in the port (Deeraj).
- A process killed during a repair leaves its worktree dirty and not recorded on the task, so the next attempt
  starts from the leftovers. Verification rejects out-of-scope files, but that uses up an attempt.
- `resume` in detached mode: `spawnDetached` treats an earlier `session.started` event as a successful start, so
  the CLI must run `resume` in the foreground until C24 is decided. What a run reports when a PR could not be
  created is also open (C23).
