# NightGuard AI — Integration Matrix and Shared Contract

> **NightGuard AI** — Autonomous Overnight Software Maintenance Platform
> *Your repository sleeps. NightGuard works.*
> Problem statement: **Tech Debt Night Crew** · Format: open-source, locally executed CLI (no hosted service).

| Field | Value |
|---|---|
| Document | `docs/engineering/INTEGRATION_MATRIX.md` — **authoritative**. If any developer document disagrees with this file, this file wins and the developer document must be corrected. |
| Status | v1.1, 2026-12-22: §6–§11 updated with the contract changes C1–C28 ([list and sign-offs](proposals/PR2_CONTRACT_CHANGES.md), issue #6). The `planned` marks in §13 are from v1.0; the current state of each function is in `docs/evidence/`. |
| Companion documents | [01 Prasannaa — Omega Orchestration](01_PRASANNAA_OMEGA_ORCHESTRATION.md) · [02 Chetan — Tirion + SonarQube](02_CHETAN_TIRION_SONARQUBE.md) · [03 Deeraj — Verification + Recovery](03_DEERAJ_VERIFICATION_RECOVERY.md) · [04 Agneay — GitHub, CLI, Reporting](04_AGNEAY_GITHUB_CLI_REPORTING.md) |

---

## 1. Repository baseline (inspected 2026-12-21)

| Item | Finding |
|---|---|
| Remote | `https://github.com/GuruPrasannaaManikandan/Night-Guard-AI.git` |
| Branches | `main` only (default, also `origin/HEAD`). |
| Commits | One: `71b7890 Initial commit`. |
| Files | `LICENSE` (MIT, "Copyright (c) 2026 Prasannaa V"), `README.md` (one line: `# Night-Guard-AI`). |
| Package manifest, `tsconfig`, source, tests | **None.** |
| GitHub Actions | **None** (`.github/` absent). |
| SonarQube config | **None** (`sonar-project.properties` absent; SonarQube Cloud project not yet linked from the repository). |
| Omega / Tirion work | **None.** |
| Code to preserve | `LICENSE` (keep MIT), `README.md` (to be expanded, not replaced wholesale). |
| Developer machine observed | Windows 11, Node **v22.14.0**, Git 2.55, Python 3.13. **Node 22.14 is below Omega's documented minimum (>= 22.18.0)** — upgrade required (see R-01). |

**Everything in this document set is to be built.** Nothing is implemented.

---

## 2. Verified technology facts and open verification tasks

Facts below were read from official sources on 2026-12-21. Anything marked **V-xx** is unverified and has an owner who must confirm it before relying on it.

### 2.1 Future AGI Omega (`future-agi/omega`, Apache-2.0)

| Fact | Source |
|---|---|
| TypeScript packages: `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`; CLI `@future-agi/omega`. The README warns **not** to install `@omega/*` (unrelated third party) even though some docs pages import from `@omega/core`. NightGuard imports **only** `@future-agi/omega-core`. | README |
| Node.js >= 22.18.0. Runs on macOS and Linux; **Windows support is partial** (CI runs only subagent tests there). | README |
| `createOmega({ providers: [createProviderFromModel(model)], agents: [agent({ id, name, instructions, model, tools, handoffs })] })`; `app.run(agentId, input, { maxHandoffs, onAgentStart, onAgentEnd, onHandoff })`; result has `content`, `handoff`, `metadata.handoffChain`. | `docs/public-docs/orchestration/handoffs-and-teams.md` |
| `defineTeam({ name, agents, handoff: 'input-and-previous'|'previous'|'transcript' })` + `app.runWorkflow(team, input)` → `run.status`, `run.steps[]`, `run.output`. Teams are **strictly sequential**; a failing team agent sets `run.status = "failed"`. | same |
| `runAgent({ name, instructions, model, tools }, input)`; `tool({ name, description, inputSchema, execute })`. | README, `docs/public-docs/index.md` |
| Durable runs: `DurableRunController({ runtime: app.runtime, store, trace?, leaseStore?, maxRunDurationMs?, retry? })` with `submit/claim/dispatch/complete/fail/pause/resume/cancel`; `DurableRunWorker({ controller, workerId, recoverStaleAfterMs })`; stores `InMemoryDurableRunStore` (default, lost on restart), `FileDurableRunStore(path)` (single host, AES-256-GCM via `OMEGA_STORE_KEY`), `SqliteDurableRunStore.open(path)`. Statuses: `queued, paused, waiting_for_input, running, succeeded, failed, cancelled`. | `docs/public-docs/orchestration/durable-runs.md` |
| Documented durable-run limits: delivery is **at least once**; "Recovery resends the in-flight model turn, so its remote effects can repeat"; a runtime that ignores its abort signal may still produce external side effects. | same |
| Supervising a CLI coding agent: `createShellSubagentProfile({ id, name, command, args, env, timeoutMs })`, `new LocalSandbox({ mode: 'local', root, inheritEnv: false, secretEnv })`, `new SubagentSupervisor({ store: new FileSubagentSessionStore(path) })`, `supervisor.start({ ...task, profile, sandbox })`, `supervisor.wait(id)` → status `succeeded|failed|timed_out|cancelled`, `supervisor.cancel(id, reason)`; diagnostics `result.exitCode`, `result.stderr`. The task text is sent on the command's **stdin**. | `docs/public-docs/how-to/multi-agent/supervise-cli-coding-agents.md` |
| Tracing: trace events `run.queued`, `run.dispatching`, `run.finished`, `run.failed`; `OMEGA_TRACE_FILE` or OTLP export. | durable-runs.md |

**Open:** V-OM-01 exact option names/typings in the installed version (docs show 1.5.0–1.8.2 drift) · V-OM-02 how handoff context/metadata surfaces to the host in the installed version · V-OM-03 behaviour of `SubagentSupervisor` + `LocalSandbox` on Windows (partial support) — **decision: the six-hour run executes on Linux or WSL2 Ubuntu** · V-OM-04 whether `DurableRunWorker` is needed for NightGuard's own stages or only `DurableRunController.dispatch` (see doc 01 §4).

### 2.2 Tirion CLI (`tirioncode/tirion`, by Sonar)

| Fact | Source |
|---|---|
| Install: `curl -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh \| sh` (macOS/Linux); PowerShell installer for Windows; `tirion update install`. | README |
| Headless: `tirion --prompt "<text>"` (repeatable), `--prompt-json <parts>`, `--prompt @file`, `--prompt -` (stdin), `--cd DIR`/`-C DIR`, `--mode ask|plan|build|orchestrate|freehand`, `--timeout SECONDS` (unset ⇒ up to one hour), `--prompt-permission-mode allow-and-record|fail-on-ask|auto-approve-ask`, `--format jsonl|result-json`, `--result-file FILE`, `-o FILE`, `--allow-network=hosts`, `--allow-tool/--deny-tool`, `--no-subagents`, `--max-model-requests N`, `--shell-sandbox best-effort|required|off|external`, `--output-schema`, `--ephemeral`, `--resume <session>`. | tirioncode.com/reference/automate/headless, /docs/automation |
| Exit codes: `0` completed · `1` stopped short/failed · `2` malformed command · `3` unknown session/slash command · `75` provider connection lost after retries (safe to rerun) · `130` SIGINT · `143` SIGTERM or `--timeout` expiry. `exit_classification`: `success, incomplete, failure, permission_fail, structured_output_invalid, budget_cap, connection_lost, cancelled`. | same |
| `result-json` fields: `final_text`, `outcome.status` (`completed|incomplete|failed|cancelled`), `session_id`, `usage`, `structured_output`, `incomplete.had_tool_successes`. Stdout carries only the final answer; tool calls/warnings go to stderr. | same |
| Auth: `tirion auth login`, `tirion auth set <PROVIDER>`, `tirion auth status`; provider profiles in TOML with `source = "environment"`; CI uses `TIRION_CREDENTIALS_JSON`; without a provider the run ends `error: no provider is configured`. | tirioncode.com/reference/models/credentials |

**Checked on Tirion 0.6.0.998** ([transcript](../evidence/spikes/tirion-cli.md)): V-TI-01 `--mode build` with the default access edits files under `--cd` without asking, and a write outside it is a `permission_fail` · V-TI-02 `--format result-json` and `--result-file` work together; the path must be absolute · V-TI-03 a run that edits a file makes no commit and switches no branch by itself; NightGuard still treats any branch change or commit as `CHANGE_OUT_OF_SCOPE`. These runs used the real CLI with a scripted model, so they do not show the quality of a repair.

### 2.3 SonarQube Cloud

| Fact | Source |
|---|---|
| Web API v1 documented at `https://sonarcloud.io/web_api`; v2 at `https://api-docs.sonarsource.com`; v2 gradually replaces v1. Bearer-token auth with a user token. HTTP 429 on rate limit. | docs.sonarsource.com/sonarqube-cloud/appendices/web-api |
| Free for public projects. | Night Shift resources page |

NightGuard uses (to be confirmed under V-SQ-01): `GET /api/authentication/validate`, `GET /api/components/show`, `GET /api/issues/search` (`organization`, `componentKeys`, `branch`, `pullRequest`, `resolved`, `p`, `ps`), `GET /api/rules/show`, `GET /api/ce/task?id=`, `GET /api/qualitygates/project_status` (`analysisId` or `projectKey` + `branch`/`pullRequest`).

**Open:** V-SQ-01 endpoint parameters and v1 deprecation (a community thread reports `qualitygates/project_status` has no v2 equivalent) · V-SQ-02 whether branch analysis of `nightguard/*` branches is available on the team's plan; **fallback**: push branch, open draft PR, let the GitHub Actions `SonarSource/sonarqube-scan-action` run PR analysis, then read the gate by `pullRequest` · V-SQ-03 MQR mode (`impacts`, `cleanCodeAttribute`) vs standard mode (`type`, `severity`) fields · V-SQ-04 scanner package (`@sonar/scan` npm) and `.scannerwork/report-task.txt` `ceTaskId` behaviour.

### 2.4 GitHub REST API

Fine-grained personal access token scoped to the single target repository. Required permissions: **Metadata: read**, **Contents: read & write** (push repair branches), **Pull requests: read & write**, **Checks: read**, **Actions: read** (P1 logs). Endpoints: `GET /repos/{o}/{r}`, `GET/POST /repos/{o}/{r}/pulls`, `GET /repos/{o}/{r}/commits/{ref}/check-runs`, `GET /repos/{o}/{r}/actions/jobs/{job_id}/logs`. Client: `@octokit/rest` with `@octokit/plugin-throttling` and `@octokit/plugin-retry`. Authenticated REST limit is 5,000 requests/hour for a PAT; read `x-ratelimit-remaining`. Branch protection on `main` (require PR + status checks) is configured **by a human** in the repository settings; NightGuard never changes it.

### 2.5 Hackathon rules relevant to design (wemakedevs.org/hackathons/nightshift/rules)

Built with Tirion; agents run on Omega; public repo + open-source licence + README + no secrets; main passes the event's SonarQube quality gate (cannot be weakened); agents run unattended **≥ 6 hours** with a log to prove it; demo video ≤ 3 minutes showing Tirion, agents, and the pull-the-plug test; feedback form at submission; faked logs/staged demos disqualify. Hacking window Dec 17–23 2026, deadline Wed **Dec 23, 11:59 PM IST**.

---

## 3. Architecture

### 3.1 Style

Single Node.js/TypeScript **modular monolith** CLI (`nightguard`), ESM, Node >= 22.18, `pnpm`. No server, no database server, no web UI. External systems are reached through one adapter per system, each owned by one developer.

### 3.2 Layers and power source

| # | Layer | Directory | Powered by | Owner |
|---|---|---|---|---|
| 1 | CLI and developer interface | `src/cli/`, `src/config/` | NightGuard (commander, zod) | Agneay |
| 2 | Repository and GitHub integration | `src/repository/`, `src/integrations/github/` | Git CLI, GitHub REST (external) | Agneay |
| 3 | Maintenance discovery | `src/maintenance/` | NightGuard | Chetan |
| 4 | SonarQube intelligence | `src/integrations/sonarqube/` | SonarQube Cloud (external) | Chetan |
| 5 | Classification and risk | `src/maintenance/classify/`, `src/maintenance/risk/` | NightGuard rules (+ optional Omega planner note) | Chetan |
| 6 | Omega orchestration | `src/orchestration/`, `src/agents/`, `src/core/tasks/`, `src/core/workflows/`, `src/runtime/` | **Omega** | Prasannaa |
| 7 | Tirion repair execution | `src/integrations/tirion/`, `src/repair/` | **Tirion** (supervised by Omega `SubagentSupervisor`) | Chetan |
| 8 | Verification and quality control | `src/verification/`, `src/workspace/` | NightGuard + SonarQube scanner/API | Deeraj |
| 9 | Persistent state and recovery | `src/persistence/`, `src/recovery/`, `src/core/checkpoints/` | NightGuard (files) + Omega durable stores for Omega's own runs | Deeraj |
| 10 | Logging and reporting | `src/logging/`, `src/reporting/` | NightGuard (pino) | Agneay |
| — | Shared contracts | `src/contracts/` | NightGuard | **jointly reviewed; Prasannaa merges** |

### 3.3 High-level architecture

```mermaid
flowchart TB
  subgraph CLI["Layer 1 · CLI (Agneay)"]
    cmd["nightguard init/doctor/run/status/logs/resume/report/stop"]
  end
  subgraph ORCH["Layer 6 · Omega orchestration (Prasannaa)"]
    eng["WorkflowEngine"] --> disp["TaskDispatcher"]
    disp --> omega[("Omega runtime<br/>createOmega · DurableRunController · SubagentSupervisor")]
  end
  subgraph AG["Logical agents on Omega"]
    scout["Repository Scout"] --> plan["Intelligence & Planning"] --> rep["Repair"] --> ver["Verification"] --> rpt["Reporting"]
    ver -- rejected/retry --> rep
  end
  subgraph CAP["Capability modules"]
    repo["Repository + GitHub adapters<br/>(Agneay)"]
    sonar["SonarQube client + maintenance<br/>(Chetan)"]
    tir["Tirion adapter + RepairService<br/>(Chetan)"]
    verif["Verification pipeline + WorkspaceManager<br/>(Deeraj)"]
  end
  subgraph STATE["Layer 9 · State (Deeraj)"]
    store[("runs/&lt;runId&gt;/state.json<br/>events.jsonl · checkpoints/ · history.jsonl")]
  end
  subgraph LOG["Layer 10 · Logging & reports (Agneay)"]
    log["Logger + EventBus sink"] --> rptgen["ReportBuilder → md/json/html"]
  end
  cmd --> eng
  omega --> AG
  scout --> repo
  plan --> sonar
  rep --> tir
  ver --> verif
  rpt --> rptgen
  eng <--> store
  eng --> log
  repo -.-> GH[(GitHub)]
  sonar -.-> SQ[(SonarQube Cloud)]
  verif -.-> SQ
  tir -.-> TI[["tirion CLI process"]]
```

### 3.4 Module dependency rule

```mermaid
flowchart LR
  contracts["src/contracts"] 
  cli --> config & orchestration & reporting & recovery & logging
  orchestration --> contracts & persistence & logging
  agents --> contracts & repository & maintenance & repair & verification
  maintenance --> integrations_sonarqube & contracts
  repair --> integrations_tirion & workspace & contracts
  verification --> workspace & integrations_sonarqube & integrations_github & contracts
  recovery --> persistence & workspace & integrations_github & contracts
  reporting --> persistence & contracts
  repository --> contracts
  integrations_github --> contracts
  persistence --> contracts
  logging --> contracts
```

Rules: (1) `src/contracts` imports nothing from NightGuard. (2) Adapters (`src/integrations/*`) never import orchestration. (3) Only `src/agents/*` wires capability modules into Omega tools. (4) Only `src/orchestration` changes `Task.state`, always via `TaskStateMachine.transition()` (doc 01). (5) Cycles fail CI (`madge --circular src`).

### 3.5 Data flow

```mermaid
flowchart LR
  A["Repo path + config"] --> B["RepositoryContext + ScanResult"]
  B --> C["SonarIssue list from api/issues/search"]
  C --> D["MaintenanceIssue list + RiskAssessment"]
  D --> E["PrioritisedIssue list"]
  E --> F["RepairPlan + Task"]
  F --> G["Workspace (git worktree)"]
  G --> H["RepairPrompt + RepairContext"]
  H --> I["Tirion → ChangeSet"]
  I --> J["Build/Test/Regression/Analysis/QualityGate"]
  J --> K{"AcceptancePolicy"}
  K -- accepted --> L["Commit + push + draft PR"]
  K -- rejected --> M["History + report"]
  L --> N["Checkpoint"]
  M --> N
  N --> O["MorningReport md/json/html"]
```

---

## 4. Logical agents (summary; full spec in doc 01 §5)

| Role | Omega construct | Agent id | Tools (owned by) | May NOT |
|---|---|---|---|---|
| Repository Scout | `agent()` + tools, run via `DurableRunController` | `scout` | `scan_repository`, `detect_branches`, `get_github_repo` (Agneay) | modify files, call Tirion |
| Intelligence & Planning | `agent()` + tools, structured output | `planner` | `fetch_sonar_issues`, `classify_issues`, `assess_risk`, `prioritise`, `build_repair_plan` (Chetan) | lower a rule-based `high` risk, call Tirion |
| Repair | `SubagentSupervisor` with `createShellSubagentProfile` running `tirion` | `repair` | Tirion only, inside worktree (Chetan) | commit, push, switch branch, approve itself |
| Verification | `agent()` with deterministic tools; decision is `AcceptancePolicy.decide` (pure code) | `verifier` | `run_build`, `run_tests`, `run_regression`, `run_sonar_analysis`, `get_quality_gate`, `check_issue_resolved` (Deeraj, Chetan) | change code, override the policy result |
| Reporting | `agent()` summariser over persisted data | `reporter` | `get_run_summary`, `render_report` (Agneay) | invent counts (numbers come from `ReportBuilder`, the LLM writes only the narrative paragraph) |

Pipeline: `scout → planner → (per task) repair → verifier → [accepted → PR] | [rejected → retry_pending → repair (attempt ≤ maxAttempts)] → reporter`.

---

## 5. Four-person responsibility matrix

| Owner | Functional IDs (primary) | Source directories | Public interfaces (exported from `index.ts`) | Depends on | Deliverables | Tests |
|---|---|---|---|---|---|---|
| **Prasannaa** | F39–F46, F72–F78 (15) | `src/orchestration/`, `src/agents/`, `src/core/tasks/`, `src/core/workflows/`, `src/runtime/` | `OmegaRuntimeFactory`, `WorkflowEngine`, `TaskDispatcher`, `HandoffManager`, `TaskStateMachine`, `TaskGraph`, `AgentStatusTracker`, `SessionManager`, `ShutdownController`, `EventBus` | `StateStore` (Deeraj), stage services (Chetan, Deeraj, Agneay), `Logger` (Agneay) | Working Omega orchestration, 5 agents, state machine, engine, unattended loop, shutdown, execution trace | unit (state machine, graph, dispatcher), Omega live tests, workflow tests with fakes, unattended rehearsal |
| **Chetan Kumar G** | F07–F15, F31–F38, F47–F53 (24) | `src/integrations/sonarqube/`, `src/integrations/tirion/`, `src/maintenance/`, `src/repair/`, `src/dependencies/`, `prompts/` | `SonarClient`, `IssueService`, `RiskAssessor`, `Prioritiser`, `RepairPlanner`, `PromptBuilder`, `ContextProvider`, `TirionAdapter`, `RepairService`, `DependencyScanner` | `WorkspaceManager` (Deeraj), `ScanResult` (Agneay), Omega supervisor wiring (Prasannaa) | Real Sonar retrieval, issue→task conversion, Tirion adapter producing real diffs | unit with fixtures, Sonar live test, Tirion live test with fake binary + real binary |
| **C S Deeraj** | F24–F30, F54–F71 (25) | `src/verification/`, `src/workspace/`, `src/persistence/`, `src/recovery/`, `src/core/checkpoints/`, `src/testing-analysis/` | `CommandRunner`, `VerificationPipeline`, `AcceptancePolicy`, `WorkspaceManager`, `PrService`, `StateStore`, `CheckpointService`, `RecoveryService`, `TaskRegistry`, `RetryPolicy`, `IdempotencyLedger`, `FlakyTestAnalyzer` | `SonarClient` (Chetan), `GitHubAdapter` (Agneay), `TaskStateMachine` (Prasannaa) | Verification pipeline, acceptance policy, state store, checkpoint/recovery, pull-the-plug procedure | unit, crash-kill integration tests, recovery tests, live Sonar analysis test |
| **Agneay B Nair** | F01–F06, F16–F23, F79–F95 (31) | `src/repository/`, `src/integrations/github/`, `src/cli/`, `src/config/`, `src/reporting/`, `src/logging/`, `src/pr-monitoring/` | `RepositoryAdapter`, `RepositoryScanner`, `BranchDetector`, `GitHubAdapter`, `PrMonitor`, `ConfigLoader`, `Logger`, `Redactor`, `ReportBuilder`, `ReportRenderer`, CLI commands | everything above for CLI wiring | Repo + GitHub adapters, CLI, config, logging, reports | unit, CLI tests (execa), GitHub live tests, report schema tests |

**Ownership rules.** One primary owner per function (§9 is the source). A module's owner writes its implementation and tests; others call it only through its exported interface. Shared types live only in `src/contracts/` and change only by PR reviewed by **all four** developers. No developer writes a second adapter for an external system (one Sonar client, one GitHub client, one Tirion adapter, one Git command wrapper — `src/repository/git.ts`, owned by Agneay, used by Deeraj's `WorkspaceManager`).

