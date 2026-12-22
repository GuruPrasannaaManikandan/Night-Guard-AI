# 02 — Chetan Kumar G: Tirion Repair Engine and SonarQube Technical-Debt Integration

> **NightGuard AI** — Autonomous Overnight Software Maintenance Platform · *Your repository sleeps. NightGuard works.*
> Shared contract: [INTEGRATION_MATRIX.md](INTEGRATION_MATRIX.md) (authoritative).

| | |
|---|---|
| Developer | **Chetan Kumar G** |
| Primary functions | F07–F15 (M2 Technical Debt Detection and Repair), F47–F53 (M7 Tirion Integration), F31–F38 (M5 Dependency Monitoring) |
| Priority | F07–F15, F47–F53 P0 · F31–F33, F38 P1 · F34–F37 P2 (deferred) |
| Status | F07–F15, F31–F33, F38, F47–F53 `implemented`; F34–F37 deferred (P2). Nothing is `verified` yet: see [evidence](../evidence/02-chetan-status.md) |

---

## 1. What you build

The single SonarQube Cloud client, the issue pipeline (retrieve → normalise → classify → assess risk → prioritise → plan), the prompt and context builders, the single Tirion adapter, and `RepairService`, which turns a `RepairPlan` + `Workspace` into a real code change. In P1 you add npm dependency detection/outdated/audit reporting.

### 1.1 Source directories

```
src/integrations/sonarqube/
  SonarClient.ts            # HTTP (undici fetch), Bearer auth, 429/5xx backoff, pagination helper
  endpoints.ts              # typed wrappers: validateAuth, showComponent, searchIssues, showRule, ceTask, projectStatus
  types.ts                  # raw API response types (zod)
src/maintenance/
  IssueService.ts           # F08 retrieval + normalisation
  classify/Classifier.ts    # F09
  risk/RiskAssessor.ts      # F10 (rules in risk/rules.ts)
  Prioritiser.ts            # F11
  RepairPlanner.ts          # F12
src/repair/
  RepairService.ts          # F13, F14 (issue resolution check), F15 (history records)
  ChangeDetector.ts         # F49 scope checks on the diff
src/integrations/tirion/
  TirionAdapter.ts          # F47, F51, F52, F53 (buildArgs, preflight, parseResult, mapExit)
  PromptBuilder.ts          # F48
  ContextProvider.ts        # F50
prompts/repair.v1.md        # versioned prompt template
src/dependencies/           # F31–F38 (P1/P2)
tests/maintenance/**, tests/repair/**, tests/integrations/{sonarqube,tirion}/**, tests/fixtures/sonar/*.json, tests/fixtures/fake-tirion.mjs
```

---

## 2. SonarQube Cloud integration (F07, F08, F14 support for F57/F58)

### 2.1 Setup (manual, once, during the hackathon window)

