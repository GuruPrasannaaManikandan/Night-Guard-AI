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

## 4. Interfaces that affect other developers (please confirm)

| Owner | Item | What orchestration does now |
|---|---|---|
| Deeraj | `StateStore.appendEvent(e): Promise<ExecutionEvent>` (matrix §7.8 says `void`) | EventBus needs the stored event with its `seq`. |
| Deeraj | `StateStore.writeArtifact(runId, relPath, data)` (D15) | Used for `stage-outputs/<executionId>.json`, `heartbeat.json`, `pid.json`. |
| Deeraj | Reading `heartbeat.json` | `StatusProvider` reads `<runsDir>/<runId>/heartbeat.json` directly through `fileHeartbeatReader`. A `StateStore.readArtifact` would be cleaner. **Proposal.** |
| Deeraj | `TaskRegistry.upsert` emits `task.created` / `task.deduplicated` (matrix §8) | The engine does not emit them. |
| Deeraj | `RecoveryService.apply(record)` reconciles interrupted tasks through the state machine (`recovery: true`) | `WorkflowEngine.resume` calls `apply`, then rebuilds the graph and continues the loop. |
| Deeraj | `PrService.createForAcceptedTask` is called after commit and push (I4) | Please confirm PrService does not also push. |
| Chetan | `PlanInput` (D13) and `RepairService.prepare/complete`, `TirionAdapter.buildArgs` | Used exactly as transcribed in `src/orchestration/ports.ts`. Supervisor timeout = `tirion.timeoutSec × 1000 + 60 s`. |
| Agneay | `ReportBuilder.build(runId): Promise<Result<MorningReport>>` and `ReportRenderer.renderAll(report, narrative?)` | **Assumption.** Doc 04 gives no signatures. The reporter agent's tools call these. |
| Agneay | Detached child entry: `node <cli> run … --internal-child --run-id <id>` | `spawnDetached` waits up to 30 s for `session.started` / `session.failed_to_start`. The CLI must create the session with that runId. |
| Agneay | `nightguard stop` → `writeStopFile(runsDir, runId)`; cron → `CRON_NOT_IMPLEMENTED` (exit 2) | Exported from `src/orchestration/index.ts`. |
| All | Lock path `.nightguard/locks/<repositoryId>.lock` (D16), not `runs/.lock-<id>` as F75's text says | D16 recommendation applied. |
| All | `runs/<runId>/pid.json` (JSON) instead of `runs/<runId>/pid` | It goes through `writeArtifact`, which writes JSON. |

Every review-package decision D1–D18 that orchestration touches was implemented with the **recommended option**. They are still pending four-way confirmation. The exact matrix edits, including the new items C12–C15 found while fixing review findings, are in [proposals/PR2_CONTRACT_CHANGES.md](proposals/PR2_CONTRACT_CHANGES.md) with a sign-off table. `INTEGRATION_MATRIX.md` is unchanged until the owners confirm.

## 5. Function status

| ID | Implemented in | Automated tests (run) | Remaining for `verified` |
|---|---|---|---|
| F39 | `OmegaRuntimeFactory`, `runtime/omega.ts`, `agents/definitions.ts` | `omegaRuntime.test.ts` (real Omega; missing model; failed probe; unknown vendor) | live `NG_IT_OMEGA=1` + events file |
| F40 | `TaskDispatcher` (repair and verify stages) | `dispatchHandoff.test.ts`, `engine.test.ts`, `omegaRuntime.test.ts` (real Omega run id) | live slice events; durable-run submission (doc 01 F40 names `DurableRunController.submit` for agent stages — not used yet) |
| F41 | `HandoffManager.send` | `dispatchHandoff.test.ts`, `omegaRuntime.test.ts` | live slice inspection |
| F42 | `HandoffManager.handoff/ack`, engine chain | `dispatchHandoff.test.ts`, `engine.test.ts` (full chain) | live slice |
| F43 | `WorkflowEngine` | `engine.test.ts` (timestamps, limit 2, dependency order) | — (unit evidence suffices per spec) |
| F44 | `AgentStatusTracker` + Omega hooks | `agentStatus.test.ts`, `endToEnd.int.test.ts` | `nightguard status` (Agneay CLI) |
| F45 | `TaskGraph` + engine | `taskGraph.test.ts`, `engine.test.ts` | — |
| F46 | `AgentFailureHandler` + engine (incl. throwing stages) | `dispatchHandoff.test.ts`, `engine.test.ts`, `endToEnd.int.test.ts` | live: kill Tirion mid-run; Deeraj's real RetryPolicy |
| F72 | `WorkflowEngine` loop + rediscovery | `engine.test.ts` | live 30-min rehearsal, then the 6-hour run |
| F73 | `Scheduler` | `runtime.test.ts` | — |
| F74 | `Detach` | `detach.int.test.ts` (real detached process) | manual: close terminal, `status` from a new shell |
| F75 | `SessionManager` | `runtime.test.ts` | — |
| F76 | `Heartbeat`, `StatusProvider` | `runtime.test.ts` | compare with real `state.json` |
| F77 | `ShutdownController` + engine + subagent cancel; `resume` | `runtime.test.ts`, `engine.test.ts` (incl. resume with a fake RecoveryService), `endToEnd.int.test.ts` (real supervisor) | `resume` with Deeraj's real RecoveryService; `rerun_verification` needs proposal C12 |
| F78 | `resolveLimits`, engine, RepairStage | `runtime.test.ts`, `engine.test.ts`, `endToEnd.int.test.ts` (real supervisor timeout) | live Tirion timeout |

Test fakes for other owners' services live only under `tests/fakes/` and never ship. No production adapter for persistence, retry policy or task registry exists in `src/`.

## 6. How to run

```
pnpm validate                                  # typecheck, lint, format, cycles, tests, build
NG_IT_OMEGA=1 OMEGA_MODEL=<vendor:model> <PROVIDER_KEY>=… pnpm test:live
```

## 7. Not done yet

- Live runs: they need a model key, Node ≥ 22.18, and teammates' real modules (IC-2).
- `docs/evidence/omega-trace/<runId>/events.jsonl` (deliverable 7) comes from the first live slice.
- The CLI wiring (`nightguard run/status/stop/doctor`) is Agneay's. It calls `SessionManager`, `prepareRun`, `ShutdownController`, `Heartbeat` and `OmegaRuntimeFactory.probe`.