**Cross-owner seams (explicit):** F77 primary Prasannaa, Deeraj implements `StateStore.flush()` and the recovery-side reconciliation. F14 primary Chetan, consumes Deeraj's `AnalysisResult`. F57/F58 primary Deeraj, uses Chetan's `SonarClient`. F62 primary Deeraj, uses Agneay's `GitHubAdapter.createPullRequest`. F19/F27 use Prasannaa's `planner` agent runner.

---

## 6. Shared conventions

### 6.1 Identifiers

| Id | Format | Stable across restarts |
|---|---|---|
| `runId` | `ng-<yyyyMMdd>-<HHmmss>-<6 lowercase hex>` (UTC), e.g. `ng-20261222-013005-a1b2c3` | yes |
| `repositoryId` | `sha256(<normalised origin URL or absolute root path>)` first 12 hex | yes |
| `issueId` | `sonar:<sonarIssueKey>` / `pr:<n>:<checkRunId>` / `flaky:<suite>::<test>` / `dep:<name>@<from>-><to>` | yes |
| `taskId` | `t-` + first 16 hex of `sha256(repositoryId + kind + issueId + baseSha)` | yes (deterministic ⇒ dedup) |
| `discoveryTaskId` | `dt-<runId>-<cycle, 3 digits>`: one scout + planner cycle, never a `Task`. Readers of `taskId` in events and messages must accept it (C1) | yes |
| `taskKey` (branch-safe) | `<kind>-<first 8 of taskId>`, e.g. `sonar-3f9a01bc` | yes |
| `executionId` | `x-<taskId>-<attempt>-<stage>`. A verification has its own, `…-verify`: its result is stored and read under it, never under the id of the repair (C21) | yes |
| `checkpointId` | `<runId>#<seq>` (seq monotonic integer) | yes |
| `eventId` | ULID | n/a |

### 6.2 Files and directories

```
<nightguard checkout or install>/
  nightguard.config.json            # user config (no secrets)
  .env                               # secrets (gitignored); .env.example committed
  runs/                              # hackathon log evidence; committed selectively after the run
    index.json
    <runId>/
      state.json                     # RunState (atomic writes)
      events.jsonl                   # ExecutionEvent stream (append-only)
      night-shift.log                # human-readable timestamped log
      history.jsonl                  # AttemptRecord per attempt
      checkpoints/<seq>.json
      prompts/<taskId>-<attempt>.md
      tirion/<executionId>.result.json, .stderr.log
      verification/<executionId>/build.log, test.log, sonar.json
      stage-outputs/<executionId>.json # written with StateStore.writeArtifact (C10)
      heartbeat.json, pid.json       # pid.json is written by the session itself, once it holds the lock (C16, C24)
      report.md, report.json, report.html
  .nightguard/                       # gitignored working data
    omega/runs.json                  # FileDurableRunStore
    omega/subagent-sessions.json     # FileSubagentSessionStore
    worktrees/<taskKey>/             # git worktrees of the TARGET repo
    locks/<repositoryId>.lock
    locks/<repositoryId>.lock.<pid>.<rand>.tmp   # for a moment, while a lock is created (C19)
    locks/<repositoryId>.lock.break/             # only while a stale lock is removed (C19)
```

Worktrees are created by `git -C <targetRepo> worktree add`, but stored under NightGuard's `.nightguard/worktrees` (configurable `workspace.dir`) so the target checkout is never modified.

### 6.3 Branch, commit and PR conventions

- Repair branch: `nightguard/<runId>/<taskKey>`; created from the remote default branch SHA recorded at run start (`baseSha`).
- Commits are made by NightGuard (`WorkspaceManager.commit`, Deeraj), **never by Tirion**, only after acceptance: message `fix(nightguard): <rule> in <file> [<taskId>]` with trailers `NightGuard-Run: <runId>` and `NightGuard-Task: <taskId>`.
- PR: **draft**, base = default branch, title `NightGuard: fix <rule> in <file>`, body contains verification table and the `<!-- nightguard:task=<taskId> -->` marker used for dedupe.
- NightGuard never pushes to the default branch, never force-pushes, never merges, never edits branch protection.

### 6.4 Time

All timestamps are ISO-8601 UTC strings with milliseconds and `Z` (`new Date().toISOString()`). Durations are integers in ms (`durationMs`).

---

## 7. Shared TypeScript contracts (`src/contracts/`)

All types below are the binding contract. Runtime validation uses zod schemas in `src/contracts/schemas.ts` with the same names suffixed `Schema` (e.g. `TaskSchema`). Optional fields are marked `?`.

### 7.1 Primitives and errors (`src/contracts/common.ts`)

```ts
export type ISODateTime = string;      // ISO-8601 UTC with 'Z'
export type RunId = string;            // ng-YYYYMMDD-HHMMSS-xxxxxx
export type TaskId = string;           // t-<16 hex>
export type DiscoveryTaskId = string;  // dt-<runId>-NNN (C1)
export type WorkItemId = TaskId | DiscoveryTaskId; // what a message or an event may be about (C1)
export type AgentId = 'scout' | 'planner' | 'repair' | 'verifier' | 'reporter';

export type DataStatus = 'available' | 'unavailable' | 'not_configured' | 'not_attempted';

export type ErrorCategory =
  | 'config' | 'auth' | 'permission' | 'not_found' | 'rate_limit' | 'network'
  | 'external_service' | 'invalid_input' | 'timeout' | 'interrupted'
  | 'state' | 'safety' | 'internal';

export interface NightGuardError {
  code: ErrorCode;                     // see §10
  category: ErrorCategory;
  message: string;                     // human readable, already redacted
  component: string;                   // e.g. 'integrations/sonarqube'
  operation: string;                   // e.g. 'issues.search'
  retryable: boolean;
  runId?: RunId;
  taskId?: TaskId;
  details?: Record<string, unknown>;   // redacted, JSON-serialisable
  cause?: { name: string; message: string };
  occurredAt: ISODateTime;
}

/** Result type used by every public module method that can fail expectedly. */
export type Result<T> = { ok: true; value: T } | { ok: false; error: NightGuardError };
```

### 7.2 Repository (`src/contracts/repository.ts`) — producer: Agneay

```ts
export interface RepositoryContext {
  repositoryId: string;
  rootPath: string;                    // absolute
  gitDir: string;
  remotes: { name: string; url: string }[];
  github?: GitHubRepository;
  connectedAt: ISODateTime;
}
export interface GitHubRepository {
  owner: string; name: string; fullName: string;
  defaultBranch: string; private: boolean; htmlUrl: string;
  permissions?: { admin?: boolean; maintain?: boolean; push?: boolean; triage?: boolean; pull?: boolean }; // C26
}
export interface BranchInfo {
  current: string | null;              // null when detached
  detached: boolean;
  headSha: string;
  defaultBranch: string;
  defaultBranchSha: string;
  protectedBranches: string[];         // always includes defaultBranch
  localBranches: string[];
  repairBranches: string[];            // match ^nightguard/
  source: 'github' | 'origin_head' | 'config';
}
export type ManifestKind = 'npm' | 'maven' | 'gradle' | 'python' | 'go' | 'sonar' | 'other'; // C26
export interface ScanResult {
  rootPath: string; scannedAt: ISODateTime;
  files: { path: string; sizeBytes: number; language?: string }[];
  manifests: { path: string; kind: ManifestKind }[];
  projectTypes: string[];              // e.g. ['node','typescript']
  detectedCommands: { build?: string; test?: string };
  warnings: NightGuardError[];
  truncated: boolean;
}
export interface RepositoryConfig {
  path: string;
  exclude: string[];                   // default ['.git','node_modules','dist','build','coverage','.nightguard']
  protectedPaths: string[];            // globs NightGuard must never modify, default ['.github/**','**/*.lock','**/.env*']
  defaultBranchOverride?: string;
}
// F05 (C26). A value that could not be measured is null, never 0.
export interface RepositoryHealthItem {
  metric: string; value: number | string | boolean | null;
  status: 'measured' | 'unavailable' | 'not_configured'; source: string;
}
export interface RepositoryHealth { generatedAt: ISODateTime; items: RepositoryHealthItem[]; }
```

