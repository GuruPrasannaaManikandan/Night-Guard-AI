# 01 — Prasannaa: Omega Orchestration Engine and Agent Workflow Execution

> **NightGuard AI** — Autonomous Overnight Software Maintenance Platform · *Your repository sleeps. NightGuard works.*
> Shared contract: [INTEGRATION_MATRIX.md](INTEGRATION_MATRIX.md) (authoritative for names, types, states, events, owners).

| | |
|---|---|
| Developer | **Prasannaa** (hands-on implementer of this module) |
| Primary functions | F39–F46 (M6 AI Agent Orchestration), F72–F78 (M10 Overnight Execution and Scheduling) |
| Priority | All P0 except F73 (P1) |
| Status | all `planned` |
| Also owns | merging `src/contracts/` after four-way review; the end-to-end vertical slice integration (IC-2); the six-hour run |

---

## 1. What you build

You write the code that makes NightGuard a genuine Omega multi-agent system: Omega runtime creation, the five logical agents, task dispatch to them, handoffs between stages, the task state machine, the dependency graph, agent status, failure handling, the unattended run loop, sessions, background execution, monitoring heartbeat, graceful shutdown, and limits. You do **not** write the SonarQube client, Tirion adapter, verification checks, state files, CLI, or reports — you call them through their interfaces.

### 1.1 Source directories

```
src/runtime/omega.ts             # the ONLY file importing @future-agi/omega-core (wrapper)
src/agents/
  definitions.ts                 # agent() definitions for scout, planner, verifier, reporter
  tools/                         # tool() wrappers that call other owners' services
    scout.tools.ts  planner.tools.ts  verifier.tools.ts  reporter.tools.ts
  repair.profile.ts              # createShellSubagentProfile for tirion (args from Chetan's TirionAdapter.buildArgs)
src/orchestration/
  OmegaRuntimeFactory.ts         # F39
  TaskDispatcher.ts              # F40
  HandoffManager.ts              # F41, F42
  WorkflowEngine.ts              # F43, F72
  AgentStatusTracker.ts          # F44
  AgentFailureHandler.ts         # F46
  EventBus.ts                    # shared bus (sink to Agneay's Logger, persistence via Deeraj's StateStore)
src/core/tasks/
  TaskStateMachine.ts            # INTEGRATION_MATRIX §9
  TaskGraph.ts                   # F45
src/core/workflows/
  techDebtWorkflow.ts            # stage sequence for kind 'sonar_issue'
  stages.ts                      # StageExecutor interface + registry
src/runtime/
  SessionManager.ts              # F75
  Scheduler.ts                   # F73 (--start-at only)
  Detach.ts                      # F74
  Heartbeat.ts                   # F76
  ShutdownController.ts          # F77
  Limits.ts                      # F78
tests/orchestration/**, tests/live/omega-*.live.test.ts
```

---

## 2. Omega: what is used, and what NightGuard builds around it

Package: `@future-agi/omega-core` pinned to the exact version installed on day 0 (`pnpm add -E @future-agi/omega-core`). Never `@omega/*`. Node ≥ 22.18.0.

| Need | Omega provides (documented) | NightGuard adds |
|---|---|---|
| Agent definitions + LLM calls | `createOmega`, `agent`, `tool`, `createProviderFromModel`, `app.run` | tool wrappers around team services; zod output validation |
| Structured handoff Scout→Planner | `agent({ handoffs })`, `app.run(id, input, { maxHandoffs, onHandoff, onAgentStart, onAgentEnd })` | persisted `AgentMessage`/`HandoffRecord`; checkpoint per handoff |
| Durable LLM-stage runs | `DurableRunController` + `FileDurableRunStore` (`.nightguard/omega/runs.json`), `maxRunDurationMs`, statuses | mapping Omega run id ↔ `executionId`; NightGuard task state is the source of truth |
| Supervising Tirion | `SubagentSupervisor`, `createShellSubagentProfile`, `LocalSandbox`, `FileSubagentSessionStore`, `cancel`, statuses `succeeded/failed/timed_out/cancelled` | args/prompt from Chetan; diff capture; exit-code mapping |
| Crash recovery of Omega runs | stale recovery (`recoverStaleAfterMs`), checkpoints in the store; **at-least-once** | NightGuard checkpoint + idempotency + worktree reset (Deeraj) decide what is actually redone |
| Observability | hooks `onAgentStart/onAgentEnd/onHandoff`; trace events `run.*`; `OMEGA_TRACE_FILE` | EventBus → `events.jsonl` + `night-shift.log` |
| Task graph across many tasks | `defineTeam` is strictly sequential | `TaskGraph` + `WorkflowEngine` ready-queue (concurrency ≤ 3) |

**Boundary:** Omega's stores persist Omega's own runs/sessions. NightGuard's `RunState` (Deeraj) is authoritative for task state. On recovery NightGuard never trusts an Omega run status alone; it reconciles from git and GitHub (doc 03 §7).

### 2.1 Verification tasks you own (do before writing production code)