1. Sign in to SonarQube Cloud with GitHub; create organisation bound to the GitHub owner; import **Night-Guard-AI** (NightGuard's own repo, for the event gate) and **demo-target** (the repair target).
2. Generate a user token → `SONAR_TOKEN` (never committed).
3. For demo-target: CI-based analysis via GitHub Action `SonarSource/sonarqube-scan-action` on `main` and `pull_request`; also allow local scanner runs (Deeraj, F57).
4. Do **not** modify the event's quality gate on Night-Guard-AI.

### 2.2 Client

```ts
export interface SonarConfig { baseUrl: string; organization: string; projectKey: string; }
export interface SonarClient {
  validateAuth(): Promise<Result<{ valid: boolean }>>;                                    // GET /api/authentication/validate
  getProject(): Promise<Result<SonarProjectInfo>>;                                        // GET /api/components/show?component=
  searchIssues(q: IssueQuery): Promise<Result<{ issues: SonarIssue[]; meta: RetrievalMeta }>>; // GET /api/issues/search (paged)
  getRule(key: string): Promise<Result<{ key: string; name: string; htmlDesc?: string; mdDesc?: string }>>; // GET /api/rules/show
  getCeTask(id: string): Promise<Result<{ status: 'PENDING' | 'IN_PROGRESS' | 'SUCCESS' | 'FAILED' | 'CANCELED'; analysisId?: string }>>; // GET /api/ce/task
  getQualityGate(q: { analysisId?: string; branch?: string; pullRequest?: string }): Promise<Result<QualityGateResult>>; // GET /api/qualitygates/project_status
}
export interface IssueQuery { branch?: string; pullRequest?: string; resolved?: boolean; types?: string[]; severities?: string[]; rules?: string[]; componentKeys?: string[]; pageSize?: number; }
export interface SonarProjectInfo { key: string; name: string; organization: string; visibility?: string; }
```

- HTTP: `Authorization: Bearer ${SONAR_TOKEN}`; timeout 30 s; retry 429 and 5xx up to 4 times with backoff 2 s, 8 s, 30 s, 60 s (honour `Retry-After`); emit `SONAR_RATE_LIMITED`/`SONAR_UNAVAILABLE` after exhaustion.
- Status mapping: 401 → `SONAR_AUTH_FAILED`; 403 → `SONAR_FORBIDDEN`; 404 on component → `SONAR_PROJECT_NOT_FOUND`.
- Pagination: `ps=500`, `p=1..n` until `fetched >= paging.total`; the API caps results at 10,000 — if `total > 10000`, split by `severities` facet and set `complete=false` if still capped (V-SQ-01 to confirm limit).
- `getQualityGate` is used by Deeraj's F58; you own the HTTP, Deeraj owns the decision.

### 2.3 Verification tasks you own

| ID | Question | Method | Done when |
|---|---|---|---|
| V-SQ-01 | Exact parameters/fields of the six endpoints; v1 deprecation status | open `https://sonarcloud.io/web_api` (logged in); curl each against demo-target | `docs/evidence/spikes/sonar-api.md` with redacted curl transcripts; §2.2 updated |
| V-SQ-03 | Project in MQR or standard mode; which fields carry type/severity | inspect a raw `issues/search` response | Classifier rule table finalised |
| V-TI-01 | `--mode build` headless writes files under `--cd` without asking; `--access` values | spike in temp repo with `fail-on-ask` | evidence file; §3.2 args final |
| V-TI-02 | `--format result-json` with `--result-file` together | spike | §3.2 final |
| V-TI-03 | Does Tirion commit or switch branches by itself? | spike; `git log`/`git branch` after run | ChangeDetector rule confirmed |

---

## 3. Tirion integration (F47–F53)

### 3.1 Installation and auth (documented)

Linux/WSL: `curl -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh | sh`; Windows: PowerShell installer from the README. Provider auth: `tirion auth login` interactively once, or a profile with `source = "environment"` (key from env), or `TIRION_CREDENTIALS_JSON` in CI. Check with `tirion auth status --json`.

### 3.2 Invocation (built by `TirionAdapter.buildArgs`, executed by Omega `SubagentSupervisor` — see doc 01 §3.3)

```
tirion
  --prompt -                                  # prompt text arrives on stdin (Omega sends the task on stdin)
  --cd <workspace.path>
  --mode build
  --prompt-permission-mode fail-on-ask
  --format result-json
  --result-file <absolute runsDir>/<runId>/tirion/<executionId>.result.json
  --timeout <tirion.timeoutSec>               # default 900
  --max-model-requests <tirion.maxModelRequests>  # default 60
  --no-subagents
  [extraArgs from config]
```

Confirmed on Tirion 0.6.0.998 ([transcript](../evidence/spikes/tirion-cli.md)): `--allow-network` is left out on purpose. Without it network requests are refused; `--allow-network=deny` would approve a host named "deny". `--result-file` must be absolute, because a relative path is resolved against `--cd` and lands inside the worktree.

```ts
export interface TirionInvocation { executionId: string; taskId: TaskId; runId: RunId; attempt: number; workspace: Workspace; prompt: RepairPrompt; timeoutSec: number; }
export interface TirionAdapter {
  preflight(): Promise<Result<{ version: string; authConfigured: boolean }>>;  // tirion --version; tirion auth status --json
  buildArgs(inv: TirionInvocation): { command: string; args: string[]; stdin: string; resultFile: string };
  parseResult(resultFile: string, exitCode: number | null, stderr: string): TirionResult;
  mapExit(r: TirionResult): { error?: NightGuardError; nextState: TaskState };
}
```

### 3.3 Exit-code mapping (F53)

| Exit / classification | Error code | Retryable | Next task state |
|---|---|---|---|
| 0, `outcome.status=completed` | — | — | `verifying` if ChangeSet non-empty, else `failed` (`no_change`) |
| 1, `permission_fail` | `TIRION_PERMISSION_DENIED` | no | `awaiting_human_review` |
| 1, `budget_cap` / `incomplete` | `TIRION_FAILED` | yes | `retry_pending` |
| 1, other | `TIRION_FAILED` | yes | `retry_pending` |
| 2 | `TIRION_BAD_INVOCATION` | no | `failed` |
| 3 | `TIRION_UNKNOWN_SESSION` | no | `failed` |
| 75 | `TIRION_CONNECTION_LOST` | yes | `retry_pending` |
| 130 or supervisor `cancelled` | `TIRION_INTERRUPTED` | via recovery | `interrupted` |
| 143 or supervisor `timed_out` (143 is also SIGTERM, so the supervisor status is checked first) | `TIRION_TIMEOUT` | yes | `retry_pending` |
| binary missing (Omega reports exit 1 and `spawn … ENOENT`) | `TIRION_NOT_INSTALLED` | no | session `failed_to_start` (caught by doctor) |
| "no provider is configured" in stderr | `TIRION_AUTH_MISSING` | no | `failed` |
| result file missing/invalid JSON | `TIRION_OUTPUT_MALFORMED` | yes | `retry_pending` |

### 3.4 Prompt template (`prompts/repair.v1.md`, F48)

Sections (each mandatory, checked by test): `## Task` (objective, task id), `## Issue` (rule key + name, severity/type, file:line, Sonar message), `## Rule guidance` (rule description, trimmed to 2,000 chars), `## Code context` (snippets with line numbers), `## Files you may modify` (exact list), `## Constraints` (literal lines below), `## Done when` (expected outcome + "the build command `<cmd>` and test command `<cmd>` must still pass").

Literal constraint lines:
```
- Modify only the files listed under "Files you may modify".
- Do not create commits, branches, tags or stashes. Do not run git commands that change history or HEAD.
- Do not modify files under .github/, lockfiles, or any .env file.
- Do not change behaviour beyond what is needed to resolve the issue.
- Do not add or remove dependencies.
- If you cannot fix the issue safely, change nothing and say why.
```

### 3.5 Context provisioning (F50)

`ContextProvider.build(plan, workspace)`: for each `plan.files` entry read ±40 lines around each issue line (merge overlaps), cap 400 lines / 40 KB total; add rule description from `getRule`; run `Redactor.redact` (Agneay) over all text; record `redactions` count. Missing file ⇒ `INSUFFICIENT_CONTEXT`.

### 3.6 Change detection (F49)

After Tirion exits (in `RepairService`): `git -C <wt> status --porcelain=v1`, `git -C <wt> diff --name-status <baseSha>`, `git -C <wt> rev-parse --abbrev-ref HEAD`, `git -C <wt> rev-list --count <baseSha>..HEAD`. Reject with `CHANGE_OUT_OF_SCOPE` if branch changed, commits > 0, a path is outside `plan.files ∪ allowedRelated (≤3, same directory)`, or matches `protectedPaths`. Write the patch to `runs/<runId>/tirion/<executionId>.patch`.

---

## 4. Issue pipeline (F09–F12)

### 4.1 Classification (F09)

| Input | category |
|---|---|
| `type=BUG` | `bug` |
| `type=VULNERABILITY` | `vulnerability` |
| `type=CODE_SMELL` | `code_smell` |
| `type=SECURITY_HOTSPOT` | `security_hotspot` |
| MQR only: `impacts[].softwareQuality=RELIABILITY` | `bug` (note "derived from impacts") |
| MQR only: `SECURITY` | `vulnerability` (note) |
| MQR only: `MAINTAINABILITY` | `code_smell` (note) |
| none of the above | `unknown` (note "type and impacts missing") |

### 4.2 Risk rules (F10) — evaluated in order; first `blocks` wins

| Factor | Effect |
|---|---|
| category `vulnerability` or `security_hotspot` | blocks (high, human review) |
| file matches `protectedPaths` or is outside `src/`-like source roots detected by scan | blocks |
| category `unknown` | blocks (level `unknown`) |
| severity `BLOCKER` | raises → high |
| file > 1,500 lines | raises |
| no tests detected in repo (`detectedCommands.test` missing) | raises |
| rule in `riskPolicy.allowRules` (default: common JS/TS maintainability rules confirmed on demo-target) | lowers |
| issue has `line` and file exists | required, else `INSUFFICIENT_CONTEXT` |

`repairable = level in ['low','medium'] && no 'blocks' factor`.

### 4.3 Prioritisation (F11)

`score = 4*sev + 3*(3 - riskRank) + 2*repairability - effortMinutes/30`, with `sev` BLOCKER 5…INFO 1, `riskRank` low 0 / medium 1 / high 2 / unknown 3, `repairability` 1 if rule allow-listed else 0. Ties → issue key ascending. `queue='review_only'` when `repairable=false`.

### 4.4 Repair planning (F12)

`RepairPlanner.plan(issue, risk, prioritised, scan, baseSha)` → `RepairPlan` (INTEGRATION_MATRIX §7.5) and `Task` with deterministic `taskId` (§6.1). `files = [issue.filePath]`; `verification` all required (build/tests `skip` only if not detectable, which makes acceptance fail unless policy explicitly allows; see doc 03 §3).

### 4.5 Issue-resolution check (F14)

After Deeraj's analysis of the repair branch succeeds: `searchIssues({ branch: workspace.branch, rules: [issue.rule], componentKeys: [issue.component], resolved: false })`. Resolved `yes` if no open issue with that rule on that component overlapping the original line ±5 (lines move; also match on message hash); `no` if found; `inconclusive` if analysis unavailable or `complete=false`.

---

## 5. Public interface (export from `src/maintenance/index.ts`, `src/repair/index.ts`, `src/integrations/{sonarqube,tirion}/index.ts`)

```ts
export interface IssueService { discover(opts: { branch?: string }): Promise<Result<{ issues: MaintenanceIssue[]; meta: RetrievalMeta }>>; }
export interface RiskAssessor { assess(issue: MaintenanceIssue, scan: ScanResult): RiskAssessment; }
export interface Prioritiser { prioritise(items: { issue: MaintenanceIssue; risk: RiskAssessment }[]): PrioritisedIssue[]; }
export interface RepairPlanner { plan(input: PlanInput): Result<{ plan: RepairPlan; task: Task }>; }
export interface PromptBuilder { build(plan: RepairPlan, ctx: RepairContext, attempt: number): RepairPrompt; }
export interface RepairPrompt { promptId: string; taskId: TaskId; templateVersion: 'repair.v1'; text: string; sha256: string; path: string; }
export interface ContextProvider { build(plan: RepairPlan, ws: Workspace): Promise<Result<RepairContext>>; }
export interface RepairContext { taskId: TaskId; text: string; bytes: number; redactions: number; }
export interface RepairService {
  prepare(plan: RepairPlan, ws: Workspace, attempt: number): Promise<Result<{ prompt: RepairPrompt; invocation: TirionInvocation }>>;
  complete(inv: TirionInvocation, supervisorResult: { status: string; exitCode: number | null; stderr: string }): Promise<RepairExecution>;
  checkIssueResolved(plan: RepairPlan, ws: Workspace, analysis: AnalysisResult): Promise<IssueResolutionCheck>;
}
```

`RepairService` writes `tirion.started`/`tirion.finished` events and `AttemptRecord`s (F15) through Deeraj's `StateStore`. It does **not** call `SubagentSupervisor` itself; Prasannaa's repair stage executor does, using `prepare()`'s invocation and `TirionAdapter.buildArgs()`.

## 6. Dependency monitoring (P1 scope)

`DependencyScanner` (F31) parses `package.json` + lockfile; `npm outdated --json` (F32; exit 1 with JSON is normal); `npm audit --json` (F33); report section (F38). F34–F37 are **deferred (P2)**: no code paths invoke updates; report marks `executed: []` with `sections.dependencies_updates = 'not_attempted'`.

## 7. Dependencies on other developers

| Need | From | Interface |
|---|---|---|
| `ScanResult`, `Redactor`, `Logger` | Agneay | `RepositoryScanner`, `Redactor.redact`, `Logger` |
| `Workspace`, `AnalysisResult`, `StateStore` | Deeraj | `WorkspaceManager`, `VerificationPipeline`, `StateStore.appendEvent/appendHistory` |
| Supervisor execution and stage wiring | Prasannaa | repair `StageExecutor`, `TaskStateMachine` |

## 8. Tests

| Test | Type | Covers |
|---|---|---|
| `SonarClient` status mapping, retries, pagination (3 pages, mid-page 500) using `undici` MockAgent | unit | F07, F08 |
| Live: auth, project, issue set equals raw curl | live `NG_IT_SONAR=1` | F07, F08 |
| Classifier table incl. MQR-only and missing fields | unit | F09 |
| Risk rules table | unit | F10 |
| Prioritiser ordering fixture (10 issues) | unit | F11 |
| Planner schema + determinism | unit | F12 |
| Prompt snapshot per category + required-section regex | unit | F48 |
| Context bounds + redaction of fake `ghp_` token | unit | F50 |
| `fake-tirion.mjs` (configurable exit code, writes file, writes result JSON, sleeps) driving adapter for every row of §3.3 | unit/integration | F47, F51–F53 |
| ChangeDetector with crafted worktrees (branch switch, commit, out-of-scope, protected path) | integration | F49 |
| Live Tirion repair on demo-target seeded issue; diff non-empty; main SHA unchanged | live `NG_IT_TIRION=1` | F13, F49 |
| Issue-resolution check with stub analyses (yes/no/inconclusive) | unit | F14 |
| History: failed + successful attempt both listed | integration | F15 |
| Dependency fixtures | unit | F31–F33, F38 |

## 9. Function acceptance specifications

Each block below is the binding acceptance specification for one function you own (24 functions). A function moves to `verified` only after its test procedure has actually been executed and the evidence is stored under `docs/evidence/<ID>/` or linked to a CI run. Mock-only tests never verify a real external integration. Owner, priority and status are mirrored in the INTEGRATION_MATRIX §13 table.

### M2 Technical Debt Detection and Repair

#### F07 — SonarQube Integration

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Chetan Kumar G · implemented |
| **Priority rationale** | Mandatory technology; source of issues and the quality gate. |
| **Dependencies** | F89 |
| **Expected behaviour** | Authenticates with `SONAR_TOKEN` (Bearer), calls `GET /api/authentication/validate` and `GET /api/components/show?component=<projectKey>` on SonarQube Cloud. |
| **Preconditions** | SonarQube Cloud organisation + project created; `SONAR_TOKEN`, `sonar.organization`, `sonar.projectKey` configured. |
| **Input** | `SonarConfig { baseUrl, organization, projectKey }`, token. |
| **Expected output** | `SonarProjectInfo { key, name, organization, visibility? }`. |
| **Success condition** | Real call returns the configured project key. |
| **Failure condition** | Distinct codes: `SONAR_AUTH_FAILED` (401 / valid=false), `SONAR_PROJECT_NOT_FOUND` (404), `SONAR_FORBIDDEN` (403), `SONAR_RATE_LIMITED` (429), `SONAR_UNAVAILABLE` (5xx/network). Token never logged. |
| **Test procedure** | Integration test `tests/integration/sonar.int.test.ts` (`NG_IT_SONAR=1`) against the team's real project; repeat with bad token and bad project key; grep logs for the token. |
| **Evidence required to mark verified** | Recorded test output; error codes; grep count 0. |
| **Requires external validation** | Confirm endpoint paths against https://sonarcloud.io/web_api (V-SQ-01). |

#### F08 — Issue Detection

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Chetan Kumar G · implemented |
| **Priority rationale** | The P0 workflow starts from real issues. |
| **Dependencies** | F07 |
| **Expected behaviour** | Pages through `GET /api/issues/search?componentKeys=<key>&organization=<org>&resolved=false&p=&ps=500` until `total` reached. |
| **Preconditions** | F07 connection succeeds. |
| **Input** | `SonarConfig`, optional branch. |
| **Expected output** | `SonarIssue[]` with `key, rule, type?, severity?, impacts?, component, line?, textRange?, message, status, effort?, tags[]` plus `RetrievalMeta { total, fetched, complete }`. |
| **Success condition** | Fetched issue keys equal the set shown in the SonarQube Cloud UI / raw API for the project; `complete=true` and `fetched===total`. |
| **Failure condition** | API error yields `SONAR_RETRIEVAL_FAILED` and never an empty success; partial retrieval sets `complete=false`. |
| **Test procedure** | Integration test comparing adapter output with a raw `curl` of the API; unit test with paginated fixture (3 pages) and a mid-page 500. |
| **Evidence required to mark verified** | Diff of issue key sets (empty); test output. |
| **Requires external validation** | Confirm whether to read MQR `impacts` or legacy `type/severity` fields for the project's mode (V-SQ-03). |

#### F09 — Issue Classification

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Chetan Kumar G · implemented |
| **Priority rationale** | Risk and prioritisation require a category. |
| **Dependencies** | F08 |
| **Expected behaviour** | Maps each `SonarIssue` to `MaintenanceIssue.category` (`bug\|vulnerability\|code_smell\|security_hotspot\|unknown`) using documented rules; original type/severity kept verbatim. |
| **Preconditions** | Issues retrieved. |
| **Input** | `SonarIssue[]`. |
| **Expected output** | `MaintenanceIssue[]` with `category`, `sourceType`, `sourceSeverity`, `classificationNote`. |
| **Success condition** | Each fixture issue maps per the rule table; `sourceType`/`sourceSeverity` equal input. |
| **Failure condition** | Missing type/severity yields `category: 'unknown'` with a note, never a guessed value. |
| **Test procedure** | Unit test table over representative fixtures (BUG/BLOCKER, VULNERABILITY/CRITICAL, CODE_SMELL/MINOR, missing fields). |
| **Evidence required to mark verified** | Test output. |

#### F10 — Risk Assessment

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Chetan Kumar G · implemented |
| **Priority rationale** | Safety: decides what may be repaired unattended. |
| **Dependencies** | F09, F03 |
| **Expected behaviour** | Scores risk with deterministic rules (category, severity, file path patterns, file size, test coverage presence, rule allow-list) and records an explanation; Planning agent may add an LLM note but cannot lower a rule-based `high`. |
| **Preconditions** | Classified issues and scan result. |
| **Input** | `MaintenanceIssue`, `ScanResult`, `RiskPolicy`. |
| **Expected output** | `RiskAssessment { level: 'low'\|'medium'\|'high'\|'unknown', repairable: boolean, factors[], explanation, assessedAt }`. |
| **Success condition** | Fixtures: low-risk code smell in a covered file is `repairable:true`; vulnerability or file matching `protectedPaths` is `high` and routed to `awaiting_human_review`. |
| **Failure condition** | Any `repairable:true` result without at least one recorded factor fails the test. |
| **Test procedure** | Table-driven unit test over low/high/insufficient-context fixtures. |
| **Evidence required to mark verified** | Test output. |

#### F11 — Issue Prioritisation

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Chetan Kumar G · implemented |
| **Priority rationale** | Orders the overnight queue within limits. |
| **Dependencies** | F10 |
| **Expected behaviour** | Sorts eligible issues by documented score: severityWeight*4 + riskInverse*3 + repairability*2 - estimatedEffortMinutes/30; ties by issue key. |
| **Preconditions** | Risk assessments exist. |
| **Input** | `MaintenanceIssue[]` with `RiskAssessment`. |
| **Expected output** | `PrioritisedIssue[] { issueId, score, rank, rationale, queue: 'executable'\|'review_only' }`. |
| **Success condition** | Known input set yields expected order; ineligible issues present with `queue:'review_only'`. |
| **Failure condition** | Ineligible issue in the executable queue, or missing rationale, fails. |
| **Test procedure** | Unit test with a 10-issue fixture and expected order. |
| **Evidence required to mark verified** | Test output. |

#### F12 — Repair Planning

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Chetan Kumar G · implemented |
| **Priority rationale** | Produces the task contract Omega executes. |
| **Dependencies** | F11, F03, F45 |
| **Expected behaviour** | Creates a `RepairPlan` and a `Task` per executable issue; `taskId` is deterministic (see INTEGRATION_MATRIX §6.2). |
| **Preconditions** | Prioritised issues. |
| **Input** | `PrioritisedIssue`, `MaintenanceIssue`, `ScanResult`. |
| **Expected output** | `RepairPlan { planId, taskId, issueId, objective, files[], contextSnippets[], constraints[], expectedOutcome, risk, verification: VerificationRequirements }`. |
| **Success condition** | All required fields present (zod-validated); two runs over the same issue produce the same `taskId`. |
| **Failure condition** | Missing file context yields task state `awaiting_human_review` with reason `INSUFFICIENT_CONTEXT`. |
| **Test procedure** | Unit test generating plans from fixture issues; schema validation; determinism check. |
| **Evidence required to mark verified** | Test output. |

#### F13 — Automated Code Repair

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Chetan Kumar G · implemented |
| **Priority rationale** | Core value; mandatory Tirion usage. |
| **Dependencies** | F12, F47-F53, F61 |
| **Expected behaviour** | `RepairService.execute(plan)` prepares the worktree and calls `TirionAdapter.run`, then records changed files from `git diff --name-only <baseSha>`. |
| **Preconditions** | Isolated worktree created (F61); Tirion authenticated. |
| **Input** | `RepairPlan`, `Workspace`. |
| **Expected output** | `RepairExecution { executionId, taskId, attempt, status, changedFiles[], tirion: TirionResult, startedAt, endedAt }`. |
| **Success condition** | Real run on the controlled demo repo produces a non-empty diff in the worktree; default branch HEAD SHA unchanged. |
| **Failure condition** | Tirion failure or empty diff gives status `failed` / `no_change`, never `succeeded`. |
| **Test procedure** | Live test `pnpm test:live:repair` against `fixtures/demo-target` repo with a seeded SonarQube issue; inspect `git -C <worktree> diff`. |
| **Evidence required to mark verified** | Saved diff, `RepairExecution` JSON, before/after default-branch SHA. |

#### F14 — Repair Verification

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Chetan Kumar G · implemented |
| **Priority rationale** | Confirms the target issue is gone, not just that the build passes. |
| **Dependencies** | F13, F57, F58 |
| **Expected behaviour** | After the M8 pipeline runs, queries SonarQube for the original rule at the same component on the repair branch/PR analysis and records `issueResolved: true\|false\|inconclusive`. |
| **Preconditions** | Analysis of the repair revision completed (F57). |
| **Input** | `RepairExecution`, `AnalysisResult`. |
| **Expected output** | `IssueResolutionCheck { issueId, taskId, revision, resolved: 'yes'\|'no'\|'inconclusive', evidence }`. |
| **Success condition** | Fixed fixture issue shows `yes` with evidence of the absent issue key/rule in the branch analysis. |
| **Failure condition** | Tirion success alone never sets `yes`; issue still present gives `no`; analysis missing gives `inconclusive`; both block acceptance (F59). |
| **Test procedure** | Unit tests with stubbed analysis (resolved, unresolved, missing) + one live check in the vertical slice. |
| **Evidence required to mark verified** | Test output + live check record. |
| **Requires external validation** | Depends on branch/PR analysis availability on the team's SonarQube Cloud plan (V-SQ-02). |

#### F15 — Repair History

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Chetan Kumar G · implemented |
| **Priority rationale** | Needed for reports and retries. |
| **Dependencies** | F63, F70 |
| **Expected behaviour** | Appends a `RepairAttemptRecord` per attempt through `StateStore.appendHistory`; never overwrites. |
| **Preconditions** | StateStore available. |
| **Input** | `RepairExecution`, `VerificationResult`. |
| **Expected output** | Records queryable by `runId` and `taskId`. |
| **Success condition** | After one failed and one successful attempt, `history.list({taskId})` returns 2 records with attempts 1 and 2. |
| **Failure condition** | Any record missing taskId/issueId/timestamps/status fails schema validation. |
| **Test procedure** | Integration test with real FileStateStore in a temp dir. |
| **Evidence required to mark verified** | Test output; `runs/<runId>/history.jsonl` sample. |

### M5 Dependency Monitoring

#### F31 — Dependency Detection

| Field | Specification |
|---|---|
| **Priority / owner / status** | P1 · Chetan Kumar G · implemented |
| **Priority rationale** | Basic dependency reporting is P1. |
| **Dependencies** | F03 |
| **Expected behaviour** | Parses `package.json` + `package-lock.json`/`pnpm-lock.yaml` (npm ecosystem only in hackathon scope). |
| **Preconditions** | Manifests found by F03. |
| **Input** | Manifest paths. |
| **Expected output** | `DependencyRecord[] { name, installedVersion\|null, declaredRange, manager, type: 'prod'\|'dev'\|'peer'\|'optional' }` + `coverage { parsed[], unsupported[], malformed[] }`. |
| **Success condition** | Fixture lists match `npm ls --json --depth=0`. |
| **Failure condition** | Malformed manifest listed in `coverage.malformed`; report states coverage is partial. |
| **Test procedure** | Unit test with fixtures. |
| **Evidence required to mark verified** | Test output. |

#### F32 — Outdated Package Detection

| Field | Specification |
|---|---|
| **Priority / owner / status** | P1 · Chetan Kumar G · implemented |
| **Priority rationale** | P1 reporting. |
| **Dependencies** | F31 |
| **Expected behaviour** | Runs `npm outdated --json` in the workspace (exit code 1 with JSON output is expected when outdated packages exist). |
| **Preconditions** | npm available; network. |
| **Input** | Workspace path. |
| **Expected output** | `OutdatedRecord[] { name, current, wanted, latest }` + `source: 'npm outdated'`. |
| **Success condition** | Fixture with a pinned old version reports it with correct current/latest. |
| **Failure condition** | Registry failure gives `DEP_REGISTRY_UNAVAILABLE`, not 'all current'. |
| **Test procedure** | Unit test with recorded JSON; live run on fixture. |
| **Evidence required to mark verified** | Test output. |

#### F33 — Vulnerability Detection

| Field | Specification |
|---|---|
| **Priority / owner / status** | P1 · Chetan Kumar G · implemented |
| **Priority rationale** | P1 reporting. |
| **Dependencies** | F31 |
| **Expected behaviour** | Runs `npm audit --json` and maps advisories. |
| **Preconditions** | Lockfile present. |
| **Input** | Workspace path. |
| **Expected output** | `VulnerabilityFinding[] { package, installedVersion, advisoryId\|url, severity }`. |
| **Success condition** | Fixture with a known vulnerable version produces its advisory. |
| **Failure condition** | Audit failure gives `DEP_AUDIT_UNAVAILABLE`. |
| **Test procedure** | Unit test with recorded JSON; live run. |
| **Evidence required to mark verified** | Test output. |

#### F34 — Compatibility Analysis

| Field | Specification |
|---|---|
| **Priority / owner / status** | P2 · Chetan Kumar G · planned |
| **Priority rationale** | Deferred. |
| **Dependencies** | F32 |
| **Expected behaviour** | Checks candidate version vs declared ranges and peerDependencies using `semver`. |
| **Preconditions** | Outdated records. |
| **Input** | Candidates. |
| **Expected output** | `CompatibilityFinding { name, candidate, verdict: 'compatible'\|'incompatible'\|'unknown', reasons[] }`. |
| **Success condition** | Range-satisfying, peer-conflicting and metadata-missing fixtures classified correctly. |
| **Failure condition** | Missing metadata yields `unknown`. |
| **Test procedure** | Unit test. |
| **Evidence required to mark verified** | Test output. |
| **Hackathon status** | Deferred (P2). Not implemented in the hackathon build; CLI/report must state it is unavailable. |

#### F35 — Dependency Update Planning

| Field | Specification |
|---|---|
| **Priority / owner / status** | P2 · Chetan Kumar G · planned |
| **Priority rationale** | Deferred. |
| **Dependencies** | F34, F33 |
| **Expected behaviour** | Creates `DependencyUpdatePlan` with deterministic id. |
| **Preconditions** | Compatibility findings. |
| **Input** | Findings. |
| **Expected output** | `DependencyUpdatePlan { planId, name, from, to, compatibility, vulns[], verification, eligibility }`. |
| **Success condition** | Safe/risky/incompatible fixtures yield executable/review/excluded. |
| **Failure condition** | Duplicate planIds fail. |
| **Test procedure** | Unit test. |
| **Evidence required to mark verified** | Test output. |
| **Hackathon status** | Deferred (P2). Not implemented in the hackathon build; CLI/report must state it is unavailable. |

#### F36 — Automated Dependency Updates

| Field | Specification |
|---|---|
| **Priority / owner / status** | P2 · Chetan Kumar G · planned |
| **Priority rationale** | Deferred. |
| **Dependencies** | F35, F61 |
| **Expected behaviour** | Runs `npm install <name>@<to>` in an isolated worktree. |
| **Preconditions** | Approved plan. |
| **Input** | Plan. |
| **Expected output** | `RepairExecution` with changed manifests/lockfiles. |
| **Success condition** | Disposable repo diff shows only package.json/lockfile changes. |
| **Failure condition** | Non-zero npm exit gives `failed`. |
| **Test procedure** | Live disposable repo test. |
| **Evidence required to mark verified** | Diff. |
| **Hackathon status** | Deferred (P2). Not implemented in the hackathon build; CLI/report must state it is unavailable. |

#### F37 — Regression Verification

| Field | Specification |
|---|---|
| **Priority / owner / status** | P2 · Chetan Kumar G · planned |
| **Priority rationale** | Deferred. |
| **Dependencies** | F36, F54-F56 |
| **Expected behaviour** | Runs M8 build/test pipeline bound to the update revision. |
| **Preconditions** | F36 revision. |
| **Input** | Revision. |
| **Expected output** | `VerificationResult`. |
| **Success condition** | Safe update passes; regressing update rejected. |
| **Failure condition** | Missing test command reported `unavailable`. |
| **Test procedure** | Live fixture. |
| **Evidence required to mark verified** | Test output. |
| **Hackathon status** | Deferred (P2). Not implemented in the hackathon build; CLI/report must state it is unavailable. |

#### F38 — Dependency Change Report

| Field | Specification |
|---|---|
| **Priority / owner / status** | P1 · Chetan Kumar G · implemented |
| **Priority rationale** | Report of detected items is P1; executed updates section empty until P2. |
| **Dependencies** | F31-F33, F84 |
| **Expected behaviour** | Adds a dependency section to the report model distinguishing detected vs executed. |
| **Preconditions** | Dependency data present. |
| **Input** | Records from F31-F37. |
| **Expected output** | `DependencyReportSection { detected[], executed[], failed[], skipped[], risks[] }`. |
| **Success condition** | Fixture run shows each record in the right list. |
| **Failure condition** | Failed/skipped omitted fails test. |
| **Test procedure** | Unit test. |
| **Evidence required to mark verified** | Test output. |

### M7 Tirion Integration

#### F47 — Tirion CLI Integration

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Chetan Kumar G · implemented |
| **Priority rationale** | Mandatory technology. |
| **Dependencies** | F89 |
| **Expected behaviour** | Detects `tirion` on PATH (`tirion --version`), checks provider (`tirion auth status --json`), then invokes headless: `tirion --prompt - --cd <worktree> --mode build --format result-json --prompt-permission-mode fail-on-ask --timeout <s> --result-file <path>` under Omega `SubagentSupervisor` (prompt text delivered on stdin). |
| **Preconditions** | Tirion installed; `tirion auth` configured. |
| **Input** | `TirionInvocation`. |
| **Expected output** | `TirionResult { exitCode, exitClassification?, outcomeStatus?, sessionId?, finalText?, usage?, stderrTail, resultFile }`. |
| **Success condition** | Real invocation in a temp worktree returns exit 0 and a parsed result-json. |
| **Failure condition** | Missing binary `TIRION_NOT_INSTALLED`; no provider `TIRION_AUTH_MISSING`; exit 2 `TIRION_BAD_INVOCATION`; distinct codes. |
| **Test procedure** | Live test `tests/live/tirion.live.test.ts` (`NG_IT_TIRION=1`); unit tests with PATH emptied and a fake binary. |
| **Evidence required to mark verified** | Test output, saved result-json. |
| **Requires external validation** | Confirm `--mode build` + `--access` default allows file writes inside `--cd` headlessly (V-TI-01). |

#### F48 — Prompt Generation

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Chetan Kumar G · implemented |
| **Priority rationale** | Quality of repair depends on it. |
| **Dependencies** | F12 |
| **Expected behaviour** | `PromptBuilder.build(plan)` renders a versioned template (`prompts/repair.v1.md`) with issue, rule, file/line, snippets, constraints, done-criteria. |
| **Preconditions** | RepairPlan. |
| **Input** | `RepairPlan`. |
| **Expected output** | `RepairPrompt { promptId, taskId, templateVersion, text, sha256 }` saved to `runs/<runId>/prompts/<taskId>-<attempt>.md`. |
| **Success condition** | Prompt for each issue category contains all required sections and the literal constraint lines (no branch switching, no commits, only listed files). |
| **Failure condition** | Missing section fails a snapshot/regex test. |
| **Test procedure** | Unit snapshot test per category. |
| **Evidence required to mark verified** | Test output, sample prompt file. |

#### F49 — Code Modification

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Chetan Kumar G · implemented |
| **Priority rationale** | Mandatory Tirion doing real work. |
| **Dependencies** | F47, F61 |
| **Expected behaviour** | After Tirion exits, computes `git diff --name-only` and `git status --porcelain` inside the worktree; verifies every path is within the worktree and not in `protectedPaths`. |
| **Preconditions** | Worktree on repair branch. |
| **Input** | Worktree path, base SHA. |
| **Expected output** | `ChangeSet { files[{ path, status }], diffStat, patchPath }`. |
| **Success condition** | Real repair produces non-empty ChangeSet; main checkout `git status` clean. |
| **Failure condition** | Empty diff gives `no_change`; change outside allowed files gives `CHANGE_OUT_OF_SCOPE` and rejection. |
| **Test procedure** | Live test + unit test with crafted diffs. |
| **Evidence required to mark verified** | Saved patch, test output. |

#### F50 — Context Provisioning

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Chetan Kumar G · implemented |
| **Priority rationale** | Bounded, secret-free context. |
| **Dependencies** | F48, F03 |
| **Expected behaviour** | Collects file snippets (+/- 40 lines around issue line, max 400 lines total), rule description (`api/rules/show`), and embeds them in the prompt text; runs `Redactor` over all text. |
| **Preconditions** | Plan with file refs. |
| **Input** | `RepairPlan`. |
| **Expected output** | `RepairContext { taskId, parts[], bytes, redactions }`. |
| **Success condition** | Context for fixture task contains the issue line and rule text, size within limits. |
| **Failure condition** | Fixture with a fake token string in source has it replaced by `[REDACTED]`; missing file sets `INSUFFICIENT_CONTEXT`. |
| **Test procedure** | Unit test. |
| **Evidence required to mark verified** | Test output. |

#### F51 — Repair Execution Tracking

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Chetan Kumar G · implemented |
| **Priority rationale** | Traceability and recovery of Tirion runs. |
| **Dependencies** | F47, F63 |
| **Expected behaviour** | Persists `TirionExecutionRecord` at start (status `running`) and end; uses Omega `FileSubagentSessionStore` session id + NightGuard `executionId`. |
| **Preconditions** | StateStore. |
| **Input** | Invocation. |
| **Expected output** | `TirionExecutionRecord { executionId, taskId, runId, attempt, omegaSessionId?, startedAt, endedAt?, status: 'running'\|'succeeded'\|'failed'\|'timed_out'\|'cancelled'\|'interrupted' }`. |
| **Success condition** | Success, failure, timeout (`--timeout 5` + slow prompt) and kill cases recorded with correct status. |
| **Failure condition** | Timed out or interrupted never `succeeded`. |
| **Test procedure** | Unit test with fake binary; live timeout test. |
| **Evidence required to mark verified** | Test output. |

#### F52 — Repair Output Collection

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Chetan Kumar G · implemented |
| **Priority rationale** | Evidence for reports. |
| **Dependencies** | F51 |
| **Expected behaviour** | Parses `--result-file` JSON, captures stderr tail (last 200 lines, redacted), links ChangeSet. |
| **Preconditions** | Execution finished. |
| **Input** | Result file, stderr. |
| **Expected output** | `TirionResult` stored in execution record. |
| **Success condition** | Collected `finalText`/`session_id` equal the raw result file. |
| **Failure condition** | Missing/malformed result file gives `outputStatus:'unavailable'`, nothing synthesised. |
| **Test procedure** | Unit test with malformed file; live comparison. |
| **Evidence required to mark verified** | Test output. |

#### F53 — Error Handling

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Chetan Kumar G · implemented |
| **Priority rationale** | Safety of the repair stage. |
| **Dependencies** | F47-F52 |
| **Expected behaviour** | Maps exit codes: 0 ok, 1 `TIRION_FAILED` (or `TIRION_PERMISSION_DENIED` when classification `permission_fail`), 2 `TIRION_BAD_INVOCATION` (non-retryable), 3 `TIRION_UNKNOWN_SESSION`, 75 `TIRION_CONNECTION_LOST` (retryable), 130/143 `TIRION_INTERRUPTED`/`TIRION_TIMEOUT`. |
| **Preconditions** | — |
| **Input** | `TirionResult`. |
| **Expected output** | `NightGuardError` + next task state. |
| **Success condition** | Each code maps to the documented error and task state (`retry_pending`, `failed`, `interrupted`, `awaiting_human_review`). |
| **Failure condition** | Any failure code leading to `accepted` fails test. |
| **Test procedure** | Table-driven unit test with fake binary emitting each exit code. |
| **Evidence required to mark verified** | Test output. |


## 10. Integration procedure

1. Phase 0: merge `src/contracts/maintenance.ts`, `repair.ts`; stub services.
2. Phase 1 spikes V-SQ-01, V-SQ-03, V-TI-01..03; create demo-target repo with seeded real code smells (≥ 40 for the six-hour run, written during the hackathon, analysed by SonarQube Cloud).
3. Implement `SonarClient` + `IssueService` → live test.
4. Implement classifier, risk, prioritiser, planner → unit tests; expose planner tools to Prasannaa.
5. Implement `PromptBuilder`, `ContextProvider`, `TirionAdapter`, `RepairService` → fake-tirion tests → live Tirion test.
6. IC-2 with Prasannaa and Deeraj; then X-02, X-05.
7. After IC-4: dependency P1 items.