### 7.3 Session, workflow, agents (`src/contracts/orchestration.ts`) — producer: Prasannaa

```ts
export type SessionState =
  | 'starting' | 'failed_to_start' | 'running' | 'stopping'
  | 'stopped' | 'interrupted' | 'recovering' | 'completed' | 'failed';

export interface MaintenanceSession {
  runId: RunId;
  repositoryId: string;
  state: SessionState;
  startedAt: ISODateTime;
  endedAt?: ISODateTime;
  baseSha: string;                     // default-branch SHA at start
  options: RunOptions;
  configHash: string;                  // sha256 of effective non-secret config
  host: { hostname: string; pid: number; platform: string; node: string };
  resumedFrom?: { checkpointId: string; at: ISODateTime }[];
}
export interface RunOptions {
  unattended: boolean;
  detach: boolean;
  maxDurationMinutes: number;          // default 480, max 720
  maxTasks: number;                    // default 20
  dryRun: boolean;                     // plan only, no Tirion
  startAt?: ISODateTime;
  workflows: WorkflowKind[];
}
export type WorkflowKind = 'tech_debt' | 'pr_monitoring' | 'flaky_tests' | 'dependencies';

export interface Workflow {
  workflowId: string;                  // `${runId}:${kind}`
  runId: RunId;
  kind: WorkflowKind;
  state: 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
  taskIds: TaskId[];
  error?: NightGuardError;             // why it is `failed` (C28)
}

export type AgentState = 'initialising' | 'idle' | 'running' | 'completed' | 'failed' | 'interrupted' | 'stale';
export interface AgentDescriptor {
  agentId: AgentId;
  role: 'Repository Scout' | 'Intelligence and Planning' | 'Repair' | 'Verification' | 'Reporting';
  omegaKind: 'agent' | 'subagent_profile';
  model?: string;                      // e.g. 'openai:gpt-…' from OMEGA_MODEL
  tools: string[];
}
export interface AgentStatusRecord {
  agentId: AgentId; status: AgentState;
  currentTaskId?: WorkItemId; lastError?: NightGuardError; updatedAt: ISODateTime;
}
export interface AgentMessage<P = unknown> {
  messageId: string;                   // ULID
  runId: RunId; taskId: WorkItemId; correlationId: string; // = executionId
  from: AgentId; to: AgentId;
  type: 'stage_output' | 'stage_failed' | 'needs_human' | 'uncertain' | 'ack';
  payload: P; sentAt: ISODateTime;
}
export interface DiscoveryCycle {      // C1: one scout + planner cycle, in RunState.discoveries
  discoveryTaskId: DiscoveryTaskId; runId: RunId;
  cycle: number;                       // starts at 1
  state: 'running' | 'completed' | 'failed' | 'interrupted';
  startedAt: ISODateTime; endedAt?: ISODateTime;
  createdTaskIds: TaskId[]; linkedTaskIds: TaskId[]; error?: NightGuardError;
}
export interface ExecutionLimits {     // C7: effective limits (F43, F78)
  maxConcurrentTasks: number; maxTasksPerRun: number; maxAttempts: number; maxDurationMinutes: number;
  rediscoverEveryMinutes: number; stopWhenIdle: boolean;
  tirionTimeoutSec: number; commandTimeoutSec: number;
  verificationTimeoutSec: number;      // one whole verification, derived from the limits of its steps (C25)
  omegaMaxRunDurationMs: number; maxHandoffs: number;
}
export interface RunProgress {         // C7: `nightguard status` (F76)
  runId: RunId; state: SessionState; activeTaskIds: TaskId[]; counts: Record<TaskState, number>;
  agents: AgentStatusRecord[]; heartbeatAt?: ISODateTime; stale: boolean;
}
```

### 7.4 Tasks (`src/contracts/tasks.ts`) — producer: Prasannaa (state machine), Chetan (plans)

```ts
export type TaskKind = 'sonar_issue' | 'pr_failure' | 'flaky_test' | 'dependency_update';
export type TaskStage = 'discover' | 'plan' | 'repair' | 'verify' | 'publish' | 'report';
export type TaskPriority = 'critical' | 'high' | 'medium' | 'low';

export type TaskState =
  | 'queued' | 'assigned' | 'running' | 'verifying'
  | 'accepted' | 'rejected' | 'failed' | 'interrupted' | 'retry_pending'
  | 'awaiting_human_review' | 'skipped' | 'cancelled';

// C4: the reasons that tests assert on; any other text is allowed too.
export type StateReason =
  | 'no_change' | 'retries_exhausted' | 'DEPENDENCY_FAILED' | 'BLOCKED_PERMISSIONS' | 'INSUFFICIENT_CONTEXT'
  | 'quality_gate_failed' | 'agent_unavailable' | 'shutdown' | 'limit_exceeded' | (string & {});

export interface TaskDependency { taskId: TaskId; reason: 'same_file' | 'explicit' | 'ordering'; requiredState: 'accepted' | 'terminal'; }

export interface Task {
  taskId: TaskId;
  runId: RunId;                        // run that created it
  kind: TaskKind;
  issueId: string;
  title: string;
  priority: TaskPriority;
  score: number;
  state: TaskState;
  stage: TaskStage;
  attempt: number;                     // starts at 1
  maxAttempts: number;
  dependsOn: TaskDependency[];
  discoveryTaskId?: DiscoveryTaskId;   // the cycle that found it (C1)
  planId?: string;
  workspace?: Workspace;
  lastExecutionId?: string;
  pullRequest?: PullRequestRef;
  stateReason?: StateReason;           // required for rejected/failed/skipped/awaiting_human_review
  lastError?: NightGuardError;
  createdAt: ISODateTime; updatedAt: ISODateTime;
}
```

### 7.5 Maintenance issues and plans (`src/contracts/maintenance.ts`) — producer: Chetan

```ts
export interface SonarIssue {
  key: string; rule: string;
  type?: 'BUG' | 'VULNERABILITY' | 'CODE_SMELL' | 'SECURITY_HOTSPOT';
  severity?: 'BLOCKER' | 'CRITICAL' | 'MAJOR' | 'MINOR' | 'INFO';
  impacts?: { softwareQuality: string; severity: string }[];   // MQR mode (V-SQ-03)
  component: string; filePath?: string; line?: number;
  textRange?: { startLine: number; endLine: number; startOffset: number; endOffset: number };
  message: string; status: string; effort?: string; tags: string[];
  creationDate?: ISODateTime; updateDate?: ISODateTime;
}
export interface RetrievalMeta { total: number; fetched: number; complete: boolean; pages: number; retrievedAt: ISODateTime; }

export type IssueCategory = 'bug' | 'vulnerability' | 'code_smell' | 'security_hotspot' | 'unknown';
export interface MaintenanceIssue {
  issueId: string; source: 'sonarqube' | 'github_checks' | 'test_runs' | 'npm';
  category: IssueCategory; sourceType?: string; sourceSeverity?: string;
  classificationNote?: string;
  filePath?: string; line?: number; rule?: string; message: string;
  raw: SonarIssue | Record<string, unknown>;
}
export type RiskLevel = 'low' | 'medium' | 'high' | 'unknown';
export interface RiskAssessment {
  issueId: string; level: RiskLevel; repairable: boolean;
  factors: { name: string; value: string | number | boolean; effect: 'raises' | 'lowers' | 'blocks' }[];
  explanation: string; assessedAt: ISODateTime;
}
export interface PrioritisedIssue { issueId: string; score: number; rank: number; rationale: string; queue: 'executable' | 'review_only'; }

export interface VerificationRequirements {
  build: 'required' | 'optional' | 'skip';
  unitTests: 'required' | 'optional' | 'skip';
  regression: 'required' | 'optional' | 'skip';
  staticAnalysis: 'required';          // never optional for sonar_issue tasks
  qualityGate: 'required';
  issueResolved: 'required';
}
export interface RepairPlan {
  planId: string;                      // `p-${taskId}`
  taskId: TaskId; issueId: string; kind: TaskKind;
  objective: string;
  files: string[];                     // repo-relative files Tirion may modify
  contextSnippets: { path: string; startLine: number; endLine: number; text: string }[];
  ruleDescription?: string;
  constraints: string[];
  expectedOutcome: string;
  risk: RiskAssessment;
  verification: VerificationRequirements;
  createdAt: ISODateTime;
}
export interface PlanInput {           // C8: input of RepairPlanner.plan (doc 02 §5)
  runId: RunId; repositoryId: string; baseSha: string; discoveryTaskId: DiscoveryTaskId;
  issue: MaintenanceIssue; risk: RiskAssessment; prioritised: PrioritisedIssue; scan: ScanResult;
  maxAttempts: number;
}
```

### 7.6 Repair execution (`src/contracts/repair.ts`) — producer: Chetan

```ts
// src/contracts/workspace.ts, producer: Deeraj; repair.ts re-exports it (C9)
export interface Workspace { path: string; branch: string; baseSha: string; createdAt: ISODateTime; }
export interface ChangeSet { files: { path: string; status: 'M' | 'A' | 'D' | 'R' }[]; diffStat: string; patchPath: string; }
export interface TirionResult {
  exitCode: number | null;
  exitClassification?: 'success' | 'incomplete' | 'failure' | 'permission_fail'
    | 'structured_output_invalid' | 'budget_cap' | 'connection_lost' | 'cancelled';
  outcomeStatus?: 'completed' | 'incomplete' | 'failed' | 'cancelled';
  sessionId?: string; finalText?: string;
  usage?: Record<string, unknown>;
  outputStatus: 'available' | 'unavailable' | 'malformed';
  stderrTailPath?: string; resultFilePath?: string;
}
export type RepairExecutionStatus = 'running' | 'succeeded' | 'no_change' | 'failed' | 'timed_out' | 'cancelled' | 'interrupted';
export interface RepairExecution {
  executionId: string; taskId: TaskId; runId: RunId; attempt: number;
  omegaSessionId?: string; promptId: string;
  status: RepairExecutionStatus;
  changeSet?: ChangeSet; tirion?: TirionResult; error?: NightGuardError;
  startedAt: ISODateTime; endedAt?: ISODateTime; durationMs?: number;
}
```

### 7.7 Verification (`src/contracts/verification.ts`) — producer: Deeraj

```ts
export type CheckStatus = 'passed' | 'failed' | 'skipped' | 'unavailable' | 'timed_out' | 'pending';
export interface CommandResult { command: string; cwd: string; exitCode: number | null; signal?: string; durationMs: number; stdoutPath: string; stderrPath: string; timedOut: boolean; }
export interface BuildResult { status: CheckStatus; reason?: string; command?: CommandResult; revision: string; }
export interface TestResult { status: CheckStatus; reason?: string; command?: CommandResult; summary?: { passed: number; failed: number; skipped: number }; failingTests?: string[]; revision: string; }
export interface RegressionResult { status: CheckStatus; baselineAvailable: boolean; baselineRevision?: string; newFailures: string[]; fixed: string[]; revision: string; }
export interface AnalysisResult { status: 'success' | 'failed' | 'pending' | 'unavailable'; ceTaskId?: string; analysisId?: string; projectKey: string; branch?: string; pullRequest?: string; revision: string; dashboardUrl?: string; error?: NightGuardError; }
export interface QualityGateResult { status: 'passed' | 'failed' | 'pending' | 'unavailable'; sonarStatus?: 'OK' | 'ERROR' | 'NONE' | 'WARN'; conditions: { metric: string; status: string; actual?: string; threshold?: string }[]; analysisId?: string; retrievedAt: ISODateTime; }
export interface IssueResolutionCheck { issueId: string; taskId: TaskId; revision: string; resolved: 'yes' | 'no' | 'inconclusive'; evidence: string; }
export interface VerificationEvidence {
  taskId: TaskId; revision: string; requirements: VerificationRequirements;
  isolation: { verified: boolean; defaultBranchShaBefore: string; defaultBranchShaAfter: string; outOfScopeFiles: string[] };
  build: BuildResult; tests: TestResult; regression: RegressionResult;
  analysis: AnalysisResult; qualityGate: QualityGateResult; issueResolution: IssueResolutionCheck;
}
export interface VerificationResult {
  taskId: TaskId; executionId: string; revision: string;
  decision: 'accepted' | 'rejected';
  reasons: string[];                   // non-empty when rejected
  evidence: VerificationEvidence;
  decidedAt: ISODateTime;
}
export interface PullRequestRef { number: number; url: string; head: string; base: string; draft: boolean; createdAt: ISODateTime; reused: boolean; }
export interface PullRequestRecord { number: number; title: string; head: string; base: string; author: string; state: 'open' | 'closed' | 'merged'; draft: boolean; headSha: string; updatedAt: ISODateTime; body?: string /* C26 */; checks?: CheckResult[]; }
export interface CheckResult { name: string; checkRunId: number; status: 'success' | 'failure' | 'cancelled' | 'pending' | 'skipped' | 'unknown'; detailsUrl?: string; }
```

### 7.8 Persistence and recovery (`src/contracts/persistence.ts`) — producer: Deeraj