| ID | Question | How to verify | Done when |
|---|---|---|---|
| V-OM-01 | Exact option names/typings of `createOmega`, `agent`, `tool`, `app.run`, `DurableRunController`, `SubagentSupervisor` in the pinned version | read `node_modules/@future-agi/omega-core/dist/*.d.ts`; compile `spikes/omega-hello.ts` | spike runs; this doc §4 code updated to match |
| V-OM-02 | How `result.handoff` / `metadata.handoffChain` appear | spike with two agents and `handoffs: ['planner']` | recorded output in `docs/evidence/spikes/omega-handoff.txt` |
| V-OM-03 | `SubagentSupervisor` + `LocalSandbox` on Windows vs WSL2 | run `spikes/omega-subagent.ts` launching `tirion --version` on both | decision recorded; six-hour run host fixed |
| V-OM-04 | Whether `DurableRunController.dispatch(id)` in-process suffices (no separate `DurableRunWorker`) | spike submit→dispatch→kill→recover | chosen pattern recorded |

---

## 3. Agent design (logical roles → Omega constructs)

The five roles are implemented as **four Omega `agent()`s and one Omega subagent profile**.

### 3.1 Repository Scout (`scout`)
- **Purpose:** establish the repository context and safety preconditions.
- **Inputs:** `RunOptions`, `RepositoryConfig`. **Outputs:** `AgentMessage<{ context: RepositoryContext; branches: BranchInfo; scan: ScanResult }>` (type `stage_output`).
- **Allowed tools:** `scan_repository`, `detect_branches`, `get_github_repo` (Agneay's services). **Prohibited:** writing files, calling Tirion or GitHub write APIs.
- **Expected state:** run `starting → running`. **Failure conditions:** `REPO_*`, `BRANCH_UNKNOWN`, `GITHUB_*` non-retryable ⇒ session `failed_to_start`.
- **Retry:** GitHub transient errors 3× with backoff inside the tool. **Handoff condition:** branch info resolved and default branch protected ⇒ handoff to `planner`.
- **Functions:** F39–F42 (orchestration side), consumes F01–F04.
- **Acceptance:** live slice shows `agent.initialised(scout)`, `task.handoff scout→planner` with `scan.files > 0`.

### 3.2 Intelligence and Planning (`planner`)
- **Purpose:** turn real SonarQube issues into prioritised `RepairPlan`s.
- **Inputs:** scout output. **Outputs:** `AgentMessage<{ plans: RepairPlan[]; reviewOnly: PrioritisedIssue[]; meta: RetrievalMeta }>`.
- **Allowed tools:** `fetch_sonar_issues`, `classify_issues`, `assess_risk`, `prioritise`, `build_repair_plan` (Chetan). The LLM may add a `planner_note` to `RiskAssessment.explanation`; code rejects any LLM attempt to change `level` from `high` or set `repairable` true when rules said false.
- **Prohibited:** calling Tirion, changing files. **Failure:** `SONAR_*`; incomplete retrieval (`complete:false`) ⇒ plans created only for fetched issues, flagged in report.
- **Handoff:** for each plan the engine creates a `Task` (via Deeraj's `TaskRegistry.upsert`) and queues it for `repair`.
- **Functions:** F40–F42, consumes F07–F12.

### 3.3 Repair (`repair`)
- **Construct:** `createShellSubagentProfile({ id: 'repair', name: 'Tirion repair', command: config.tirion.binary, args: TirionAdapter.buildArgs(invocation), timeoutMs })`, sandbox `new LocalSandbox({ mode: 'local', root: workspace.path, inheritEnv: false, secretEnv: providerKeyNames })`. The task text (prompt) is written to stdin (Omega sends the task on stdin; Chetan's args use `--prompt -`).
- **Inputs:** `RepairPlan`, `Workspace`, `RepairPrompt`. **Outputs:** `RepairExecution` (Chetan builds it from supervisor result + result file + diff).
- **Prohibited:** commit, push, branch switch, approving itself (it never sees `AcceptancePolicy`).
- **Failure/retry:** per exit code mapping (doc 02 §6); retryable ⇒ `retry_pending`. **Handoff:** `ChangeSet` non-empty ⇒ `verifier`; empty ⇒ `failed(no_change)`.
- **Functions:** F40, F42, F46; consumes F13, F47–F53.

### 3.4 Verification (`verifier`)
- **Construct:** Omega `agent()` whose tools run Deeraj's checks in fixed order; the **decision is computed by `AcceptancePolicy.decide()` in code**, the agent only orchestrates and writes a short explanation.
- **Inputs:** `RepairExecution`, `Workspace`, `RepairPlan.verification`. **Outputs:** `VerificationResult`.
- **Prohibited:** editing code, overriding `decision`. **Failure:** infrastructure errors (`SONAR_UNAVAILABLE`, `COMMAND_TIMEOUT`) ⇒ `retry_pending` (stage `verify`), not rejection.
- **Handoff:** accepted ⇒ `publish` (Deeraj `PrService`) ⇒ `reporter` at end; rejected ⇒ retry path.
- **Functions:** F42, F43; consumes F54–F62, F14.

### 3.5 Reporting (`reporter`)
- **Construct:** Omega `agent()` with tools `get_run_summary`, `render_report` (Agneay). It writes the optional narrative paragraph; all numbers come from `ReportBuilder`.
- **Trigger:** end of run, on `nightguard stop`, and after recovery completes.
- **Functions:** consumes F83–F87.

### 3.6 Completion, failure, uncertainty, human-intervention signals

Every stage returns an `AgentMessage` whose `type` is one of `stage_output` (complete), `stage_failed` (with `NightGuardError`), `uncertain` (agent could not decide; task → `awaiting_human_review`, reason from payload), `needs_human` (explicit request; same transition). `ack` is written by `HandoffManager` when the receiving stage starts.

### 3.7 Agent interaction

```mermaid
sequenceDiagram
  autonumber
  participant E as WorkflowEngine
  participant S as scout (Omega agent)
  participant P as planner (Omega agent)
  participant R as repair (Omega SubagentSupervisor → tirion)
  participant V as verifier (Omega agent + AcceptancePolicy)
  participant PR as PrService (Deeraj)
  participant RP as reporter (Omega agent)
  participant ST as StateStore (Deeraj)
  E->>S: app.run('scout', input)
  S-->>E: stage_output {context, branches, scan}
  E->>ST: checkpoint(run_started)
  E->>P: app.run('planner', scoutOutput)
  P-->>E: stage_output {plans[]}
  E->>ST: upsert tasks; checkpoint(planning_completed)
  loop each ready task (≤ maxConcurrentTasks)
    E->>R: supervisor.start({task: prompt, profile, sandbox})
    R-->>E: RepairExecution (ChangeSet)
    E->>ST: task running→verifying; checkpoint
    E->>V: app.run('verifier', {execution, plan})
    V-->>E: VerificationResult
    alt accepted
      E->>PR: commit + push + draft PR (idempotent)
      E->>ST: task accepted; checkpoint
    else rejected and attempts left
      E->>ST: task rejected→retry_pending
    else rejected, exhausted
      E->>ST: task failed
    end
  end
  E->>RP: app.run('reporter', runId)
  RP-->>E: narrative; ReportBuilder writes md/json/html
```

---

## 4. Implementation design

### 4.1 Omega wrapper (`src/runtime/omega.ts`)

Code below follows the documented API; adjust names to the pinned typings after V-OM-01 **in this file only**.

```ts
import {
  agent, createOmega, createProviderFromModel, tool,
  DurableRunController, FileDurableRunStore,
  SubagentSupervisor, FileSubagentSessionStore, LocalSandbox, createShellSubagentProfile,
} from '@future-agi/omega-core';

export interface OmegaRuntimeHandle {
  app: ReturnType<typeof createOmega>;
  durable: DurableRunController;
  supervisor: SubagentSupervisor;
  agents: AgentDescriptor[];
  initialisedAt: ISODateTime;
  dispose(): Promise<void>;
}

export function buildOmega(cfg: OrchestrationConfig, tools: AgentToolset): OmegaRuntimeHandle {
  const model = cfg.model;                       // OMEGA_MODEL ?? config.omega.model
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    agents: [
      agent({ id: 'scout',    name: 'Repository Scout',          instructions: SCOUT_PROMPT,    model, tools: tools.scout,    handoffs: ['planner'] }),
      agent({ id: 'planner',  name: 'Intelligence and Planning', instructions: PLANNER_PROMPT,  model, tools: tools.planner }),
      agent({ id: 'verifier', name: 'Verification',              instructions: VERIFIER_PROMPT, model, tools: tools.verifier }),
      agent({ id: 'reporter', name: 'Reporting',                 instructions: REPORTER_PROMPT, model, tools: tools.reporter }),
    ],
  });
  const durable = new DurableRunController({
    runtime: app.runtime,
    store: new FileDurableRunStore(join(cfg.storeDir, 'runs.json')),
    maxRunDurationMs: cfg.maxRunDurationMs,
  });
  const supervisor = new SubagentSupervisor({
    store: new FileSubagentSessionStore(join(cfg.storeDir, 'subagent-sessions.json')),
  });
  return { app, durable, supervisor, agents: DESCRIPTORS, initialisedAt: new Date().toISOString(), dispose: async () => supervisor.dispose() };
}
```

`OmegaRuntimeFactory.create()` (F39) calls `buildOmega`, then performs a **liveness probe**: `app.run('reporter', 'Reply with OK')` with a 30 s timeout; failure ⇒ `OMEGA_INIT_FAILED`. Emits `agent.initialised` per descriptor and sets each `AgentStatusRecord` to `idle`.

### 4.2 Stage executor contract (`src/core/workflows/stages.ts`)

```ts
export interface StageContext { runId: RunId; task: Task; attempt: number; executionId: string; signal: AbortSignal; emit: EventBus['emit']; }
export interface StageExecutor<I, O> {
  stage: TaskStage;
  agentId: AgentId;
  run(input: I, ctx: StageContext): Promise<Result<O>>;
}
```

Stage executors are thin: they call Omega (`app.run`, `durable.submit/dispatch`, `supervisor.start/wait`) and other owners' services. Registry: `plan→planner`, `repair→repair`, `verify→verifier`, `publish→PrService (no agent)`, `report→reporter`.

### 4.3 TaskDispatcher (F40)

```ts
export interface TaskDispatcher {
  dispatch(task: Task): Promise<Result<TaskAssignment>>;   // validates agent availability, emits task.assigned, transitions queued→assigned
  release(taskId: TaskId, reason: string): Promise<void>;  // assigned→queued
}
export interface TaskAssignment { taskId: TaskId; agentId: AgentId; stage: TaskStage; executionId: string; omegaRunId?: string; assignedAt: ISODateTime; }
```

Capability table: `{ sonar_issue: { plan: 'planner', repair: 'repair', verify: 'verifier' }, pr_failure: {...same}, flaky_test: {...}, dependency_update: {...} }`. An agent whose status is `failed` or `stale` is unavailable.

### 4.4 HandoffManager (F41, F42)

```ts
export interface HandoffManager {
  send<P>(msg: Omit<AgentMessage<P>, 'messageId' | 'sentAt'>): Promise<Result<AgentMessage<P>>>; // zod-validate, persist event agent.message
  handoff(task: Task, from: AgentId, to: AgentId, output: AgentMessage): Promise<Result<HandoffRecord>>;
}
export interface HandoffRecord { taskId: TaskId; from: AgentId; to: AgentId; messageId: string; outputRef: string; acceptedAt: ISODateTime; }
```

`handoff` order: validate payload schema for `to` stage → persist output under `runs/<runId>/stage-outputs/<executionId>.json` → `task.handoff` event → checkpoint (`task_transition`) → `ack` message once the next stage starts. Any failure ⇒ `HANDOFF_FAILED`, task stays in prior state.

### 4.5 TaskStateMachine and TaskGraph (F45)

```ts
export interface TaskStateMachine {
  canTransition(from: TaskState, to: TaskState, ctx?: TransitionContext): boolean;
  transition(runId: RunId, taskId: TaskId, to: TaskState, ctx: TransitionContext): Promise<Task>; // throws ILLEGAL_TRANSITION
}
export interface TransitionContext { reason?: string; error?: NightGuardError; verification?: VerificationResult; recovery?: boolean; }

export interface TaskGraph {
  add(tasks: Task[]): Result<void>;                // detects cycles → TASK_DEPENDENCY_CYCLE
  ready(states: Record<TaskId, TaskState>): TaskId[];
  blockedBy(taskId: TaskId): TaskId[];
  onTerminal(taskId: TaskId, state: TaskState): TaskId[]; // returns dependents to skip when predecessor failed
}
```

Automatic edges: two tasks whose `RepairPlan.files` intersect get `dependsOn` from lower rank to higher rank with `reason: 'same_file'`, `requiredState: 'terminal'` (so the second runs on a fresh base after the first finishes; its worktree is created from `baseSha`, not from the first's branch).

### 4.6 WorkflowEngine and unattended loop (F43, F72, F78)

```ts
export interface WorkflowEngine {
  start(session: MaintenanceSession): Promise<void>;
  resume(session: MaintenanceSession, record: RecoveryRecord): Promise<void>; // calls RecoveryService.apply (C14)
  requestStop(reason: string): Promise<void>;
}
```

Loop (pseudo):
```
discover()                     # scout + planner, once at start and every rediscoverEveryMinutes
while !stopRequested && now < deadline && tasksStarted < maxTasksPerRun:
  ready = graph.ready(states).filter(t => t.state in [queued]) sorted by score
  while active < maxConcurrentTasks and ready not empty: launch(ready.shift())
  await race(anyActiveFinished, timer(5s), stopSignal)
  if queue empty: stopWhenIdle ? break : wait until next rediscovery
finish(): reporter, session.completed, final checkpoint
```
Each launch runs stages `repair → verify → publish` with an `AbortController` tied to `ShutdownController`. Limits (F78): Tirion `--timeout` and supervisor `timeoutMs = tirion.timeoutSec*1000 + 60s`; Omega `maxRunDurationMs`; `maxHandoffs: 1`; `maxTasksPerRun`; `maxDurationMinutes`. Exceeding emits `limit.exceeded`. `maxDurationMinutes` and `maxTasksPerRun` apply per process: a resumed run gets both again (C20).

### 4.7 Failure handling (F46)

`AgentFailureHandler.handle(task, error, stage)` → emits `agent.failed` (agentId, taskId, stage, error) → `RetryPolicy.decide(error, task.attempt)` (Deeraj) → `retry_pending` with `delayMs`, or `failed` / `awaiting_human_review`. Agent status goes `running → failed` only if the agent itself is broken (init probe fails again); a single task error sets the agent back to `idle`. Completed tasks are never touched.

### 4.8 Sessions, scheduling, background, monitoring, shutdown (F73–F77)

- `SessionManager.create(options)` → runId (INTEGRATION_MATRIX §6.1), acquires `.nightguard/locks/<repositoryId>.lock` (exclusive create, contains pid + runId; stale if pid dead), `StateStore.createRun`, emits `session.started`.
- `Scheduler` (F73, P1): `--start-at` only; emits `session.scheduled`; sleeps with `setTimeout` chunks ≤ 60 s; past/invalid timestamp ⇒ `CONFIG_INVALID`. `--cron` is **deferred (P2)**: CLI prints "scheduled cron execution is not implemented (P2)".
- `Detach` (F74): parent spawns `process.execPath dist/cli.js run --internal-child --run-id <id>` with `detached: true`, `stdio: ['ignore', logFd, logFd]`, `child.unref()`; waits ≤ 30 s for `session.started` in events.jsonl, then prints runId. `resume --detach` waits for a new `recovery.completed` instead (C24). On Linux/WSL run inside `tmux` or `nohup` for the six-hour run as a belt-and-braces measure.
- `Heartbeat` (F76): every 15 s writes `heartbeat.json { runId, pid, ts, activeTaskIds, counts }`.
- `ShutdownController` (F77): SIGINT/SIGTERM handlers + polling `runs/<runId>/STOP` (Windows-safe `nightguard stop`). Sequence: `session.shutdown_requested` → stop launching → `supervisor.cancel(sessionId, 'shutdown')` for active Tirion sessions, wait ≤ 30 s → transition active tasks to `interrupted` → `StateStore.flush()` (Deeraj) → checkpoint(`shutdown`) → `session.stopped` → exit 0. A second signal exits immediately with code 130 (state still loadable because every write is atomic).

### 4.9 Repair workflow sequence (full, with verification)

```mermaid
sequenceDiagram
  autonumber
  participant ENG as WorkflowEngine
  participant WS as WorkspaceManager (D)
  participant RS as RepairService (C)
  participant SUP as Omega SubagentSupervisor
  participant T as tirion
  participant VP as VerificationPipeline (D)
  participant SQ as SonarQube Cloud
  participant GH as GitHub
  ENG->>WS: create(task) → git worktree add -b nightguard/<run>/<key>
  ENG->>RS: prepare(plan, workspace) → RepairPrompt + args
  RS->>SUP: start({task: prompt, profile: repair, sandbox(root=worktree)})
  SUP->>T: tirion --prompt - --cd <wt> --mode build --format result-json --prompt-permission-mode fail-on-ask --timeout 900 --result-file …
  T-->>SUP: exit code + files modified in worktree
  SUP-->>RS: session {status, exitCode, stderr}
  RS-->>ENG: RepairExecution{changeSet}
  ENG->>VP: verify(execution)
  VP->>WS: build, tests, regression (CommandRunner)
  VP->>SQ: scanner on branch → ce/task → qualitygates/project_status
  VP-->>ENG: VerificationResult (AcceptancePolicy)
  ENG->>GH: (accepted) commit, push branch, POST /pulls (draft) — idempotent
```

---

## 5. Public interface (export from `src/orchestration/index.ts`)

`OmegaRuntimeFactory`, `OmegaRuntimeHandle`, `WorkflowEngine`, `TaskDispatcher`, `TaskAssignment`, `HandoffManager`, `HandoffRecord`, `TaskStateMachine`, `TransitionContext`, `TaskGraph`, `AgentStatusTracker`, `AgentFailureHandler`, `EventBus`, `SessionManager`, `ShutdownController`, `StageExecutor`, `StageContext`. Types from `src/contracts/orchestration.ts` and `tasks.ts`.

## 6. Dependencies on other developers

| Needed | From | Interface | Needed by |
|---|---|---|---|
| Atomic state, events, checkpoints, retry policy, task registry | Deeraj | `StateStore`, `CheckpointService`, `RetryPolicy`, `TaskRegistry`, `RecoveryService` | Phase 2 (stub on day 0) |
| Workspace, verification, PR creation | Deeraj | `WorkspaceManager`, `VerificationPipeline`, `PrService` | Phase 2 |
| Sonar retrieval, planning, Tirion args/result parsing | Chetan | `IssueService`, `RepairPlanner`, `PromptBuilder`, `TirionAdapter.buildArgs/parseResult`, `RepairService` | Phase 2 |
| Repository context, logger, CLI calls engine, reports | Agneay | `RepositoryAdapter`, `RepositoryScanner`, `BranchDetector`, `Logger`, `ReportBuilder` | Phase 1–2 |

What others need from you by **end of Phase 0**: `src/contracts/orchestration.ts`, `tasks.ts`, `events.ts` merged; `EventBus`, `TaskStateMachine` real (not stubbed) because every module emits events and Deeraj's recovery relies on legal transitions.

## 7. Tests

| Test | Type | Location | Covers |
|---|---|---|---|
| State machine transition table (every legal + every forbidden pair, 12×12) | unit | `tests/core/taskStateMachine.test.ts` | §9 of matrix, F42, F46 |
| TaskGraph chain / independent / failed predecessor / cycle | unit | `tests/core/taskGraph.test.ts` | F45 |
| Dispatcher capability routing + unavailable agent | unit (fake runtime) | `tests/orchestration/dispatcher.test.ts` | F40 |
| Handoff validation, persistence failure | unit | `tests/orchestration/handoff.test.ts` | F41, F42 |
| Engine concurrency and ordering with fake stages (timestamps) | unit | `tests/orchestration/engine.test.ts` | F43, F78 |
| Failure handling + retry + unaffected completed tasks | integration (real FileStateStore, fake stages) | `tests/orchestration/failure.int.test.ts` | F46 |
| Omega init + probe | live `NG_IT_OMEGA=1` | `tests/live/omega-init.live.test.ts` | F39 |
| Omega two-agent handoff | live | `tests/live/omega-handoff.live.test.ts` | F41, F42 |
| SubagentSupervisor runs fake-tirion script; cancel; timeout | integration | `tests/orchestration/supervisor.int.test.ts` | F46, F77, F78 |
| Session lock, unknown id | unit | `tests/runtime/session.test.ts` | F75 |
| Detach + status from new process | integration | `tests/runtime/detach.int.test.ts` | F74 |
| Shutdown via SIGTERM / STOP file during fake repair | integration | `tests/runtime/shutdown.int.test.ts` | F77 |
| `--start-at` near future and invalid | integration | `tests/runtime/scheduler.int.test.ts` | F73 |
| 30-minute unattended rehearsal | live manual | procedure §9 | F72 |

Deliverable 7 ("example real execution trace"): after IC-2, commit `docs/evidence/omega-trace/<runId>/events.jsonl` (unedited) and `docs/engineering/OMEGA_INTEGRATION_NOTES.md` describing the pinned Omega version and any differences from §4.

## 8. Function acceptance specifications

Each block below is the binding acceptance specification for one function you own (15 functions). A function moves to `verified` only after its test procedure has actually been executed and the evidence is stored under `docs/evidence/<ID>/` or linked to a CI run. Mock-only tests never verify a real external integration. Owner, priority and status are mirrored in the INTEGRATION_MATRIX §13 table.

### M6 AI Agent Orchestration

#### F39 — Agent Initialisation

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Prasannaa · planned |
| **Priority rationale** | Mandatory: agents must run on Omega. |
| **Dependencies** | F89 |
| **Expected behaviour** | `OmegaRuntimeFactory.create(config)` calls `createOmega({ providers: [createProviderFromModel(model)], agents })` from `@future-agi/omega-core` and registers the five role agents. |
| **Preconditions** | `@future-agi/omega-core` installed; Node >= 22.18; `OMEGA_MODEL` and provider key set. |
| **Input** | `OrchestrationConfig`. |
| **Expected output** | `OmegaRuntimeHandle { app, agents: AgentDescriptor[], initialisedAt }`; events `agent.initialised` per agent. |
| **Success condition** | Real init registers 5 agents; `agent.initialised` events present in `runs/<runId>/events.jsonl`. |
| **Failure condition** | Missing model/provider key throws `OMEGA_INIT_FAILED`; the run is not marked `running` (session stays `failed_to_start`). |
| **Test procedure** | Live test `tests/live/omega-init.live.test.ts` (`NG_IT_OMEGA=1`) + unit test with missing env. |
| **Evidence required to mark verified** | Test output + events file. |
| **Requires external validation** | Verify exact `createOmega`/`agent` option names against installed package typings (V-OM-01). |

#### F40 — Task Distribution

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Prasannaa · planned |
| **Priority rationale** | Core orchestration. |
| **Dependencies** | F39, F12 |
| **Expected behaviour** | `TaskDispatcher` maps `task.kind` + `stage` to the role agent via a capability table and submits it to Omega (`DurableRunController.submit` for LLM stages, `SubagentSupervisor.start` for Tirion). |
| **Preconditions** | Runtime initialised; tasks queued. |
| **Input** | `Task`. |
| **Expected output** | `TaskAssignment { taskId, agentId, role, stage, assignedAt, omegaRunId? }`; event `task.assigned`. |
| **Success condition** | Tasks of kinds `sonar_issue` stage `plan` / `repair` / `verify` go to planner / repair / verifier respectively. |
| **Failure condition** | Role not registered or unavailable gives `AGENT_UNAVAILABLE`, task stays `queued`. |
| **Test procedure** | Unit test with fake runtime; live slice check of events. |
| **Evidence required to mark verified** | Test output + events. |

#### F41 — Agent Communication

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Prasannaa · planned |
| **Priority rationale** | Structured payloads between stages. |
| **Dependencies** | F40 |
| **Expected behaviour** | Stage outputs are `AgentMessage` envelopes passed via Omega handoff/workflow context and persisted; each validated by zod. |
| **Preconditions** | Two or more agents running. |
| **Input** | `AgentMessage { messageId, runId, taskId, from, to, type, payload, correlationId, sentAt }`. |
| **Expected output** | Persisted `agent.message` events. |
| **Success condition** | A two-agent workflow persists messages with sender, recipient, taskId, type. |
| **Failure condition** | Invalid schema or unknown correlationId yields `AGENT_MESSAGE_INVALID` event and the task is not advanced. |
| **Test procedure** | Unit test (bad envelopes) + live slice inspection. |
| **Evidence required to mark verified** | Test output + events. |
| **Requires external validation** | Confirm how Omega exposes handoff context to the host (`result.metadata.handoffChain`) (V-OM-02). |

#### F42 — Task Handoffs

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Prasannaa · planned |
| **Priority rationale** | Scout -> Planning -> Repair -> Verification -> Reporting chain. |
| **Dependencies** | F41 |
| **Expected behaviour** | `HandoffManager.handoff(task, fromRole, toRole, output)` validates the transition, persists `task.handoff`, and checkpoints before dispatching the next stage. |
| **Preconditions** | Stage completed. |
| **Input** | Task, stage output. |
| **Expected output** | `HandoffRecord { taskId, from, to, outputRef, acceptedAt }`. |
| **Success condition** | Live slice shows `scout->planner->repair->verifier->reporter` handoff events with the same taskId. |
| **Failure condition** | Failed handoff (receiver rejects or persistence fails) leaves the task in prior state with `HANDOFF_FAILED`, never `accepted`. |
| **Test procedure** | Unit test incl. rejected handoff + live slice. |
| **Evidence required to mark verified** | Test output + events. |

#### F43 — Execution Coordination

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Prasannaa · planned |
| **Priority rationale** | Runs many tasks overnight under limits. |
| **Dependencies** | F45, F78 |
| **Expected behaviour** | `WorkflowEngine` runs a ready-queue: tasks whose dependencies are satisfied start, up to `limits.maxConcurrentTasks` (default 1, max 3). |
| **Preconditions** | Tasks with dependency graph. |
| **Input** | `Task[]`, `ExecutionLimits`. |
| **Expected output** | Ordered `task.started` / `task.finished` events. |
| **Success condition** | Dependent task starts after predecessor finishes; with limit 2, at most 2 concurrent (asserted from timestamps). |
| **Failure condition** | Starting a task with unmet dependencies throws in a guarded assertion (test). |
| **Test procedure** | Unit test with fake stage executors and timestamps. |
| **Evidence required to mark verified** | Test output. |

#### F44 — Agent Status Tracking

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Prasannaa · planned |
| **Priority rationale** | Needed by status command and reports. |
| **Dependencies** | F39 |
| **Expected behaviour** | `AgentStatusTracker` keeps `AgentStatus` per agent, persisted via StateStore with `updatedAt`; status older than `heartbeatStaleMs` reported `stale`. |
| **Preconditions** | Runtime initialised. |
| **Input** | Agent lifecycle events. |
| **Expected output** | `AgentStatusRecord { agentId, status: AgentState, currentTaskId?, lastError?, updatedAt }`; the role is in `AgentDescriptor`. |
| **Success condition** | Success and failure runs show `initialising->idle->running->idle` and `running->failed` transitions. |
| **Failure condition** | Stale record shown `stale` in `nightguard status`. |
| **Test procedure** | Unit test + CLI status inspection. |
| **Evidence required to mark verified** | Test output. |

#### F45 — Task Dependency Management

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Prasannaa · planned |
| **Priority rationale** | Prevents conflicting repairs on same file. |
| **Dependencies** | F12 |
| **Expected behaviour** | `TaskGraph` holds `dependsOn` edges (added automatically between tasks touching the same file); detects cycles (DFS); blocks dependents on failed predecessors. |
| **Preconditions** | Tasks planned. |
| **Input** | `Task[]`. |
| **Expected output** | `TaskGraph` with `ready()`, `blockedBy(taskId)`. |
| **Success condition** | Chain, independent, failed-predecessor and cycle fixtures behave as specified. |
| **Failure condition** | Cycle gives `TASK_DEPENDENCY_CYCLE`; failed predecessor marks dependents `skipped` with reason `DEPENDENCY_FAILED`. |
| **Test procedure** | Unit test. |
| **Evidence required to mark verified** | Test output. |

#### F46 — Agent Failure Handling

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Prasannaa · planned |
| **Priority rationale** | Overnight robustness. |
| **Dependencies** | F69, F44 |
| **Expected behaviour** | Catches stage errors (Omega run `failed`, supervisor `failed\|timed_out`), records `agent.failed`, consults `RetryPolicy` (F69), retries or marks task `failed`. |
| **Preconditions** | Running workflow. |
| **Input** | Errors from stages. |
| **Expected output** | `agent.failed` event, task transition. |
| **Success condition** | Forced failure in one task: that task retried up to limit then `failed`; other completed tasks untouched (their attempt counters unchanged). |
| **Failure condition** | Unrecoverable failure missing from report fails test. |
| **Test procedure** | Integration test with a stage that throws; live: kill Tirion mid-run. |
| **Evidence required to mark verified** | Test output + report. |

### M10 Overnight Execution and Scheduling

#### F72 — Autonomous Execution

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Prasannaa · planned |
| **Priority rationale** | Six-hour unattended run requirement. |
| **Dependencies** | F43, F46, F69 |
| **Expected behaviour** | `nightguard run --unattended` loops: discover → plan → execute queue → rediscover every `schedule.rediscoverEveryMinutes` until `maxDurationMinutes` or queue empty and `stopWhenIdle`. |
| **Preconditions** | Doctor passes. |
| **Input** | `RunOptions`. |
| **Expected output** | Run reaching `completed` / `stopped` with progress events. |
| **Success condition** | Real run processes tasks for configured duration with no stdin interaction (stdin = /dev/null) and Tirion in `fail-on-ask`. |
| **Failure condition** | Any interactive prompt causes failure (enforced by `fail-on-ask`), recorded not hung. |
| **Test procedure** | Live 30-minute rehearsal, then the 6-hour run. |
| **Evidence required to mark verified** | `runs/<runId>/night-shift.log`, events.jsonl, report. |

#### F73 — Scheduled Execution

| Field | Specification |
|---|---|
| **Priority / owner / status** | P1 · Prasannaa · planned |
| **Priority rationale** | Basic delayed start only; advanced scheduling P2. |
| **Dependencies** | F72 |
| **Expected behaviour** | `nightguard run --start-at <ISO8601>` waits then starts; invalid/past times rejected. Cron scheduling is deferred (P2) and reported as unavailable. |
| **Preconditions** | — |
| **Input** | ISO timestamp. |
| **Expected output** | `session.scheduled` then `session.started` events. |
| **Success condition** | Run scheduled 2 minutes ahead starts within ±5s. |
| **Failure condition** | Invalid time `CONFIG_INVALID`; `--cron` prints 'not implemented (P2)' exit 2. |
| **Test procedure** | Integration test with near-future time. |
| **Evidence required to mark verified** | Test output. |

#### F74 — Background Processing

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Prasannaa · planned |
| **Priority rationale** | Run outlives the terminal. |
| **Dependencies** | F75 |
| **Expected behaviour** | `nightguard run --detach` spawns a detached child (`child_process.spawn` with `detached:true, stdio` to log file), which writes `runs/<runId>/pid.json` once it holds the lock; parent prints runId and exits 0. |
| **Preconditions** | — |
| **Input** | `RunOptions`. |
| **Expected output** | runId; `pid.json`. |
| **Success condition** | After closing terminal, `nightguard status --run-id` from a new shell shows progress. |
| **Failure condition** | Child failing to start reported by parent (waits for `session.started` event up to 30s). |
| **Test procedure** | Manual procedure + integration test spawning and polling. |
| **Evidence required to mark verified** | Test output. |

#### F75 — Session Management

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Prasannaa · planned |
| **Priority rationale** | Run identity. |
| **Dependencies** | F63 |
| **Expected behaviour** | `SessionManager` creates `runId` = `ng-<UTC yyyyMMdd-HHmmss>-<6 hex>`; one active run per repository enforced by lock file `.nightguard/locks/<repositoryId>.lock`. |
| **Preconditions** | — |
| **Input** | Start request. |
| **Expected output** | `MaintenanceSession`. |
| **Success condition** | Multiple sessions listed and inspectable by id. |
| **Failure condition** | Unknown id `RUN_NOT_FOUND`; second concurrent run `RUN_LOCKED`. |
| **Test procedure** | Unit + integration tests. |
| **Evidence required to mark verified** | Test output. |

#### F76 — Execution Monitoring

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Prasannaa · planned |
| **Priority rationale** | Status command input. |
| **Dependencies** | F44, F63 |
| **Expected behaviour** | Writes `runs/<runId>/heartbeat.json` every 15s with active task and counters; `StatusProvider` reads state + heartbeat. |
| **Preconditions** | Run active. |
| **Input** | runId. |
| **Expected output** | `RunProgress { runId, state, activeTaskIds[], counts, agents[], heartbeatAt, stale }`. |
| **Success condition** | Displayed counts equal counts in state.json. |
| **Failure condition** | Heartbeat older than 60s shows `stale: true`. |
| **Test procedure** | Integration test comparing provider output with files. |
| **Evidence required to mark verified** | Test output. |

#### F77 — Graceful Shutdown

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Prasannaa · planned |
| **Priority rationale** | SIGINT/SIGTERM safety. Deeraj implements the persistence flush (`StateStore.flush`) and recovery-side reconciliation. |
| **Dependencies** | F64, F51 |
| **Expected behaviour** | On SIGINT/SIGTERM or `nightguard stop`: stop dispatching, cancel Tirion via `SubagentSupervisor.cancel` (grace 30s), mark running tasks `interrupted`, write final checkpoint, exit 0. |
| **Preconditions** | Run active. |
| **Input** | Signal. |
| **Expected output** | `session.shutdown_requested`, `session.stopped` events; checkpoint. |
| **Success condition** | Shutdown during a repair leaves state with that task `interrupted`; `resume` continues it. |
| **Failure condition** | Second signal forces exit; state still loadable. |
| **Test procedure** | Integration test sending SIGTERM (on Windows, `nightguard stop` writes a stop-file the engine polls). |
| **Evidence required to mark verified** | Test output. |

#### F78 — Resource and Timeout Management

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Prasannaa · planned |
| **Priority rationale** | Bounded autonomy. |
| **Dependencies** | F69 |
| **Expected behaviour** | Enforces `limits.tirionTimeoutSec` (default 900), `commandTimeoutSec` (600), `maxConcurrentTasks`, `maxTasksPerRun` (default 20), `maxDurationMinutes`, `omega.maxRunDurationMs`, `tirion --max-model-requests`. |
| **Preconditions** | Config. |
| **Input** | Limits. |
| **Expected output** | `limit.exceeded` events; timed-out tasks `retry_pending` or `failed`. |
| **Success condition** | Operations exceeding limits stopped and logged. |
| **Failure condition** | Unbounded loop impossible: counters asserted. |
| **Test procedure** | Unit tests with tiny limits; live timeout test. |
| **Evidence required to mark verified** | Test output. |


## 9. Integration procedure

1. Day 0: merge contracts; implement `EventBus`, `TaskStateMachine`, `TaskGraph` with tests (no Omega needed).
2. Spikes V-OM-01…04; pin version; record evidence.
3. Implement `buildOmega` + `OmegaRuntimeFactory` + live init test.
4. Wire scout tools to Agneay's real `RepositoryScanner`/`BranchDetector`; planner tools to Chetan's services (stubs until ready).
5. Implement `WorkflowEngine` with fake stages; then swap in `RepairService` (Chetan) and `VerificationPipeline` (Deeraj) for IC-2 on `fixtures/demo-target`.
6. Add shutdown, detach, heartbeat; run X-10 with Deeraj.
7. Rehearsal: `nightguard run --unattended --detach --max-duration 30` on WSL2/Linux; inspect `night-shift.log`, `status`, report.
8. Six-hour run (start ≤ Dec 23 08:00 IST): `nightguard doctor` all pass → `nightguard run --unattended --detach --max-duration 420`; do not touch the machine; collect `runs/<runId>/` unedited.