```ts
export const STATE_SCHEMA_VERSION = 1;
export interface RunState {
  schemaVersion: number; session: MaintenanceSession; workflows: Workflow[];
  tasks: Record<TaskId, Task>; agents: Record<AgentId, AgentStatusRecord>;
  plans: Record<string, RepairPlan>; issues: Record<string, MaintenanceIssue>;
  discoveries: Record<DiscoveryTaskId, DiscoveryCycle>;   // C1
  lastCheckpointSeq: number; updatedAt: ISODateTime;
}
export interface Checkpoint {
  checkpointId: string; runId: RunId; seq: number; schemaVersion: number;
  reason: 'run_started' | 'planning_completed' | 'task_transition' | 'shutdown' | 'recovery_completed' | 'periodic';
  createdAt: ISODateTime; completedTaskIds: TaskId[]; pendingTaskIds: TaskId[];
  stateSha256: string;                 // hash of the RunState snapshot file
  omegaRefs: { durableRunIds: string[]; subagentSessionIds: string[] };
}
export interface AttemptRecord {
  runId: RunId; taskId: TaskId; issueId: string; attempt: number; stage: TaskStage;
  executionId: string; status: string; startedAt: ISODateTime; endedAt?: ISODateTime;
  changedFiles?: string[]; verification?: Pick<VerificationResult, 'decision' | 'reasons'>; error?: NightGuardError;
}
export interface RecoveryRecord {
  runId: RunId; recoveredAt: ISODateTime; fromCheckpointSeq: number;
  completed: TaskId[]; toResume: { taskId: TaskId; action: 'restart_stage' | 'rerun_verification' | 'reconcile_pr' }[];
  needsHuman: { taskId: TaskId; reason: string }[];
  outcome: 'recovered' | 'partially_recovered' | 'failed';
}

export interface StateStore {
  createRun(session: MaintenanceSession): Promise<RunState>;
  load(runId: RunId): Promise<Result<RunState>>;
  update(runId: RunId, mutate: (s: RunState) => void): Promise<RunState>; // atomic, serialised per run
  appendEvent(e: ExecutionEvent): Promise<ExecutionEvent>; // assigns `seq` and returns the stored event (C11)
  appendHistory(r: AttemptRecord): Promise<void>;
  writeCheckpoint(runId: RunId, reason: Checkpoint['reason']): Promise<Result<Checkpoint>>;
  latestCheckpoint(runId: RunId): Promise<Checkpoint | null>;
  listRuns(): Promise<{ runId: RunId; state: SessionState; startedAt: ISODateTime }[]>;
  listHistory(q: { runId: RunId; taskId?: TaskId }): Promise<AttemptRecord[]>;
  readEvents(runId: RunId, opts?: { afterSeq?: number }): AsyncIterable<ExecutionEvent>;
  writeArtifact(runId: RunId, relPath: string, data: unknown): Promise<Result<string>>; // atomic; returns the path (C10)
  flush(): Promise<void>;
}
```

`FileStateStore` also has `readArtifact<T = unknown>(runId: RunId, relPath: string): Promise<T | undefined>` (C12, approved with this signature). It is not part of the `StateStore` interface in the code yet.

### 7.9 Events and logs (`src/contracts/events.ts`) — producer: all, sink: Agneay

```ts
export interface ExecutionEvent<T extends EventType = EventType> {
  eventId: string; seq: number;        // seq assigned by StateStore.appendEvent, monotonic per run
  ts: ISODateTime; runId: RunId; type: T;
  taskId?: WorkItemId; agentId?: AgentId; executionId?: string;
  status?: 'started' | 'succeeded' | 'failed' | 'info';
  durationMs?: number; error?: NightGuardError;
  data: Record<string, unknown>;       // redacted payload; schema per event in §8
}
export interface LogRecord {
  ts: ISODateTime; level: 'debug' | 'info' | 'warn' | 'error';
  runId?: RunId; taskId?: WorkItemId; agentId?: AgentId; component: string;
  event?: EventType; operation?: string; status?: string; durationMs?: number;
  msg: string; error?: NightGuardError;
}
export interface EventBus { emit(e: Omit<ExecutionEvent, 'eventId' | 'seq' | 'ts'>): Promise<ExecutionEvent>; subscribe(fn: (e: ExecutionEvent) => void): () => void; }
```

### 7.10 Morning report (`src/contracts/report.ts`) — producer: Agneay

```ts
export type Outcome = 'succeeded' | 'failed' | 'rejected' | 'skipped' | 'interrupted' | 'inconclusive' | 'not_attempted' | 'unavailable' | 'pending';
export interface MorningReport {
  reportVersion: 1; generatedAt: ISODateTime; runId: RunId;
  product: { name: 'NightGuard AI'; version: string };
  session: { state: SessionState; startedAt: ISODateTime; endedAt?: ISODateTime; durationMs?: number; recoveries: number };
  repository: { fullName?: string; rootPath: string; defaultBranch: string; baseSha: string };
  summary: { issuesDiscovered: number; issuesPrioritised: number; repairAttempts: number; accepted: number; rejected: number; failed: number; pending: number; interrupted: number; awaitingHuman: number; pullRequests: number };
  taskSummary: { total: number; byState: Record<TaskState, number> };
  tasks: { taskId: TaskId; issueId: string; title: string; state: TaskState; attempts: number; outcome: Outcome; reason?: string; changedFiles: string[]; verification?: { build: CheckStatus; tests: CheckStatus; regression: CheckStatus; analysis: AnalysisResult['status']; qualityGate: QualityGateResult['status']; issueResolved: IssueResolutionCheck['resolved'] }; pullRequest?: PullRequestRef }[];
  qualityGate: { mainBranch: QualityGateResult | { status: 'unavailable' } };
  agents: { agentId: AgentId; tasksHandled: number; failures: number; lastStatus: AgentState }[];
  recoveries: RecoveryRecord[];
  outcomes: { ref: string; kind: 'task' | 'operation'; outcome: Outcome; reason: string }[];
  humanActions: { taskId?: TaskId; action: string; reason: string }[];
  prSummaries?: PrSummary[];          // P1
  dependencies?: unknown;             // P1, DependencyReportSection
  flakyTests?: FlakyTestVerdict[];    // P1, F26 (C26)
  sections: Record<string, DataStatus>;
  narrative?: { text: string; generatedBy: 'reporter-agent'; model: string }; // optional LLM prose; never source of numbers
}
```

Also in `report.ts` (C26, F16–F19, F23, F26, F83):

```ts
export interface TaskSummary { total: number; byState: Record<TaskState, number>; }
export interface FlakyTestVerdict { testId: string; passes: number; failures: number; total: number; verdict: 'stable_pass' | 'stable_fail' | 'flaky' | 'insufficient_evidence'; }
export interface PrChangeEvent { type: 'opened' | 'updated' | 'closed'; prNumber: number; pr: PullRequestRecord; previous?: PullRequestRecord; detectedAt: ISODateTime; }
export interface PrSnapshot { capturedAt: ISODateTime; repository: string; pullRequests: Record<number, PullRequestRecord>; }
export interface FailureAnalysis { prNumber?: number; sha: string; check: CheckResult; failingStep?: string; logExcerpt: string; retrieval: 'complete' | 'unavailable'; reason?: string; }
export interface Diagnosis { observedError: string; evidenceRefs: string[]; hypotheses: { text: string; confidence: number; evidenceRefs: string[] }[]; confirmedCause: string | null; }
export interface PrSummary {
  pr: PullRequestRecord; failures: FailureAnalysis[]; diagnosis?: Diagnosis;
  repairs: { status: 'not_attempted' | 'succeeded' | 'failed'; reason?: string }[];
  changedFiles: string[]; verification: { name: string; status: CheckResult['status'] }[];
  unresolved: string[]; outcome: Outcome;
}
```

The JSON Schema `schemas/morning-report.schema.json` is generated from the zod schema at build time (`zod-to-json-schema`) and is the F86 validation target.

---

## 8. Event catalogue

| Event type | Emitted by (owner) | Required `data` fields |
|---|---|---|
| `session.started` / `session.failed_to_start` / `session.scheduled` | SessionManager (P) | `options`, `baseSha` / `error` / `startAt` |
| `session.shutdown_requested` / `session.stopped` / `session.completed` | ShutdownController, WorkflowEngine (P) | `signal` / `reason` / `summary` |
| `agent.initialised` / `agent.status_changed` / `agent.failed` | OmegaRuntimeFactory, AgentStatusTracker (P) | `agentId`, `from`, `to`, `error?` |
| `agent.message` | HandoffManager (P) | `messageId`, `from`, `to`, `type` |
| `task.created` / `task.deduplicated` | TaskRegistry (D) | `issueId`, `action` |
| `task.assigned` | TaskDispatcher (P) | `agentId`, `stage`, `omegaRunId?` |
| `task.state_changed` | TaskStateMachine (P) | `from`, `to`, `reason?` |
| `task.handoff` / `task.handoff_failed` | HandoffManager (P) | `from`, `to`, `outputRef` |
| `task.started` / `task.finished` | WorkflowEngine (P) (C2) | `stage`, `attempt` / `stage`, `state` |
| `agent.message_rejected` | HandoffManager (P) (C2) | `reason`, `from`, `to`, `type`, `correlationId` |
| `discovery.started` / `discovery.completed` | WorkflowEngine (P) (C2); `taskId` is a `DiscoveryTaskId` | `cycle` / `cycle`, `state`, `created`, `linked` |
| `scan.completed` | RepositoryScanner (A) | `files`, `manifests`, `warnings` |
| `sonar.issues_retrieved` | IssueService (C) | `total`, `fetched`, `complete` |
| `plan.created` | RepairPlanner (C) | `planId`, `risk.level` |
| `workspace.created` / `workspace.reset` / `workspace.removed` | WorkspaceManager (D) | `path`, `branch`, `baseSha` |
| `tirion.started` / `tirion.finished` | TirionAdapter (C) | `executionId`, `exitCode`, `classification`, `changedFiles` |
| `verify.build` / `verify.tests` / `verify.regression` / `verify.analysis` / `verify.quality_gate` / `verify.issue_resolution` | VerificationPipeline (D), C for issue_resolution | `status`, `revision`, refs |
| `verify.decision` | AcceptancePolicy (D) | `decision`, `reasons` |
| `pr.created` / `pr.reused` | PrService (D) | `number`, `url` |
| `pr.failed` | WorkflowEngine (P): one for every accepted repair that could not be published (C23) | none; the reason is in the event's `error` |
| `pr.opened` / `pr.updated` / `pr.closed` | PrMonitor (A): changes to other people's pull requests (C26) | `prNumber`, `head`, `headSha` |
| `checkpoint.written` / `checkpoint.failed` | CheckpointService (D) | `seq`, `reason` |
| `recovery.started` / `recovery.interrupted_detected` / `task.skipped_on_resume` / `recovery.completed` / `recovery.failed` | RecoveryService (D) | `fromSeq`, `taskIds` |
| `recovery.state_reconciled` | RecoveryService (D) (C2) | `fromSeq`, `reason`, or `action`, `fallback`, `why` for one task |
| `retry.scheduled` / `retry.exhausted` | RetryPolicy (D) | `attempt`, `delayMs` |
| `limit.exceeded` | WorkflowEngine (P) | `limit`, `value` |
| `report.generated` | ReportBuilder (A) | `formats`, `paths` |

---

## 9. Task state machine (authoritative)

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> assigned
  queued --> skipped: dependency failed / limit
  queued --> awaiting_human_review: insufficient context / high risk
  queued --> cancelled
  assigned --> running
  assigned --> interrupted
  assigned --> queued: agent unavailable (release)
  running --> verifying: ChangeSet non-empty
  running --> failed: non-retryable error / no_change
  running --> retry_pending: retryable error
  running --> interrupted
  running --> awaiting_human_review: permission_fail / out-of-scope
  verifying --> accepted: AcceptancePolicy = accepted
  verifying --> rejected: AcceptancePolicy = rejected
  verifying --> interrupted
  verifying --> retry_pending: verification infrastructure error (retryable)
  rejected --> retry_pending: attempt < maxAttempts and reason retryable
  rejected --> failed: retries_exhausted
  retry_pending --> queued: backoff elapsed (attempt+1)
  retry_pending --> failed: attempts exhausted
  interrupted --> retry_pending: recovery (stage restart)
  interrupted --> verifying: recovery (rerun verification only)
  interrupted --> accepted: recovery reconciliation found existing verified PR
  interrupted --> awaiting_human_review: recovery cannot reconcile
  accepted --> [*]
  failed --> [*]
  skipped --> [*]
  cancelled --> [*]
  awaiting_human_review --> [*]
```

**Terminal states:** `accepted`, `failed`, `skipped`, `cancelled`, `awaiting_human_review`. `rejected` is never terminal: with retries left it goes to `retry_pending`, otherwise to `failed` with `stateReason: 'retries_exhausted'` (C5).

**Forbidden transitions (throw `ILLEGAL_TRANSITION`, tested):** `rejected → accepted`, `failed → accepted`, `running → accepted` (skipping verification), any terminal → non-terminal except `interrupted`-originated recovery paths listed above, `awaiting_human_review → *` within a run. `interrupted → accepted` is only legal when `RecoveryService` supplies a persisted `VerificationResult` with `decision: 'accepted'` for the same `revision`.

Every transition: (1) validated by `TaskStateMachine`, (2) persisted via `StateStore.update`, (3) emitted as `task.state_changed`, (4) followed by a checkpoint if the new state is terminal, `verifying`, or `interrupted`.

**Attempts (C6):** only `TaskStateMachine` changes `attempt`, on `retry_pending → queued`; recovery never does. `keepAttempt` keeps the number for work that never started.

**Resume (C14, C15, C21, C22):** `resumeSession` calls `RecoveryService.plan`, then `WorkflowEngine.resume(session, record)`, which calls `RecoveryService.apply(record)`; `apply` never calls the engine. The engine then makes every task that is not terminal runnable again. One it cannot reconcile goes to `awaiting_human_review` (`not_reconciled_by_recovery`). It also publishes an `accepted` task that has no pull request, from the stored `VerificationResult` with the same `taskId` and `executionId`.

---

## 10. Error code catalogue

| Code | Category | Retryable | Owner |
|---|---|---|---|
| `CONFIG_INVALID`, `CONFIG_MISSING`, `CONFIG_SECRET_IN_FILE` | config | no | A |
| `REPO_NOT_FOUND`, `REPO_NOT_GIT`, `BRANCH_UNKNOWN`, `SCAN_UNREADABLE` | invalid_input / state | no | A |
| `GITHUB_AUTH_FAILED`, `GITHUB_FORBIDDEN`, `GITHUB_NOT_FOUND`, `GITHUB_NO_REMOTE` | auth / permission / not_found | no | A |
| `GITHUB_RATE_LIMITED`, `GITHUB_UNAVAILABLE` | rate_limit / external_service | yes | A |
| `SONAR_AUTH_FAILED`, `SONAR_FORBIDDEN`, `SONAR_PROJECT_NOT_FOUND` | auth / permission / not_found | no | C |
| `SONAR_RATE_LIMITED`, `SONAR_UNAVAILABLE`, `SONAR_RETRIEVAL_FAILED` | rate_limit / external_service | yes | C |
| `INSUFFICIENT_CONTEXT`, `CHANGE_OUT_OF_SCOPE` | safety | no | C |
| `TIRION_NOT_INSTALLED`, `TIRION_AUTH_MISSING`, `TIRION_BAD_INVOCATION`, `TIRION_UNKNOWN_SESSION`, `TIRION_PERMISSION_DENIED` | config / auth / invalid_input / safety | no | C |
| `TIRION_FAILED`, `TIRION_CONNECTION_LOST`, `TIRION_TIMEOUT`, `TIRION_OUTPUT_MALFORMED` | external_service / network / timeout | yes | C |
| `TIRION_INTERRUPTED` | interrupted | yes (via recovery) | C |
| `DEP_REGISTRY_UNAVAILABLE`, `DEP_AUDIT_UNAVAILABLE` (C3) | external_service | yes | C |
| `OMEGA_INIT_FAILED`, `AGENT_UNAVAILABLE` | config / state | no | P |
| `AGENT_RUN_FAILED`, `AGENT_MESSAGE_INVALID`, `HANDOFF_FAILED` | external_service / internal | yes / no / yes | P |
| `TASK_DEPENDENCY_CYCLE`, `ILLEGAL_TRANSITION`, `RUN_LOCKED`, `RUN_NOT_FOUND` | state | no | P |
| `LIMIT_EXCEEDED` | timeout | no | P |
| `COMMAND_FAILED`, `COMMAND_TIMEOUT` | external_service / timeout | no / yes | D |
| `ISOLATION_FAILED`, `ILLEGAL_STATE` | safety / state | no | D |
| `SONAR_ANALYSIS_FAILED`, `QUALITY_GATE_UNAVAILABLE` | external_service | yes | D |
| `PR_CREATE_FAILED` | external_service | yes | D |
| `STATE_CORRUPT`, `STATE_INCOMPATIBLE`, `CHECKPOINT_WRITE_FAILED`, `RECOVERY_UNSAFE`, `RETRY_LIMIT_EXCEEDED` | state | no | D |
| `REPORT_SCHEMA_INVALID`, `REPORT_WRITE_FAILED` | internal | no | A |
| `NOT_IMPLEMENTED` (C3) | internal | no | all |

`ErrorCode` is the union of the codes above, exported from `src/contracts/errors.ts`. Adding a code requires updating this table.

---

## 11. Shared configuration

### 11.1 `nightguard.config.json` (no secrets; validated by `NightGuardConfigSchema`)

```json
{
  "$schema": "./schemas/nightguard.config.schema.json",
  "repository": { "path": "../target-repo", "exclude": [], "protectedPaths": [".github/**", "**/.env*"] },
  "workflows": { "tech_debt": true, "pr_monitoring": false, "flaky_tests": false, "dependencies": false },
  "sonar": { "baseUrl": "https://sonarcloud.io", "organization": "<org>", "projectKey": "<key>", "analysisMode": "branch", "issueFilter": { "types": ["CODE_SMELL", "BUG"], "severities": ["MAJOR", "CRITICAL", "MINOR"], "rules": [] } },
  "github": { "draftPullRequests": true, "createPullRequests": true },
  "omega": { "model": "openai:gpt-4o-mini", "maxRunDurationMs": 600000, "storeDir": ".nightguard/omega" },
  "tirion": { "binary": "tirion", "mode": "build", "permissionMode": "fail-on-ask", "timeoutSec": 900, "maxModelRequests": 60, "extraArgs": [] },
  "verification": { "buildCommand": "npm run build", "testCommand": "npm test", "regression": true, "commandTimeoutSec": 600, "qualityGateTimeoutSec": 900 },
  "limits": { "maxConcurrentTasks": 1, "maxTasksPerRun": 20, "maxAttempts": 2, "maxDurationMinutes": 480, "rediscoverEveryMinutes": 60, "stopWhenIdle": false },
  "workspace": { "dir": ".nightguard/worktrees", "keepRejected": true },
  "logging": { "level": "info", "runsDir": "runs", "maxLogFileMB": 50 },
  "flaky": { "maxReruns": 5, "minRuns": 5, "verifyRuns": 10 }
}
```

The type `NightGuardConfig` is in `src/contracts/config.ts` (C8); loading it is Agneay's.

`verification` also accepts `installCommand` (runs first in every new worktree; default from the lock file, `""` never installs) and `junitPath` (the JUnit report of the test command, relative to the worktree). `buildCommand` and `testCommand` have no default: without them the commands are found in the target's `package.json` (C27).

`maxDurationMinutes` and `maxTasksPerRun` apply to each process that works on a run, not to the run: a resume starts both again (C20).

Precedence: CLI flag > environment variable > config file > built-in default. Hard caps enforced by schema: `maxConcurrentTasks ≤ 3`, `maxAttempts ≤ 5`, `maxTasksPerRun ≤ 100`, `maxDurationMinutes ≤ 720`, `tirion.timeoutSec ≤ 3600`. Model value is a default; `OMEGA_MODEL` overrides it.

### 11.2 Environment variables

| Variable | Required for | Notes |
|---|---|---|
| `GITHUB_TOKEN` | F02, F16–F22, F62 | fine-grained PAT, single repo, permissions in §2.4 |
| `SONAR_TOKEN` | F07–F08, F14, F57–F58 | SonarQube Cloud user token |
| `OMEGA_MODEL` | F39 | `vendor:model` string |
| Provider key, e.g. `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | F39 (Omega agents) | exact name per provider (Omega README) |
| `OMEGA_STORE_KEY` | Omega `FileDurableRunStore` encryption | optional; otherwise Omega home `store.key` |
| `TIRION_CREDENTIALS_JSON` or `tirion auth` profile | F47 | Tirion's own provider auth; NightGuard passes only via `secretEnv` |
| `NIGHTGUARD_CONFIG` | F89 | path to config file |
| `NIGHTGUARD_RUNS_DIR` | F63 | overrides `logging.runsDir` |
| `NIGHTGUARD_LOG_LEVEL` | F79 | |
| `NG_IT_GITHUB`, `NG_IT_SONAR`, `NG_IT_OMEGA`, `NG_IT_TIRION` | live tests | set to `1` to enable live integration tests |

---

## 12. Priority classification and rationale (all 95)

| ID | Function | Module | Priority | Rationale | Dependencies | Deferred? |
|---|---|---|---|---|---|---|
| F01 | Repository Connection | M1 Repository Management | P0 | Every workflow needs a resolved repository root. | F89 | no |
| F02 | GitHub Integration | M1 Repository Management | P0 | Required for PR generation (F62), the P0 output channel. | F01, F89 | no |
| F03 | Repository Scanning | M1 Repository Management | P0 | Provides file inventory, project type and build/test command detection used by planning and verification. | F01, F06 | no |
| F04 | Branch Detection | M1 Repository Management | P0 | Branch isolation (F61) and protected-branch safety depend on it. | F01, F02 | no |
| F05 | Repository Health Analysis | M1 Repository Management | P1 | Informative only; not on the critical repair path. | F03, F04, F07, F08 | no |
| F06 | Repository Configuration | M1 Repository Management | P0 | Limits and workflow toggles gate every unattended action. | F89 | no |
| F07 | SonarQube Integration | M2 Technical Debt Detection and Repair | P0 | Mandatory technology; source of issues and the quality gate. | F89 | no |
| F08 | Issue Detection | M2 Technical Debt Detection and Repair | P0 | The P0 workflow starts from real issues. | F07 | no |
| F09 | Issue Classification | M2 Technical Debt Detection and Repair | P0 | Risk and prioritisation require a category. | F08 | no |
| F10 | Risk Assessment | M2 Technical Debt Detection and Repair | P0 | Safety: decides what may be repaired unattended. | F09, F03 | no |
| F11 | Issue Prioritisation | M2 Technical Debt Detection and Repair | P0 | Orders the overnight queue within limits. | F10 | no |
| F12 | Repair Planning | M2 Technical Debt Detection and Repair | P0 | Produces the task contract Omega executes. | F11, F03, F45 | no |
| F13 | Automated Code Repair | M2 Technical Debt Detection and Repair | P0 | Core value; mandatory Tirion usage. | F12, F47-F53, F61 | no |
| F14 | Repair Verification | M2 Technical Debt Detection and Repair | P0 | Confirms the target issue is gone, not just that the build passes. | F13, F57, F58 | no |
| F15 | Repair History | M2 Technical Debt Detection and Repair | P0 | Needed for reports and retries. | F63, F70 | no |
| F16 | PR Monitoring | M3 Pull Request Monitoring and Repair | P1 | Secondary workflow after P0 slice. | F02 | no |
| F17 | CI Failure Detection | M3 Pull Request Monitoring and Repair | P1 | Needed for PR repair workflow. | F16 | no |
| F18 | Failure Analysis | M3 Pull Request Monitoring and Repair | P1 | Input to diagnosis. | F17 | no |
| F19 | Error Diagnosis | M3 Pull Request Monitoring and Repair | P1 | Basic diagnosis is P1; deep diagnosis P2. | F18, F39 | no |
| F20 | Automated PR Repair | M3 Pull Request Monitoring and Repair | P2 | Requires P0 repair stack and P1 diagnosis. | F19, F13, F61 | yes — P2, see rationale |
| F21 | Revalidation | M3 Pull Request Monitoring and Repair | P2 | Follows F20. | F20, F54-F58 | yes — P2, see rationale |
| F22 | PR Update | M3 Pull Request Monitoring and Repair | P2 | Writes to other people's branches; highest care. | F21 | yes — P2, see rationale |
| F23 | PR Summary | M3 Pull Request Monitoring and Repair | P1 | Cheap once F16-F18 exist. | F16-F19, F84 | no |
| F24 | Test Failure Detection | M4 Flaky Test Detection and Analysis | P1 | Builds on the P0 test runner. | F55 | no |
| F25 | Test Rerun | M4 Flaky Test Detection and Analysis | P1 | Needed to classify flakiness. | F24 | no |
| F26 | Failure Pattern Analysis | M4 Flaky Test Detection and Analysis | P1 | Classifies flaky vs deterministic. | F25 | no |
| F27 | Root Cause Investigation | M4 Flaky Test Detection and Analysis | P2 | LLM-heavy, low demo value. | F26, F39 | yes — P2, see rationale |
| F28 | Fix Recommendation | M4 Flaky Test Detection and Analysis | P2 | Follows F27. | F27 | yes — P2, see rationale |
| F29 | Automated Test Repair | M4 Flaky Test Detection and Analysis | P2 | Reuses repair stack; deferred. | F28, F13 | yes — P2, see rationale |
| F30 | Stability Verification | M4 Flaky Test Detection and Analysis | P2 | Follows F29. | F29, F25 | yes — P2, see rationale |
| F31 | Dependency Detection | M5 Dependency Monitoring | P1 | Basic dependency reporting is P1. | F03 | no |
| F32 | Outdated Package Detection | M5 Dependency Monitoring | P1 | P1 reporting. | F31 | no |
| F33 | Vulnerability Detection | M5 Dependency Monitoring | P1 | P1 reporting. | F31 | no |
| F34 | Compatibility Analysis | M5 Dependency Monitoring | P2 | Deferred. | F32 | yes — P2, see rationale |
| F35 | Dependency Update Planning | M5 Dependency Monitoring | P2 | Deferred. | F34, F33 | yes — P2, see rationale |
| F36 | Automated Dependency Updates | M5 Dependency Monitoring | P2 | Deferred. | F35, F61 | yes — P2, see rationale |
| F37 | Regression Verification | M5 Dependency Monitoring | P2 | Deferred. | F36, F54-F56 | yes — P2, see rationale |
| F38 | Dependency Change Report | M5 Dependency Monitoring | P1 | Report of detected items is P1; executed updates section empty until P2. | F31-F33, F84 | no |
| F39 | Agent Initialisation | M6 AI Agent Orchestration | P0 | Mandatory: agents must run on Omega. | F89 | no |
| F40 | Task Distribution | M6 AI Agent Orchestration | P0 | Core orchestration. | F39, F12 | no |
| F41 | Agent Communication | M6 AI Agent Orchestration | P0 | Structured payloads between stages. | F40 | no |
| F42 | Task Handoffs | M6 AI Agent Orchestration | P0 | Scout -> Planning -> Repair -> Verification -> Reporting chain. | F41 | no |
| F43 | Execution Coordination | M6 AI Agent Orchestration | P0 | Runs many tasks overnight under limits. | F45, F78 | no |
| F44 | Agent Status Tracking | M6 AI Agent Orchestration | P0 | Needed by status command and reports. | F39 | no |
| F45 | Task Dependency Management | M6 AI Agent Orchestration | P0 | Prevents conflicting repairs on same file. | F12 | no |
| F46 | Agent Failure Handling | M6 AI Agent Orchestration | P0 | Overnight robustness. | F69, F44 | no |
| F47 | Tirion CLI Integration | M7 Tirion Integration | P0 | Mandatory technology. | F89 | no |
| F48 | Prompt Generation | M7 Tirion Integration | P0 | Quality of repair depends on it. | F12 | no |
| F49 | Code Modification | M7 Tirion Integration | P0 | Mandatory Tirion doing real work. | F47, F61 | no |
| F50 | Context Provisioning | M7 Tirion Integration | P0 | Bounded, secret-free context. | F48, F03 | no |
| F51 | Repair Execution Tracking | M7 Tirion Integration | P0 | Traceability and recovery of Tirion runs. | F47, F63 | no |
| F52 | Repair Output Collection | M7 Tirion Integration | P0 | Evidence for reports. | F51 | no |
| F53 | Error Handling | M7 Tirion Integration | P0 | Safety of the repair stage. | F47-F52 | no |
| F54 | Build Verification | M8 Automated Verification and Quality Control | P0 | Mandatory verification. | F61, F06 | no |
| F55 | Unit Test Execution | M8 Automated Verification and Quality Control | P0 | Mandatory verification. | F54 | no |
| F56 | Regression Testing | M8 Automated Verification and Quality Control | P0 | Detects regressions vs baseline. | F55 | no |
| F57 | Static Code Analysis | M8 Automated Verification and Quality Control | P0 | Mandatory SonarQube verification. | F07, F61 | no |
| F58 | Quality Gate Verification | M8 Automated Verification and Quality Control | P0 | Mandatory. | F57 | no |
| F59 | Repair Acceptance | M8 Automated Verification and Quality Control | P0 | Single decision point. | F54-F58, F14, F61 | no |
| F60 | Repair Rejection | M8 Automated Verification and Quality Control | P0 | Transparency. | F59 | no |
| F61 | Change Isolation | M8 Automated Verification and Quality Control | P0 | Protects main. | F04 | no |
| F62 | PR Generation | M8 Automated Verification and Quality Control | P0 | Delivery of verified repairs. | F59, F02, F71 | no |
| F63 | Persistent State Management | M9 Persistent Memory and Crash Recovery | P0 | Recovery differentiator; judged pull-the-plug. | — | no |
| F64 | Checkpoint Creation | M9 Persistent Memory and Crash Recovery | P0 | Recovery points. | F63 | no |
| F65 | Execution Recovery | M9 Persistent Memory and Crash Recovery | P0 | Pull-the-plug. | F63, F64, F67 | no |
| F66 | Task Deduplication | M9 Persistent Memory and Crash Recovery | P0 | No double work. | F12, F63 | no |
| F67 | Interrupted Task Detection | M9 Persistent Memory and Crash Recovery | P0 | Recovery input. | F63 | no |
| F68 | Automatic Resumption | M9 Persistent Memory and Crash Recovery | P0 | Pull-the-plug. | F65-F67, F43 | no |
| F69 | Retry Management | M9 Persistent Memory and Crash Recovery | P0 | Bounded autonomy. | F63 | no |
| F70 | Execution History | M9 Persistent Memory and Crash Recovery | P0 | Reports and audits. | F63 | no |
| F71 | Idempotent Operations | M9 Persistent Memory and Crash Recovery | P0 | Safe recovery. | F66, F62 | no |
| F72 | Autonomous Execution | M10 Overnight Execution and Scheduling | P0 | Six-hour unattended run requirement. | F43, F46, F69 | no |
| F73 | Scheduled Execution | M10 Overnight Execution and Scheduling | P1 | Basic delayed start only; advanced scheduling P2. | F72 | no |
| F74 | Background Processing | M10 Overnight Execution and Scheduling | P0 | Run outlives the terminal. | F75 | no |
| F75 | Session Management | M10 Overnight Execution and Scheduling | P0 | Run identity. | F63 | no |
| F76 | Execution Monitoring | M10 Overnight Execution and Scheduling | P0 | Status command input. | F44, F63 | no |
| F77 | Graceful Shutdown | M10 Overnight Execution and Scheduling | P0 | SIGINT/SIGTERM safety. Deeraj implements the persistence flush (`StateStore.flush`) and recovery-side reconciliation. | F64, F51 | no |
| F78 | Resource and Timeout Management | M10 Overnight Execution and Scheduling | P0 | Bounded autonomy. | F69 | no |
| F79 | Timestamped Logging | M11 Execution Logging and Morning Reports | P0 | Hackathon requires readable logs. | — | no |
| F80 | Agent Activity Logging | M11 Execution Logging and Morning Reports | P0 | Shows agents working. | F79, F39-F46 | no |
| F81 | Error Logging | M11 Execution Logging and Morning Reports | P0 | Transparency. | F79 | no |
| F82 | Recovery Logging | M11 Execution Logging and Morning Reports | P0 | Pull-the-plug evidence. | F65 | no |
| F83 | Task Summary | M11 Execution Logging and Morning Reports | P0 | Report core. | F63 | no |
| F84 | Morning Report Generation | M11 Execution Logging and Morning Reports | P0 | Required deliverable. | F83, F15, F70 | no |
| F85 | HTML Report Export | M11 Execution Logging and Morning Reports | P0 | Readable morning output. | F84 | no |
| F86 | JSON Report Export | M11 Execution Logging and Morning Reports | P0 | Machine-readable output. | F84 | no |
| F87 | Failure Transparency | M11 Execution Logging and Morning Reports | P0 | No hidden failures. | F84 | no |
| F88 | Initialisation | M12 CLI and Developer Experience | P0 | Onboarding. | F89 | no |
| F89 | Configuration Management | M12 CLI and Developer Experience | P0 | Everything depends on config. | — | no |
| F90 | Run Command | M12 CLI and Developer Experience | P0 | Primary entry. | F95, F72-F75 | no |
| F91 | Status Command | M12 CLI and Developer Experience | P0 | Monitoring. | F76 | no |
| F92 | Logs Command | M12 CLI and Developer Experience | P0 | Log inspection. | F79 | no |
| F93 | Recovery Command | M12 CLI and Developer Experience | P0 | Pull-the-plug. | F65 | no |
| F94 | Report Command | M12 CLI and Developer Experience | P0 | Morning output. | F84-F86 | no |
| F95 | Validation Command | M12 CLI and Developer Experience | P0 | Fail fast before overnight run. | F02, F07, F39, F47 | no |

Totals: **P0 = 70**, **P1 = 14**, **P2 = 11** (sum 95). P1 work starts only after IC-4 (§14). P2 items are deferred for the hackathon; their acceptance criteria are kept so they can be built later without redesign.

---

## 13. Master traceability matrix (F01–F95)

Status vocabulary: `planned` → `in progress` → `implemented` (code + unit tests + integration tests pass or are listed as pending external validation) → `verified` (acceptance test executed, result recorded, evidence retained under `docs/evidence/<Fxx>/` or a referenced CI run). `deferred` requires a reason (see §12). **All rows start `planned`.** Detailed per-function specs (behaviour, preconditions, input, output, success, failure, test procedure) are in the owner's document; this table is the index and is authoritative for owner, priority, and status.

| ID | Function | Primary Owner | Priority | Preconditions | Acceptance Criterion | Verification Method | Evidence | Status |
|---|---|---|---|---|---|---|---|---|
| F01 | Repository Connection | Agneay B Nair | P0 | Git >= 2.30 on PATH; `repository.path` configured or passed via `--repo`. | `git rev-parse --show-toplevel` result equals `rootPath`; context retrievable by downstream modules via `RepositoryAdapter.getContext()`. Failure: Invalid path or non-Git directory returns the typed error; `git status --porcelain` output in the target is byte-identical before and after. | Unit test on temp-dir fixtures | Passing test output + CI log; for (b) and (c) the error code and message in the test assertion. | planned |
| F02 | GitHub Integration | Agneay B Nair | P0 | `GITHUB_TOKEN` (fine-grained PAT) set; remote URL points to github.com. | Metadata matches `gh api repos/{owner}/{repo}` output for owner, name, default_branch. Failure: Distinct error codes: `GITHUB_AUTH_FAILED` (401), `GITHUB_FORBIDDEN` (403), `GITHUB_NOT_FOUND` (404), `GITHUB_NO_REMOTE`, `GITHUB_RATE_LIMITED`; token string never present in any log line. | Real GitHub API integration test + log grep | Recorded test output, `grep -c` result of 0 for the token, captured error codes. | planned |
| F03 | Repository Scanning | Agneay B Nair | P0 | Valid `RepositoryContext`. | Fixture scan lists every expected source file and manifest; no path under `.git`, `node_modules`, `dist`, `build`, `coverage` or a configured exclude appears. Failure: Unreadable directory appears in `warnings[]` with code `SCAN_UNREADABLE`; scan does not throw. | Fixture-based unit test | Test output; JSON snapshot of `ScanResult` committed as fixture expectation. | planned |
| F04 | Branch Detection | Agneay B Nair | P0 | Valid `RepositoryContext`. | Values match `git branch --show-current`, `git symbolic-ref refs/remotes/origin/HEAD` and `git branch --list` on fixtures. Failure: If the default branch cannot be determined, returns `BRANCH_UNKNOWN` and `RepairWorkflow` refuses to start repairs (asserted). | Fixture-based unit test | Test output including the refusal assertion. | planned |
| F05 | Repository Health Analysis | Agneay B Nair | P1 | Scan done; SonarQube optionally configured. | With SonarQube configured, issue counts equal `api/issues/search` totals; without it, those items are `not_configured`. Failure: Any item reported `measured` without a `source`, or an overall 'healthy' claim, fails the test. | Unit test + report inspection | Test output and the rendered health section of a real report. | planned |
| F06 | Repository Configuration | Agneay B Nair | P0 | Config file present or defaults acceptable. | Valid file parses; omitted optional keys equal documented defaults (asserted against the defaults table). Failure: Malformed JSON, wrong types, unknown keys or unsafe combos (e.g. `allowPushToDefaultBranch: true`, which is not a supported key) rejected with `CONFIG_INVALID` naming the JSON path. | Unit test | Test output with the error messages. | planned |
| F07 | SonarQube Integration | Chetan Kumar G | P0 | SonarQube Cloud organisation + project created; `SONAR_TOKEN`, `sonar.organization`, `sonar.projectKey` configured. | Real call returns the configured project key. Failure: Distinct codes: `SONAR_AUTH_FAILED` (401 / valid=false), `SONAR_PROJECT_NOT_FOUND` (404), `SONAR_FORBIDDEN` (403), `SONAR_RATE_LIMITED` (429), `SONAR_UNAVAILABLE` (5xx/network). Token never logged. | Real SonarQube Cloud integration test | Recorded test output; error codes; grep count 0. | planned |
| F08 | Issue Detection | Chetan Kumar G | P0 | F07 connection succeeds. | Fetched issue keys equal the set shown in the SonarQube Cloud UI / raw API for the project; `complete=true` and `fetched===total`. Failure: API error yields `SONAR_RETRIEVAL_FAILED` and never an empty success; partial retrieval sets `complete=false`. | Real API comparison + pagination unit test | Diff of issue key sets (empty); test output. | planned |
| F09 | Issue Classification | Chetan Kumar G | P0 | Issues retrieved. | Each fixture issue maps per the rule table; `sourceType`/`sourceSeverity` equal input. Failure: Missing type/severity yields `category: 'unknown'` with a note, never a guessed value. | Table-driven unit test | Test output. | planned |
| F10 | Risk Assessment | Chetan Kumar G | P0 | Classified issues and scan result. | Fixtures: low-risk code smell in a covered file is `repairable:true`; vulnerability or file matching `protectedPaths` is `high` and routed to `awaiting_human_review`. Failure: Any `repairable:true` result without at least one recorded factor fails the test. | Table-driven unit test | Test output. | planned |
| F11 | Issue Prioritisation | Chetan Kumar G | P0 | Risk assessments exist. | Known input set yields expected order; ineligible issues present with `queue:'review_only'`. Failure: Ineligible issue in the executable queue, or missing rationale, fails. | Unit test | Test output. | planned |
| F12 | Repair Planning | Chetan Kumar G | P0 | Prioritised issues. | All required fields present (zod-validated); two runs over the same issue produce the same `taskId`. Failure: Missing file context yields task state `awaiting_human_review` with reason `INSUFFICIENT_CONTEXT`. | Unit test + schema validation | Test output. | planned |
| F13 | Automated Code Repair | Chetan Kumar G | P0 | Isolated worktree created (F61); Tirion authenticated. | Real run on the controlled demo repo produces a non-empty diff in the worktree; default branch HEAD SHA unchanged. Failure: Tirion failure or empty diff gives status `failed` / `no_change`, never `succeeded`. | Real Tirion execution + diff inspection | Saved diff, `RepairExecution` JSON, before/after default-branch SHA. | planned |
| F14 | Repair Verification | Chetan Kumar G | P0 | Analysis of the repair revision completed (F57). | Fixed fixture issue shows `yes` with evidence of the absent issue key/rule in the branch analysis. Failure: Tirion success alone never sets `yes`; issue still present gives `no`; analysis missing gives `inconclusive`; both block acceptance (F59). | Unit test + live vertical slice | Test output + live check record. | planned |
| F15 | Repair History | Chetan Kumar G | P0 | StateStore available. | After one failed and one successful attempt, `history.list({taskId})` returns 2 records with attempts 1 and 2. Failure: Any record missing taskId/issueId/timestamps/status fails schema validation. | Integration test (local) | Test output; `runs/<runId>/history.jsonl` sample. | planned |
| F16 | PR Monitoring | Agneay B Nair | P1 | F02 works; token has Pull requests: read. | Against the test repo, a PR opened, pushed and closed during the session yields exactly those three events. Failure: API error yields `GITHUB_UNAVAILABLE` and no 'zero PRs' snapshot is persisted. | Real GitHub integration test | Test output, event log excerpt. | planned |
| F17 | CI Failure Detection | Agneay B Nair | P1 | Token has Checks: read (and Actions: read for logs). | Matches GitHub UI for commits with success, failure and in-progress checks. Failure: 403 yields `GITHUB_FORBIDDEN` with hint 'Checks: read'; never mapped to success. | Real GitHub integration test | Test output. | planned |
| F18 | Failure Analysis | Agneay B Nair | P1 | Actions: read permission. | For the deliberately failing workflow, `logExcerpt` contains the known error string. Failure: Log retrieval failure gives `retrieval:'unavailable'`, distinct from a test failure. | Real GitHub integration test | Test output with marker match. | planned |
| F19 | Error Diagnosis | Agneay B Nair | P1 | F18 analysis available; LLM provider configured. | For known fixture logs, `observedError` quotes the real error line and every hypothesis has evidenceRefs. Failure: `confirmedCause` set without evidenceRefs fails validation. | Unit test + live sample | Test output. | planned |
| F20 | Automated PR Repair | Agneay B Nair | P2 | F19 diagnosis; repair stack working. | Controlled failing PR gets a fix branch whose diff touches the failing file; PR branch unchanged. Failure: Unsafe or failed repairs rejected and recorded. | Live controlled PR (deferred) | Diff and branch list. | planned |
| F21 | Revalidation | Agneay B Nair | P2 | F20 produced a revision. | Fix that works passes; fix that does not is rejected. Failure: Reusing a result whose `revision` differs from the repaired SHA fails an assertion. | Unit + live (deferred) | Test output. | planned |
| F22 | PR Update | Agneay B Nair | P2 | F21 accepted; token Contents: write, Pull requests: write. | A verified fix creates a PR targeting the PR head branch. Failure: Unverified fix cannot call `GitHubAdapter.createPullRequest` (guard asserts `task.state==='accepted'`); permission failure gives task state `awaiting_human_review` with reason `BLOCKED_PERMISSIONS`. | Unit + live (deferred) | Test output. | planned |
| F23 | PR Summary | Agneay B Nair | P1 | Monitoring data present. | Summaries for successful, failed and untouched PRs list exactly their recorded items. Failure: Pending items labelled `pending`, never `success`. | Unit test | Test output + report snippet. | planned |
| F24 | Test Failure Detection | C S Deeraj | P1 | Test command configured. | Fixture suite yields expected passes/failures; runner crash yields `crashed`. Failure: Missing output yields `no_output`, never 'all passed'. | Unit test | Test output. | planned |
| F25 | Test Rerun | C S Deeraj | P1 | F24 identified failing tests. | Exactly N executions recorded for limit N. Failure: Exceeding the limit is impossible: a counter assertion throws `RETRY_LIMIT_EXCEEDED`. | Unit test | Test output. | planned |
| F26 | Failure Pattern Analysis | C S Deeraj | P1 | Rerun results. | Deterministic pass, deterministic fail, and seeded-random fixtures classified correctly. Failure: Fewer than minRuns yields `insufficient_evidence`. | Unit test | Test output. | planned |
| F27 | Root Cause Investigation | C S Deeraj | P2 | Flaky verdict. | Findings reference collected output lines. Failure: No evidence gives `inconclusive`. | Unit test (deferred) | Test output. | planned |
| F28 | Fix Recommendation | C S Deeraj | P2 | Diagnosis. | Recommendation links to verdict evidence. Failure: Status other than `recommended` fails. | Unit test (deferred) | Test output. | planned |
| F29 | Automated Test Repair | C S Deeraj | P2 | Recommendation; repair stack working. | Controlled flaky test is modified in a worktree. Failure: Unsafe changes go to human review. | Live (deferred) | Diff. | planned |
| F30 | Stability Verification | C S Deeraj | P2 | F29 revision. | Pre shows flaky, post shows 10/10 passes. Failure: Any failure keeps verdict `flaky`; report shows distribution. | Unit + live (deferred) | Test output. | planned |
| F31 | Dependency Detection | Chetan Kumar G | P1 | Manifests found by F03. | Fixture lists match `npm ls --json --depth=0`. Failure: Malformed manifest listed in `coverage.malformed`; report states coverage is partial. | Unit test | Test output. | planned |
| F32 | Outdated Package Detection | Chetan Kumar G | P1 | npm available; network. | Fixture with a pinned old version reports it with correct current/latest. Failure: Registry failure gives `DEP_REGISTRY_UNAVAILABLE`, not 'all current'. | Unit + live | Test output. | planned |
| F33 | Vulnerability Detection | Chetan Kumar G | P1 | Lockfile present. | Fixture with a known vulnerable version produces its advisory. Failure: Audit failure gives `DEP_AUDIT_UNAVAILABLE`. | Unit + live | Test output. | planned |
| F34 | Compatibility Analysis | Chetan Kumar G | P2 | Outdated records. | Range-satisfying, peer-conflicting and metadata-missing fixtures classified correctly. Failure: Missing metadata yields `unknown`. | Unit test (deferred) | Test output. | planned |
| F35 | Dependency Update Planning | Chetan Kumar G | P2 | Compatibility findings. | Safe/risky/incompatible fixtures yield executable/review/excluded. Failure: Duplicate planIds fail. | Unit test (deferred) | Test output. | planned |
| F36 | Automated Dependency Updates | Chetan Kumar G | P2 | Approved plan. | Disposable repo diff shows only package.json/lockfile changes. Failure: Non-zero npm exit gives `failed`. | Live (deferred) | Diff. | planned |
| F37 | Regression Verification | Chetan Kumar G | P2 | F36 revision. | Safe update passes; regressing update rejected. Failure: Missing test command reported `unavailable`. | Live (deferred) | Test output. | planned |
| F38 | Dependency Change Report | Chetan Kumar G | P1 | Dependency data present. | Fixture run shows each record in the right list. Failure: Failed/skipped omitted fails test. | Unit test | Test output. | planned |
| F39 | Agent Initialisation | Prasannaa | P0 | `@future-agi/omega-core` installed; Node >= 22.18; `OMEGA_MODEL` and provider key set. | Real init registers 5 agents; `agent.initialised` events present in `runs/<runId>/events.jsonl`. Failure: Missing model/provider key throws `OMEGA_INIT_FAILED`; the run is not marked `running` (session stays `failed_to_start`). | Real Omega init test | Test output + events file. | planned |
| F40 | Task Distribution | Prasannaa | P0 | Runtime initialised; tasks queued. | Tasks of kinds `sonar_issue` stage `plan` / `repair` / `verify` go to planner / repair / verifier respectively. Failure: Role not registered or unavailable gives `AGENT_UNAVAILABLE`, task stays `queued`. | Unit + live slice | Test output + events. | planned |
| F41 | Agent Communication | Prasannaa | P0 | Two or more agents running. | A two-agent workflow persists messages with sender, recipient, taskId, type. Failure: Invalid schema or unknown correlationId yields `AGENT_MESSAGE_INVALID` event and the task is not advanced. | Unit + live slice | Test output + events. | planned |
| F42 | Task Handoffs | Prasannaa | P0 | Stage completed. | Live slice shows `scout->planner->repair->verifier->reporter` handoff events with the same taskId. Failure: Failed handoff (receiver rejects or persistence fails) leaves the task in prior state with `HANDOFF_FAILED`, never `accepted`. | Unit + live slice | Test output + events. | planned |
| F43 | Execution Coordination | Prasannaa | P0 | Tasks with dependency graph. | Dependent task starts after predecessor finishes; with limit 2, at most 2 concurrent (asserted from timestamps). Failure: Starting a task with unmet dependencies throws in a guarded assertion (test). | Unit test | Test output. | planned |
| F44 | Agent Status Tracking | Prasannaa | P0 | Runtime initialised. | Success and failure runs show `initialising->idle->running->idle` and `running->failed` transitions. Failure: Stale record shown `stale` in `nightguard status`. | Unit test | Test output. | planned |
| F45 | Task Dependency Management | Prasannaa | P0 | Tasks planned. | Chain, independent, failed-predecessor and cycle fixtures behave as specified. Failure: Cycle gives `TASK_DEPENDENCY_CYCLE`; failed predecessor marks dependents `skipped` with reason `DEPENDENCY_FAILED`. | Unit test | Test output. | planned |
| F46 | Agent Failure Handling | Prasannaa | P0 | Running workflow. | Forced failure in one task: that task retried up to limit then `failed`; other completed tasks untouched (their attempt counters unchanged). Failure: Unrecoverable failure missing from report fails test. | Integration test | Test output + report. | planned |
| F47 | Tirion CLI Integration | Chetan Kumar G | P0 | Tirion installed; `tirion auth` configured. | Real invocation in a temp worktree returns exit 0 and a parsed result-json. Failure: Missing binary `TIRION_NOT_INSTALLED`; no provider `TIRION_AUTH_MISSING`; exit 2 `TIRION_BAD_INVOCATION`; distinct codes. | Real Tirion invocation | Test output, saved result-json. | planned |
| F48 | Prompt Generation | Chetan Kumar G | P0 | RepairPlan. | Prompt for each issue category contains all required sections and the literal constraint lines (no branch switching, no commits, only listed files). Failure: Missing section fails a snapshot/regex test. | Unit test | Test output, sample prompt file. | planned |
| F49 | Code Modification | Chetan Kumar G | P0 | Worktree on repair branch. | Real repair produces non-empty ChangeSet; main checkout `git status` clean. Failure: Empty diff gives `no_change`; change outside allowed files gives `CHANGE_OUT_OF_SCOPE` and rejection. | Live + unit | Saved patch, test output. | planned |
| F50 | Context Provisioning | Chetan Kumar G | P0 | Plan with file refs. | Context for fixture task contains the issue line and rule text, size within limits. Failure: Fixture with a fake token string in source has it replaced by `[REDACTED]`; missing file sets `INSUFFICIENT_CONTEXT`. | Unit test | Test output. | planned |
| F51 | Repair Execution Tracking | Chetan Kumar G | P0 | StateStore. | Success, failure, timeout (`--timeout 5` + slow prompt) and kill cases recorded with correct status. Failure: Timed out or interrupted never `succeeded`. | Unit + live | Test output. | planned |
| F52 | Repair Output Collection | Chetan Kumar G | P0 | Execution finished. | Collected `finalText`/`session_id` equal the raw result file. Failure: Missing/malformed result file gives `outputStatus:'unavailable'`, nothing synthesised. | Unit + live | Test output. | planned |
| F53 | Error Handling | Chetan Kumar G | P0 | — | Each code maps to the documented error and task state (`retry_pending`, `failed`, `interrupted`, `awaiting_human_review`). Failure: Any failure code leading to `accepted` fails test. | Unit test | Test output. | planned |
| F54 | Build Verification | C S Deeraj | P0 | Worktree. | Passing and failing fixture builds report correctly. Failure: No command gives `skipped` with reason; non-zero exit gives `failed`. | Unit test | Test output. | planned |
| F55 | Unit Test Execution | C S Deeraj | P0 | Worktree. | Passing and failing fixture suites recorded with revision SHA. Failure: Missing test command yields `unavailable`, which fails acceptance when tests are mandatory. | Unit test | Test output. | planned |
| F56 | Regression Testing | C S Deeraj | P0 | Baseline run. | Preserving change passes; change adding a failing test rejected. Failure: No baseline gives `baselineAvailable:false` reported explicitly. | Unit test | Test output. | planned |
| F57 | Static Code Analysis | C S Deeraj | P0 | Scanner available; token; branch analysis allowed by plan (else PR-analysis fallback via CI). | Real analysis shows in SonarQube Cloud for the branch and the returned analysisId matches. Failure: Scanner failure or CE FAILED gives `failed`; timeout gives `pending`→`unavailable`; never synthesised. | Real SonarQube analysis | Test output + SonarQube Cloud screenshot/URL. | planned |
| F58 | Quality Gate Verification | C S Deeraj | P0 | Analysis succeeded. | Matches SonarQube Cloud UI for a passing and a deliberately failing branch. Failure: `ERROR`, `NONE`, or HTTP failure never yields `passed`. | Real SonarQube API | Test output + UI URL. | planned |
| F59 | Repair Acceptance | C S Deeraj | P0 | All evidence collected. | Fully passing fixture accepted; each check failing in turn yields rejection (table test). Failure: Agent/Tirion 'success' text has no input path into `decide` (type-level: not a parameter). | Unit test | Test output. | planned |
| F60 | Repair Rejection | C S Deeraj | P0 | Evidence. | Failed/unsafe fixtures rejected with reasons; history retains attempt. Failure: Rejected task reaching `PrService.create` throws `ILLEGAL_STATE`. | Unit test | Test output. | planned |
| F61 | Change Isolation | C S Deeraj | P0 | Clean base; branch info. | Default branch SHA and main checkout status unchanged after a repair. Failure: If worktree creation fails or default branch would be checked out, `ISOLATION_FAILED` and no Tirion invocation. | Integration test | Test output. | planned |
| F62 | PR Generation | C S Deeraj | P0 | Task `accepted`; token Contents: write + Pull requests: write. | Verified repair yields one PR with verification summary in body; second call returns `reused:true`. Failure: Non-accepted task cannot create PR; API failure gives `PR_CREATE_FAILED` recorded. | Real GitHub integration test | PR URL + test output. | planned |
| F63 | Persistent State Management | C S Deeraj | P0 | Writable `runs/` dir. | Kill -9 during a run; restart loads identical task states as last checkpoint. Failure: Corrupt JSON or unknown schemaVersion gives `STATE_CORRUPT`/`STATE_INCOMPATIBLE`; never resets silently. | Crash integration test | Test output. | planned |
| F64 | Checkpoint Creation | C S Deeraj | P0 | State consistent. | Checkpoints exist at each documented boundary with increasing seq. Failure: Write failure (read-only dir) emits `checkpoint.failed` and pauses the run. | Integration test | Test output. | planned |
| F65 | Execution Recovery | C S Deeraj | P0 | Run exists. | Pull-the-plug test resumes with completed tasks preserved. Failure: Unreconstructable state gives `RECOVERY_UNSAFE` with explanation; exit code 5. | Pull-the-plug live test | Recorded terminal session + logs + report. | planned |
| F66 | Task Deduplication | C S Deeraj | P0 | StateStore. | Duplicate issue inputs create one task; resume skips accepted tasks. Failure: Duplicate execution of an accepted task during resume fails test. | Unit + integration | Test output. | planned |
| F67 | Interrupted Task Detection | C S Deeraj | P0 | Run state loaded. | Kills during assigned, running (Tirion), verifying stages detected correctly. Failure: Completed/failed tasks misclassified fails test. | Integration test | Test output. | planned |
| F68 | Automatic Resumption | C S Deeraj | P0 | Recovery plan. | Only eligible unfinished tasks resume; completed skipped (`task.skipped_on_resume` events). Failure: Tasks needing reconciliation are not blindly restarted. | Pull-the-plug live test | Logs + report. | planned |
| F69 | Retry Management | C S Deeraj | P0 | — | Retryable error retried up to limit then `failed`/`awaiting_human_review`; non-retryable not retried. Failure: Attempt count reset after restart fails test. | Unit + integration | Test output. | planned |
| F70 | Execution History | C S Deeraj | P0 | — | Multiple runs and retries all retrievable. Failure: A retry overwriting earlier record fails test. | Integration test | Test output. | planned |
| F71 | Idempotent Operations | C S Deeraj | P0 | — | Repeating create-task, push, create-PR, restore yields no duplicates. Failure: Non-idempotent op (Tirion invocation) documented with reconciliation: reset worktree to baseSha before rerun. | Integration test | Test output. | planned |
| F72 | Autonomous Execution | Prasannaa | P0 | Doctor passes. | Real run processes tasks for configured duration with no stdin interaction (stdin = /dev/null) and Tirion in `fail-on-ask`. Failure: Any interactive prompt causes failure (enforced by `fail-on-ask`), recorded not hung. | Live unattended run | `runs/<runId>/night-shift.log`, events.jsonl, report. | planned |
| F73 | Scheduled Execution | Prasannaa | P1 | — | Run scheduled 2 minutes ahead starts within ±5s. Failure: Invalid time `CONFIG_INVALID`; `--cron` prints 'not implemented (P2)' exit 2. | Integration test | Test output. | planned |
| F74 | Background Processing | Prasannaa | P0 | — | After closing terminal, `nightguard status --run-id` from a new shell shows progress. Failure: Child failing to start reported by parent (waits for `session.started` event up to 30s). | Integration test + manual | Test output. | planned |
| F75 | Session Management | Prasannaa | P0 | — | Multiple sessions listed and inspectable by id. Failure: Unknown id `RUN_NOT_FOUND`; second concurrent run `RUN_LOCKED`. | Unit + integration | Test output. | planned |
| F76 | Execution Monitoring | Prasannaa | P0 | Run active. | Displayed counts equal counts in state.json. Failure: Heartbeat older than 60s shows `stale: true`. | Integration test | Test output. | planned |
| F77 | Graceful Shutdown | Prasannaa | P0 | Run active. | Shutdown during a repair leaves state with that task `interrupted`; `resume` continues it. Failure: Second signal forces exit; state still loadable. | Integration test | Test output. | planned |
| F78 | Resource and Timeout Management | Prasannaa | P0 | Config. | Operations exceeding limits stopped and logged. Failure: Unbounded loop impossible: counters asserted. | Unit + live | Test output. | planned |
| F79 | Timestamped Logging | Agneay B Nair | P0 | — | Every line of a real run parses and has `ts`, `runId`, `component`. Failure: Missing runId in a run-scoped logger throws at construction. | Log validation script | Validator output. | planned |
| F80 | Agent Activity Logging | Agneay B Nair | P0 | — | Live slice log contains each lifecycle event for each agent used. Failure: Any `agent.*` record lacking agentId fails validator. | Live slice + validator | Log excerpt. | planned |
| F81 | Error Logging | Agneay B Nair | P0 | — | Triggered integration errors appear with full shared fields. Failure: Fake token in error message appears as `[REDACTED]`; swallowed errors detected by test hooking `catch` sites via `reportError`. | Unit test | Test output. | planned |
| F82 | Recovery Logging | Agneay B Nair | P0 | — | Pull-the-plug log shows the full sequence. Failure: Failed recovery logged as `recovery.failed`, never `completed`. | Live recovery test | Log excerpt. | planned |
| F83 | Task Summary | Agneay B Nair | P0 | Run state. | Sum of byState equals total and equals task count in state.json. Failure: Overlap or mismatch fails test. | Unit test | Test output. | planned |
| F84 | Morning Report Generation | Agneay B Nair | P0 | Run exists. | Report from a real mixed run matches records (counts, PR URLs, gate statuses). Failure: Unavailable data shows `dataStatus:'unavailable'`. | Unit + live | Report files. | planned |
| F85 | HTML Report Export | Agneay B Nair | P0 | MorningReport. | Opens in a browser via file://; contains summary, tasks, verification, failures. Failure: Issue message containing `<script>` renders escaped (asserted). | Unit + manual | File + test output. | planned |
| F86 | JSON Report Export | Agneay B Nair | P0 | MorningReport. | File parses and validates (ajv). Failure: Validation failure aborts write with `REPORT_SCHEMA_INVALID`. | Schema validation | Validator output. | planned |
| F87 | Failure Transparency | Agneay B Nair | P0 | — | Mixed-outcome fixture: every task appears once with reason. Failure: Any task in state.json missing from outcomes fails test. | Unit test | Test output. | planned |
| F88 | Initialisation | Agneay B Nair | P0 | — | Clean dir creates exactly documented files; rerun reports 'already initialised' exit 0. Failure: Existing config without `--force` untouched, exit 3. | CLI test | Test output. | planned |
| F89 | Configuration Management | Agneay B Nair | P0 | — | Precedence tests pass; `nightguard config show` masks secrets (`ghp_****abcd`). Failure: Secret in config file rejected with `CONFIG_SECRET_IN_FILE`. | Unit test | Test output. | planned |
| F90 | Run Command | Agneay B Nair | P0 | Config. | Valid run prints runId and state appears in `runs/`. Failure: Failed prerequisite exits 3 with no `running` state written. | CLI test + live | Test output. | planned |
| F91 | Status Command | Agneay B Nair | P0 | Run exists. | Active, completed, failed, interrupted fixtures display their persisted state. Failure: Unknown id exits 4 `RUN_NOT_FOUND`. | CLI test | Test output. | planned |
| F92 | Logs Command | Agneay B Nair | P0 | Run exists. | Filters return matching lines from a real run. Failure: Missing log file exits 4 with path. | CLI test | Test output. | planned |
| F93 | Recovery Command | Agneay B Nair | P0 | Interrupted run. | Pull-the-plug test passes. Failure: Unknown/corrupt/unsafe state exits 4/5 with actionable message. | Live recovery test | Recording + logs. | planned |
| F94 | Report Command | Agneay B Nair | P0 | Run exists. | Generates files that validate. Failure: Invalid id exit 4; unwritable out dir exit 1 `REPORT_WRITE_FAILED`. | CLI test | Test output. | planned |
| F95 | Validation Command | Agneay B Nair | P0 | — | Fully configured env shows all pass. Failure: Credential present but rejected shows `fail` (live call, not presence check). | CLI test + live | Test output. | planned |

Coverage check: 95 rows, IDs F01–F95 each exactly once, one primary owner each — Prasannaa 15; Chetan Kumar G 24; C S Deeraj 25; Agneay B Nair 31.

---

## 14. Integration order and checkpoints

| Phase | Window (IST) | Goal | Integration checkpoint (test gate) |
|---|---|---|---|
| 0 Contracts | Day 0, first 3 h | `pnpm` skeleton, `src/contracts/*` + zod schemas, CI (lint, typecheck, unit, `madge`), `sonar-project.properties`, GitHub Action for SonarQube on `main`. Each owner stubs their exported interfaces returning `NOT_IMPLEMENTED`. | IC-0: `pnpm typecheck && pnpm test` green; SonarQube Cloud shows first `main` analysis; all four approve `src/contracts`. |
| 1 Spikes | Day 0, +3–8 h, parallel | P: `createOmega` + one `runAgent` + `SubagentSupervisor` running `echo` (V-OM-01..03). C: real `api/issues/search` + one headless `tirion --prompt` edit in a temp repo (V-TI-01..03, V-SQ-01/03). D: `git worktree` + atomic `FileStateStore` + scanner run on a branch (V-SQ-02/04). A: config loader, CLI skeleton, logger, GitHub repo read. | IC-1: each spike has a recorded transcript in `docs/evidence/spikes/`. |
| 2 Vertical slice | Day 1 | **One** real SonarQube issue in `fixtures/demo-target` (separate public repo with seeded code smells) → Omega planner → Tirion repair → build/test → scanner → quality gate → draft PR → checkpoint. | IC-2 (critical): `nightguard run --max-tasks 1` produces a draft PR with verification table; `runs/<runId>` contains events for every stage. |
| 3 Multi-task + failure | Day 1–2 | Task graph, retries, rejection path, `status`, `logs`, report md/json/html. | IC-3: run with ≥ 5 tasks incl. one forced rejection and one forced Tirion timeout; report totals equal state. |
| 4 Recovery | Day 2 | Checkpoints, `resume`, kill tests, shutdown. | IC-4: pull-the-plug procedure (doc 03 §9) passes twice in a row on the demo repo. |
| 5 Unattended rehearsal | Day 2 | `--detach --unattended --max-duration 30` on Linux/WSL2. | IC-5: 30-minute run completes; doctor all pass. |
| 6 Six-hour run | start no later than **Dec 23 08:00 IST** (deadline 23:59 IST) | Genuine ≥ 6 h unattended run; pull-the-plug recorded on a separate run. | IC-6: run log spans ≥ 6 h of real activity; report generated. |
| 7 P1 | only after IC-4 | PR monitoring, CI failure detection, flaky detection, dependency detection. | per-function acceptance tests. |
| 8 Submission | last 6 h | README, demo video ≤ 3 min, feedback form, main quality gate green. | §17 checklist complete. |

**Parallel work:** Phases 0–1 are fully parallel after contracts. During Phase 2, P integrates; C, D, A each own their stage and pair with P on the seam. Phase 7 items are independent per owner.

---

## 15. Cross-module test scenarios

| ID | Scenario | Modules | Pass condition | Owner |
|---|---|---|---|---|
| X-01 | Happy path single task | all | draft PR exists; task `accepted`; gate `passed`; report shows 1 accepted | P |
| X-02 | Tirion makes no change | P, C, D | task `failed` reason `no_change`; no PR | C |
| X-03 | Build breaks after repair | P, C, D | task `rejected` → `retry_pending` → second attempt; after exhaustion `failed`; both attempts in history | D |
| X-04 | Quality gate ERROR | D, C | rejected with reason `quality_gate_failed`; no PR | D |
| X-05 | SonarQube unavailable mid-run | C, D, P | `SONAR_UNAVAILABLE` retried with backoff; tasks not accepted; report section `unavailable` | C |
| X-06 | Kill during Tirion | D, P, C | resume resets worktree, attempt+1, same taskId | D |
| X-07 | Kill after PR created but before state write | D, A | resume finds PR by head branch and marker; task `accepted`, `pr.reused` event; no duplicate PR | D |
| X-08 | Two tasks touching same file | P, C | second waits for first (dependency `same_file`) | P |
| X-09 | Duplicate issue on rediscovery | D, C | `task.deduplicated`; no new task | D |
| X-10 | SIGTERM during verification | P, D | final checkpoint; task `interrupted`; resume reruns verification only | P |
| X-11 | Secret leakage | A, C | `grep -rE "ghp_|github_pat_|squ_|sk-" runs/` returns nothing | A |
| X-12 | Report integrity | A, D | `scripts/compare-report.ts runs/<id>` reports zero mismatches between report.json and state/history | A |

---

## 16. Security and safety rules (binding on all modules)

1. Secrets only from environment; `ConfigLoader` rejects secret-looking values in the config file. `.env` gitignored; `.env.example` committed with empty values. Pre-commit `gitleaks` (or `secretlint`) in CI.
2. `Redactor` (Agneay) masks known secret env values and patterns (`ghp_…`, `github_pat_…`, `squ_…`/`sqp_…`, `sk-…`, `Bearer …`) in every log, event, prompt, report, and stored Tirion output.
3. Tirion runs only inside a NightGuard worktree via Omega `LocalSandbox({ root: worktree, inheritEnv: false, secretEnv: [<provider key names only>] })`; never receives `GITHUB_TOKEN` or `SONAR_TOKEN`.
4. `--prompt-permission-mode fail-on-ask` always in unattended mode (a request needing a human fails the attempt instead of hanging or auto-approving). `auto-approve-ask` is forbidden by config schema.
5. After Tirion: reject if HEAD branch changed, a commit was created, a file outside `plan.files` (plus files the plan allows as "related", max 3) changed, or a `protectedPaths` glob matched.
6. Commands run via `CommandRunner` with `shell: false`, argv arrays, cwd fixed to worktree, timeout, output size cap (10 MB per stream to file). Build/test commands come only from config or detected `package.json` scripts.
7. Retries bounded (`maxAttempts ≤ 5`), run bounded (`maxDurationMinutes ≤ 720`, `maxTasksPerRun`), Omega bounded (`maxRunDurationMs`, `maxHandoffs`), Tirion bounded (`--timeout`, `--max-model-requests`).
8. NightGuard refuses to: push to or check out the default branch in the target repo; force-push; merge PRs; change branch protection, repository settings, SonarQube quality gates or profiles; disable CI; delete branches it did not create; run with `auto-approve-ask`; mark any task `accepted` without a persisted `VerificationResult`; generate a report from anything other than persisted run data.
9. Human review: every PR is a draft; `awaiting_human_review` tasks are listed in `humanActions`.

---

## 17. Hackathon submission mapping

| Requirement | Evidence | Owner |
|---|---|---|
| Public GitHub repository | repo visibility public | Prasannaa |
| Open-source licence | `LICENSE` (MIT, exists) | Prasannaa |
| Complete README | install, configure, `doctor`, `run`, `resume`, architecture, team | Agneay (CLI sections), all |
| No committed secrets | CI secret scan green; X-11 | Agneay |
| SonarQube Cloud project; **main passes the event gate unmodified** | SonarQube Cloud dashboard for `main`; GitHub Action analysis | Deeraj (CI analysis), all keep code clean |
| Built with Tirion | `runs/*/tirion/*.result.json`, PR diffs, demo video | Chetan |
| Agents run on Omega | `agent.*`/`task.handoff` events, `.nightguard/omega/` stores, code in `src/orchestration` | Prasannaa |
| Unattended ≥ 6 h with log | `runs/<runId>/night-shift.log` + `events.jsonl` spanning ≥ 6 h; heartbeat file; report | Prasannaa (run), Agneay (logs) |
| Pull-the-plug test | recording + `recovery.*` events + report recovery section | Deeraj |
| Demo video ≤ 3 min | Tirion working, agents running, pull-the-plug | all (Agneay edits) |
| Feedback form | submitted | Prasannaa |
| No faked logs / staged demo | logs only written by `Logger`; runs committed unedited; X-12 | all |

The short rehearsal runs are labelled as rehearsals in the README and are never presented as the six-hour run.

---

## 18. Risk register

| ID | Risk | Likelihood | Impact | Mitigation / contingency | Owner |
|---|---|---|---|---|---|
| R-01 | Node 22.14 on dev machine; Omega needs ≥ 22.18; Windows partial support | high | high | Install Node 22.18+ (nvm/fnm); run the six-hour run on Linux or WSL2 Ubuntu; CI on ubuntu-latest | Prasannaa |
| R-02 | Omega API drift between docs and installed version | medium | high | Pin exact version in `package.json`; spike V-OM-01 day 0; wrap Omega behind `src/runtime/omega.ts` only | Prasannaa |
| R-03 | SonarQube branch analysis unavailable on plan | medium | high | Fallback PR-analysis via GitHub Action (V-SQ-02); gate read by `pullRequest` | Deeraj |
| R-04 | Tirion headless asks for permission and fails | medium | high | `fail-on-ask` + narrow prompt; spike V-TI-01; record as `awaiting_human_review` | Chetan |
| R-05 | Not enough real issues for 6 h | medium | medium | Seed demo repo with ≥ 40 genuine code smells written by the team before the run (real code, real Sonar findings); periodic rediscovery | Chetan |
| R-06 | LLM cost/rate limits over 6 h | medium | medium | `--max-model-requests`, small model for planner, `maxTasksPerRun`, backoff | Prasannaa |
| R-07 | NightGuard's own `main` fails event gate | medium | high | SonarQube for IDE / CI on every PR; no merge with red gate | all |
| R-08 | Late integration | high | high | Contracts first; vertical slice before breadth; daily IC gates | Prasannaa |
| R-09 | At-least-once Omega recovery repeats side effects | medium | medium | NightGuard-side idempotency keys for push/PR; Tirion reruns always on reset worktree | Deeraj |

---

## 19. Conflict-resolution rules

1. This file is authoritative for names, types, states, events, owners, priorities.
2. A change to `src/contracts` needs one PR approved by all four; the PR also updates this file.
3. A disagreement about behaviour is resolved by the owner of the producing module; about the state machine or workflow by Prasannaa; about acceptance policy by Deeraj; about CLI/report output by Agneay; about Sonar/Tirion semantics by Chetan.
4. If an external API contradicts this document, the verification task owner records the evidence in `docs/evidence/spikes/` and updates §2 and the affected developer document within the same PR.

## 20. Definition of done

**Function implemented:** code in the assigned module; documented inputs/outputs; documented errors handled; unit tests pass; integration tests pass or are listed as pending external validation; logs/state transitions follow §8–§9; acceptance criterion checked by the owner.

**Function verified:** acceptance test actually executed; result recorded (CI run link or `docs/evidence/<Fxx>/`); evidence retained; no unresolved failure contradicts it. **A mock-only test never verifies an external integration** (F02, F07, F08, F13, F14, F16–F18, F39, F47, F49, F57, F58, F62 need live evidence).

**Function deferred:** reason and dependency recorded in §12; CLI prints "not implemented" for deferred flags; report marks the section `not_attempted`.

**Hackathon P0 done:** IC-0 … IC-6 passed and X-01, X-03, X-04, X-06, X-07, X-10, X-11, X-12 passed.
