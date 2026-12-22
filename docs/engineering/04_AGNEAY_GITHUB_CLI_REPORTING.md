# 04 — Agneay B Nair: Repository/GitHub Integration, CLI, Logging and Reporting

> **NightGuard AI** — Autonomous Overnight Software Maintenance Platform · *Your repository sleeps. NightGuard works.*
> Shared contract: [INTEGRATION_MATRIX.md](INTEGRATION_MATRIX.md) (authoritative).

| | |
|---|---|
| Developer | **Agneay B Nair** |
| Primary functions | F01–F06 (M1 Repository Management), F16–F23 (M3 Pull Request Monitoring and Repair), F79–F87 (M11 Execution Logging and Morning Reports), F88–F95 (M12 CLI and Developer Experience) |
| Priority | F01–F04, F06, F79–F95 P0 · F05, F16–F19, F23 P1 · F20–F22 P2 (deferred) |
| Status | all `planned` |

---

## 1. Source directories

```
src/repository/
  git.ts                    # the ONLY git CLI wrapper (execa 'git' argv); used by Deeraj's WorkspaceManager
  RepositoryAdapter.ts      # F01
  RepositoryScanner.ts      # F03 (fast-glob + ignore)
  BranchDetector.ts         # F04
  HealthAnalyzer.ts         # F05
src/integrations/github/
  GitHubAdapter.ts          # F02 + PR/check endpoints (@octokit/rest + throttling + retry)
src/pr-monitoring/
  PrMonitor.ts  FailureAnalyzer.ts  Diagnoser.ts  PrSummary.ts    # F16–F19, F23 (F20–F22 deferred)
src/config/
  ConfigLoader.ts  schema.ts  defaults.ts                         # F06, F89
src/logging/
  Logger.ts  Redactor.ts  EventLogSink.ts  humanFormat.ts         # F79–F82
src/reporting/
  ReportBuilder.ts  TaskSummary.ts  renderMarkdown.ts  renderHtml.ts  renderJson.ts   # F83–F87
src/cli/
  index.ts (commander)  commands/{init,doctor,run,status,logs,resume,report,stop,config}.ts  exitCodes.ts
schemas/nightguard.config.schema.json  schemas/morning-report.schema.json (generated)
scripts/validate-logs.ts  scripts/compare-report.ts
tests/repository/**, tests/github/**, tests/cli/**, tests/reporting/**, tests/logging/**
```

---

## 2. Repository integration (F01–F06)

```ts
export interface RepositoryAdapter { connect(path: string): Promise<Result<RepositoryContext>>; getContext(): RepositoryContext; }
export interface RepositoryScanner { scan(ctx: RepositoryContext, opts: { exclude: string[]; maxFiles?: number }): Promise<ScanResult>; }
export interface BranchDetector { detect(ctx: RepositoryContext): Promise<Result<BranchInfo>>; }
export interface HealthAnalyzer { analyze(scan: ScanResult, branches: BranchInfo, sonar?: { total: number; byType: Record<string, number> }): RepositoryHealth; }
export interface Git {
  run(cwd: string, args: string[], opts?: { timeoutSec?: number }): Promise<CommandResult & { stdout: string }>;
  // helpers: revParse, statusPorcelain, currentBranch, listBranches, worktreeAdd, worktreeRemove, push, diffNameStatus
}
```

- `connect`: `git -C <path> rev-parse --show-toplevel --git-dir`; ENOENT path ⇒ `REPO_NOT_FOUND`; exit 128 ⇒ `REPO_NOT_GIT`. Read-only commands only.
- `scan`: `fast-glob` with `ignore` rules = defaults + config + `.gitignore`; `EACCES` recorded in `warnings`; manifests per INTEGRATION_MATRIX §7.2; `detectedCommands` from `package.json` `scripts.build`/`scripts.test` (as `npm run build` / `npm test`).
- `detect`: default branch from `GitHubRepository.defaultBranch`, else `git symbolic-ref refs/remotes/origin/HEAD`, else `repository.defaultBranchOverride`, else `BRANCH_UNKNOWN`.
- Config (F06): `nightguard.config.json` sections `repository` and `workflows` validated by zod; unknown keys rejected (`.strict()`).

## 3. GitHub integration (F02, F16–F23; used by F62)

```ts
export interface GitHubAdapter {
  getRepository(ctx: RepositoryContext): Promise<Result<GitHubRepository>>;                 // GET /repos/{o}/{r}
  checkPushPermission(): Promise<Result<{ push: boolean }>>;                                // repo.permissions.push (PAT)
  findPullRequestByHead(branch: string): Promise<Result<PullRequestRecord | null>>;         // GET /pulls?head=owner:branch&state=all
  createPullRequest(input: { head: string; base: string; title: string; body: string; draft: boolean }): Promise<Result<PullRequestRef>>; // POST /pulls
  closePullRequest(number: number): Promise<Result<void>>;                                  // PATCH /pulls/{n} state=closed (only NightGuard drafts)
  listPullRequests(q: { state: 'open' | 'closed' | 'all'; since?: ISODateTime }): Promise<Result<PullRequestRecord[]>>; // F16
  getChecks(ref: string): Promise<Result<CheckResult[]>>;                                   // GET /commits/{ref}/check-runs (F17)
  getJobLog(jobId: number): Promise<Result<string>>;                                        // GET /actions/jobs/{id}/logs (F18)
}
```

- Auth: `new Octokit({ auth: process.env.GITHUB_TOKEN, userAgent: 'nightguard-ai' })`, plugins throttling (retry once on primary/secondary rate limit) and retry (5xx).
- Remote parsing: `https://github.com/o/r(.git)` and `git@github.com:o/r(.git)`; else `GITHUB_NO_REMOTE`.
- Error mapping: 401 `GITHUB_AUTH_FAILED`, 403 `GITHUB_FORBIDDEN` (or `GITHUB_RATE_LIMITED` when `x-ratelimit-remaining: 0`), 404 `GITHUB_NOT_FOUND`, 5xx/network `GITHUB_UNAVAILABLE`.
- `closePullRequest` refuses PRs whose head does not start with `nightguard/`.
- Check-run mapping (F17): `status !== 'completed'` → `pending`; conclusion `success|neutral` → `success`; `failure|timed_out|action_required` → `failure`; `cancelled` → `cancelled`; `skipped` → `skipped`; other → `unknown`.
- PR monitoring (F16): snapshot stored in `runs/<runId>/pr-snapshot.json`; diff by `number` and `updated_at`.
- F20–F22 are **deferred (P2)**; CLI `--workflows pr_monitoring` performs F16–F19 and F23 only; the report section `pr_repairs` shows `not_attempted`.

## 4. CLI specification (F88–F95)

Binary `nightguard` (package `bin`), built with `commander`. Global options: `--config <path>` (default `./nightguard.config.json`), `--runs-dir <dir>`, `--json` (machine output), `--log-level <lvl>`, `--no-color`.

### 4.1 Exit codes (all commands)

| Code | Meaning |
|---|---|
| 0 | success |
| 1 | operation failed (runtime error, report write failure, a verified repair without a pull request (C23), a failed side workflow (C28)) |
| 2 | usage error / unsupported option (incl. deferred features) |
| 3 | configuration or prerequisite failure (doctor fail, missing config, init conflict) |
| 4 | run not found / no such logs |
| 5 | state corrupt / incompatible / recovery unsafe |
| 6 | run locked (another active run for this repository) |
| 130 | forced to end by a second SIGINT/SIGTERM; the first one stops the run in order and is 0 (F77, agreed on issue #6). `logs --follow` ends with 130 |

### 4.2 Commands

| Command | Purpose | Options | Required config | Output |
|---|---|---|---|---|
| `nightguard init` | create config scaffold | `--repo <path>`, `--force`, `--yes` | none | lists created files: `nightguard.config.json`, `.env.example`, `.gitignore` lines (`.nightguard/`, `.env`); exit 3 if config exists and no `--force` |
| `nightguard doctor` | validate environment with **live** calls | `--only <checkId,...>`, `--json` | config | table of checks `node`, `git`, `config`, `repo`, `github.auth`, `github.push`, `sonar.auth`, `sonar.project`, `sonar.scanner`, `omega.package`, `omega.model`, `tirion.binary`, `tirion.auth` each `pass|fail|warn|not_configured`; exit 3 if any required `fail` |
| `nightguard run` | start a session | `--unattended`, `--detach`, `--max-tasks <n>`, `--max-duration <min>`, `--workflows <list>`, `--dry-run`, `--start-at <iso>`, `--cron <expr>` (P2 → exit 2) | config + doctor pass | `Run ng-… started` (+ log path); `--json`: `{ runId, pid, logPath }` |
| `nightguard status` | show run progress | `--run-id <id>` (default latest), `--history`, `--json`, `--watch` | runs dir | run state, heartbeat age (stale flag), task counts by state, active tasks, agents, last error |
| `nightguard logs` | read run logs | `--run-id`, `--follow`, `--level <lvl>`, `--task <taskId>`, `--agent <id>`, `--since <iso>`, `--json` (raw events) | runs dir | `night-shift.log` lines or filtered events |
| `nightguard resume` | recover an interrupted run | `--run-id <id>` (required), `--dry-run` (print RecoveryRecord only), `--detach` | runs dir + config | recovery summary then continues |
| `nightguard report` | generate/retrieve report | `--run-id`, `--format md|json|html|all` (default all), `--out <dir>` (default `runs/<id>/`), `--open` | runs dir | written file paths |
| `nightguard stop` | request graceful shutdown | `--run-id` | runs dir | writes `runs/<id>/STOP`, waits ≤ 60 s for `session.stopped` |
| `nightguard config show` | effective config (masked secrets) | `--json` | config | merged config with secrets as `ghp_****abcd` |

Examples:
```bash
nightguard init --repo ../demo-target
nightguard doctor
nightguard run --unattended --detach --max-duration 420
nightguard status --watch
nightguard logs --follow --level info
nightguard resume --run-id ng-20261222-013005-a1b2c3
nightguard report --format all --open
```

### 4.3 Configuration (F89)

Precedence CLI > env > file > defaults (INTEGRATION_MATRIX §11). Secrets only from env; `ConfigLoader` scans file values for secret patterns ⇒ `CONFIG_SECRET_IN_FILE`. `dotenv` loads `.env` if present. Errors list JSON path + expected type + example.

## 5. Logging (F79–F82)

- `Logger` = pino child loggers; JSON records (`LogRecord`, INTEGRATION_MATRIX §7.9) to `runs/<runId>/nightguard.jsonl`; `EventLogSink` subscribes to `EventBus` and writes human lines to `runs/<runId>/night-shift.log`:
  `2026-12-22T01:30:05.123Z [INFO] [run ng-…] [agent=planner] [task=t-…] task.assigned stage=plan`
- Run-scoped loggers require `runId` at construction (throws otherwise). Timestamps always UTC `Z`.
- Rotation: when `night-shift.log` exceeds `logging.maxLogFileMB` (default 50), rename to `night-shift.<n>.log` and continue; `events.jsonl` is never rotated during a run (recovery needs it whole).
- `Redactor.redact(text)`: replaces exact values of `GITHUB_TOKEN`, `SONAR_TOKEN`, provider keys, plus regexes `gh[pousr]_[A-Za-z0-9]{20,}`, `github_pat_[A-Za-z0-9_]{20,}`, `sq[pua]_[A-Za-z0-9]{20,}`, `sk-[A-Za-z0-9-_]{20,}`, `Bearer\s+\S+` with `[REDACTED]`. Applied in Logger serializers, EventBus emit, report rendering, and by Chetan's ContextProvider.
- `reportError(err)` helper: every `catch` that does not rethrow must call it (lint rule `no-restricted-syntax` on empty catch).

## 6. Reporting (F83–F87)

`ReportBuilder.build(runId)` reads only `state.json`, `history.jsonl`, `events.jsonl`, `checkpoints/`, Sonar main-branch gate (optional live call at report time, marked with `retrievedAt`). Produces `MorningReport` (INTEGRATION_MATRIX §7.10). Signatures (C13): `build(runId): Promise<Result<MorningReport>>`, `renderAll(report, narrative?): Promise<Result<string[]>>`. Renderers:

- **Markdown** `report.md`: Summary · Repository · Issues · Repairs table · Pull requests · Verification · Agents · Recoveries · Failures & human actions · Pending · Data availability.
- **JSON** `report.json`: validated with ajv against `schemas/morning-report.schema.json`.
- **HTML** `report.html`: single file, inline CSS, no external requests, no JavaScript required; same sections; status chips coloured by outcome; every interpolated value passed through `escapeHtml`. Sections with `dataStatus !== 'available'` render "Unavailable — <reason>".

`scripts/compare-report.ts <runDir>` recomputes all counts from raw files and diffs against `report.json` (X-12).

Report section → data source:

| Section | Source |
|---|---|
| summary counts, taskSummary | `state.json` tasks |
| repair attempts | `history.jsonl` |
| verification per task | persisted `VerificationResult` (stage outputs) |
| PRs | `task.pullRequest` + `pr.*` events |
| agents | `agent.*` events |
| recoveries | `state.session.resumedFrom` + `recovery.*` events + RecoveryRecords |
| outcomes / failures | every task + every `*.failed` event |
| quality gate (main) | live `SonarClient.getQualityGate({ branch: default })` or `unavailable` |

## 7. Public interface

`RepositoryAdapter`, `RepositoryScanner`, `BranchDetector`, `HealthAnalyzer`, `Git`, `GitHubAdapter`, `PrMonitor`, `ConfigLoader`, `NightGuardConfig`, `Logger`, `Redactor`, `EventLogSink`, `ReportBuilder`, `ReportRenderer`, CLI `main(argv)`.

## 8. Dependencies on other developers

| Need | From | Interface |
|---|---|---|
| Engine start/resume/stop, session, status | Prasannaa | `WorkflowEngine`, `SessionManager`, `ShutdownController`, `AgentStatusTracker` |
| State, history, events, recovery | Deeraj | `StateStore`, `RecoveryService` |
| Doctor checks for Sonar/Tirion | Chetan | `SonarClient.validateAuth/getProject`, `TirionAdapter.preflight` |
| Doctor Omega check | Prasannaa | `OmegaRuntimeFactory.probe()` |

## 9. Tests

| Test | Type | Covers |
|---|---|---|
| connect fixtures (valid, missing path, non-git) | unit | F01 |
| GitHub live: metadata, bad token, removed remote; token grep | live `NG_IT_GITHUB=1` | F02 |
| scan fixture with excludes + unreadable dir | unit | F03 |
| branch fixtures (multi, detached, no remote) | unit | F04 |
| health: sonar on/off | unit | F05 |
| config: valid/missing/malformed/unknown/unsafe/secret-in-file/precedence | unit | F06, F89 |
| PR lifecycle script; check-run commits; failing workflow log marker | live | F16–F18 |
| diagnosis from recorded logs (stub LLM) | unit | F19 |
| PR summary fixtures | unit | F23 |
| log validator on real run; logger without runId throws | unit + live | F79 |
| agent lifecycle in live slice log | live | F80 |
| error log fields + redaction | unit | F81 |
| recovery sequence in pull-the-plug log | live | F82 |
| task summary disjointness | unit | F83 |
| report from fixture run dir; compare-report on real run | unit + live | F84, F87 |
| HTML escaping (`<script>` in message) + file:// open | unit + manual | F85 |
| JSON schema validation | unit | F86 |
| CLI via `execa('node', ['dist/cli.js', …])` in temp dirs for every command, every exit code | CLI | F88–F95 |

## 10. Function acceptance specifications

Each block below is the binding acceptance specification for one function you own (31 functions). A function moves to `verified` only after its test procedure has actually been executed and the evidence is stored under `docs/evidence/<ID>/` or linked to a CI run. Mock-only tests never verify a real external integration. Owner, priority and status are mirrored in the INTEGRATION_MATRIX §13 table.

### M1 Repository Management

#### F01 — Repository Connection

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Every workflow needs a resolved repository root. |
| **Dependencies** | F89 |
| **Expected behaviour** | Resolves a supplied path to a Git repository root and builds a `RepositoryContext`; refuses non-Git paths without touching files. |
| **Preconditions** | Git >= 2.30 on PATH; `repository.path` configured or passed via `--repo`. |
| **Input** | Filesystem path (string). |
| **Expected output** | `RepositoryContext { repositoryId, rootPath, gitDir, remotes[], connectedAt }` or `NightGuardError` code `REPO_NOT_FOUND` / `REPO_NOT_GIT`. |
| **Success condition** | `git rev-parse --show-toplevel` result equals `rootPath`; context retrievable by downstream modules via `RepositoryAdapter.getContext()`. |
| **Failure condition** | Invalid path or non-Git directory returns the typed error; `git status --porcelain` output in the target is byte-identical before and after. |
| **Test procedure** | Vitest `tests/repository/connection.test.ts` against three fixtures created in a temp dir: (a) `git init` repo with one commit, (b) non-existent path, (c) plain directory. Snapshot `git status --porcelain` and file mtimes before/after. |
| **Evidence required to mark verified** | Passing test output + CI log; for (b) and (c) the error code and message in the test assertion. |

#### F02 — GitHub Integration

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Required for PR generation (F62), the P0 output channel. |
| **Dependencies** | F01, F89 |
| **Expected behaviour** | Maps the `origin` remote to `owner/repo`, authenticates with the configured token and retrieves metadata via `GET /repos/{owner}/{repo}`. |
| **Preconditions** | `GITHUB_TOKEN` (fine-grained PAT) set; remote URL points to github.com. |
| **Input** | `RepositoryContext`, token from env. |
| **Expected output** | `GitHubRepository { owner, name, fullName, defaultBranch, private, htmlUrl, permissions? }`. |
| **Success condition** | Metadata matches `gh api repos/{owner}/{repo}` output for owner, name, default_branch. |
| **Failure condition** | Distinct error codes: `GITHUB_AUTH_FAILED` (401), `GITHUB_FORBIDDEN` (403), `GITHUB_NOT_FOUND` (404), `GITHUB_NO_REMOTE`, `GITHUB_RATE_LIMITED`; token string never present in any log line. |
| **Test procedure** | Integration test `tests/integration/github.int.test.ts` (skipped unless `NG_IT_GITHUB=1`) against the team's public test repo; second run with an invalid token; third with remote removed. Grep `runs/` output for the token prefix. |
| **Evidence required to mark verified** | Recorded test output, `grep -c` result of 0 for the token, captured error codes. |

#### F03 — Repository Scanning

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Provides file inventory, project type and build/test command detection used by planning and verification. |
| **Dependencies** | F01, F06 |
| **Expected behaviour** | Walks the repository honouring default and configured excludes, detects manifests (package.json, tsconfig.json, pom.xml, pyproject.toml, go.mod, sonar-project.properties) and source files. |
| **Preconditions** | Valid `RepositoryContext`. |
| **Input** | `RepositoryContext`, `ScanOptions { exclude[], maxFiles }`. |
| **Expected output** | `ScanResult { rootPath, scannedAt, files[], manifests[], projectTypes[], warnings[], truncated }`. |
| **Success condition** | Fixture scan lists every expected source file and manifest; no path under `.git`, `node_modules`, `dist`, `build`, `coverage` or a configured exclude appears. |
| **Failure condition** | Unreadable directory appears in `warnings[]` with code `SCAN_UNREADABLE`; scan does not throw. |
| **Test procedure** | Unit test with fixture tree `tests/fixtures/scan-repo` plus a directory with permissions removed (`chmod 000`, skipped on Windows with a logged reason). |
| **Evidence required to mark verified** | Test output; JSON snapshot of `ScanResult` committed as fixture expectation. |

#### F04 — Branch Detection

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Branch isolation (F61) and protected-branch safety depend on it. |
| **Dependencies** | F01, F02 |
| **Expected behaviour** | Reports current branch, default branch (GitHub metadata, else `origin/HEAD`), local branches, detached HEAD, and marks protected vs `nightguard/*` repair branches. |
| **Preconditions** | Valid `RepositoryContext`. |
| **Input** | `RepositoryContext`, optional `GitHubRepository`. |
| **Expected output** | `BranchInfo { current: string\|null, detached, defaultBranch, protectedBranches[], localBranches[], repairBranches[], source }`. |
| **Success condition** | Values match `git branch --show-current`, `git symbolic-ref refs/remotes/origin/HEAD` and `git branch --list` on fixtures. |
| **Failure condition** | If the default branch cannot be determined, returns `BRANCH_UNKNOWN` and `RepairWorkflow` refuses to start repairs (asserted). |
| **Test procedure** | Unit tests on fixtures: multi-branch repo, detached HEAD (`git checkout --detach`), repo without remote. |
| **Evidence required to mark verified** | Test output including the refusal assertion. |

#### F05 — Repository Health Analysis

| Field | Specification |
|---|---|
| **Priority / owner / status** | P1 · Agneay B Nair · planned |
| **Priority rationale** | Informative only; not on the critical repair path. |
| **Dependencies** | F03, F04, F07, F08 |
| **Expected behaviour** | Produces a health summary of evidence items, each with a source and a `measured\|unavailable` flag; no synthetic score. |
| **Preconditions** | Scan done; SonarQube optionally configured. |
| **Input** | `ScanResult`, `BranchInfo`, optional `SonarProjectSummary`. |
| **Expected output** | `RepositoryHealth { generatedAt, items[{ metric, value\|null, status: 'measured'\|'unavailable'\|'not_configured', source }] }`. |
| **Success condition** | With SonarQube configured, issue counts equal `api/issues/search` totals; without it, those items are `not_configured`. |
| **Failure condition** | Any item reported `measured` without a `source`, or an overall 'healthy' claim, fails the test. |
| **Test procedure** | Unit test with stubbed Sonar client (known counts) and with Sonar disabled. |
| **Evidence required to mark verified** | Test output and the rendered health section of a real report. |

#### F06 — Repository Configuration

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Limits and workflow toggles gate every unattended action. |
| **Dependencies** | F89 |
| **Expected behaviour** | Loads the `repository` and `workflows` sections of `nightguard.config.json`, validates with the shared zod schema, applies documented defaults. |
| **Preconditions** | Config file present or defaults acceptable. |
| **Input** | Config file path. |
| **Expected output** | Typed `RepositoryConfig` / `WorkflowToggles` / `ExecutionLimits`. |
| **Success condition** | Valid file parses; omitted optional keys equal documented defaults (asserted against the defaults table). |
| **Failure condition** | Malformed JSON, wrong types, unknown keys or unsafe combos (e.g. `allowPushToDefaultBranch: true`, which is not a supported key) rejected with `CONFIG_INVALID` naming the JSON path. |
| **Test procedure** | Unit tests: valid, missing optional, malformed JSON, wrong type, unknown key, attempted unsafe key. |
| **Evidence required to mark verified** | Test output with the error messages. |

### M3 Pull Request Monitoring and Repair

#### F16 — PR Monitoring

| Field | Specification |
|---|---|
| **Priority / owner / status** | P1 · Agneay B Nair · planned |
| **Priority rationale** | Secondary workflow after P0 slice. |
| **Dependencies** | F02 |
| **Expected behaviour** | Polls `GET /repos/{o}/{r}/pulls?state=all&sort=updated` and diffs against the previous snapshot to emit opened/updated/closed events. |
| **Preconditions** | F02 works; token has Pull requests: read. |
| **Input** | `GitHubRepository`, previous `PrSnapshot`. |
| **Expected output** | `PullRequestRecord[]` + `PrChangeEvent[]`. |
| **Success condition** | Against the test repo, a PR opened, pushed and closed during the session yields exactly those three events. |
| **Failure condition** | API error yields `GITHUB_UNAVAILABLE` and no 'zero PRs' snapshot is persisted. |
| **Test procedure** | Integration test with scripted PR lifecycle via `gh`; unit test for diffing and error path. |
| **Evidence required to mark verified** | Test output, event log excerpt. |

#### F17 — CI Failure Detection

| Field | Specification |
|---|---|
| **Priority / owner / status** | P1 · Agneay B Nair · planned |
| **Priority rationale** | Needed for PR repair workflow. |
| **Dependencies** | F16 |
| **Expected behaviour** | Retrieves check runs via `GET /repos/{o}/{r}/commits/{ref}/check-runs` and maps `status`/`conclusion`. |
| **Preconditions** | Token has Checks: read (and Actions: read for logs). |
| **Input** | Commit SHA. |
| **Expected output** | `CheckResult[] { name, status: 'success'\|'failure'\|'cancelled'\|'pending'\|'skipped'\|'unknown', detailsUrl, checkRunId }`. |
| **Success condition** | Matches GitHub UI for commits with success, failure and in-progress checks. |
| **Failure condition** | 403 yields `GITHUB_FORBIDDEN` with hint 'Checks: read'; never mapped to success. |
| **Test procedure** | Integration test on three prepared commits in the test repo. |
| **Evidence required to mark verified** | Test output. |

#### F18 — Failure Analysis

| Field | Specification |
|---|---|
| **Priority / owner / status** | P1 · Agneay B Nair · planned |
| **Priority rationale** | Input to diagnosis. |
| **Dependencies** | F17 |
| **Expected behaviour** | For failed checks, downloads job logs (`GET /repos/{o}/{r}/actions/jobs/{job_id}/logs`) and extracts the failing step and the last 200 lines. |
| **Preconditions** | Actions: read permission. |
| **Input** | `CheckResult` (failed). |
| **Expected output** | `FailureAnalysis { prNumber?, sha, check, failingStep?, logExcerpt, retrieval: 'complete'\|'unavailable' }`. |
| **Success condition** | For the deliberately failing workflow, `logExcerpt` contains the known error string. |
| **Failure condition** | Log retrieval failure gives `retrieval:'unavailable'`, distinct from a test failure. |
| **Test procedure** | Integration test on a workflow that runs `exit 1` after printing a marker. |
| **Evidence required to mark verified** | Test output with marker match. |

#### F19 — Error Diagnosis

| Field | Specification |
|---|---|
| **Priority / owner / status** | P1 · Agneay B Nair · planned |
| **Priority rationale** | Basic diagnosis is P1; deep diagnosis P2. |
| **Dependencies** | F18, F39 |
| **Expected behaviour** | Planning agent (Omega `runAgent` with structured output) produces a diagnosis referencing log lines; deterministic pre-parser extracts error signatures. |
| **Preconditions** | F18 analysis available; LLM provider configured. |
| **Input** | `FailureAnalysis`. |
| **Expected output** | `Diagnosis { observedError, evidenceRefs[], hypotheses[{ text, confidence }], confirmedCause: string\|null }`. |
| **Success condition** | For known fixture logs, `observedError` quotes the real error line and every hypothesis has evidenceRefs. |
| **Failure condition** | `confirmedCause` set without evidenceRefs fails validation. |
| **Test procedure** | Unit test with recorded logs (LLM stubbed) + one live run. |
| **Evidence required to mark verified** | Test output. |

#### F20 — Automated PR Repair

| Field | Specification |
|---|---|
| **Priority / owner / status** | P2 · Agneay B Nair · planned |
| **Priority rationale** | Requires P0 repair stack and P1 diagnosis. |
| **Dependencies** | F19, F13, F61 |
| **Expected behaviour** | Builds a `RepairPlan` of kind `pr_failure` and reuses the M2/M7 repair pipeline in a worktree based on the PR head. |
| **Preconditions** | F19 diagnosis; repair stack working. |
| **Input** | `Diagnosis`, PR head ref. |
| **Expected output** | `RepairExecution` on branch `nightguard/<runId>/pr-<n>-fix`. |
| **Success condition** | Controlled failing PR gets a fix branch whose diff touches the failing file; PR branch unchanged. |
| **Failure condition** | Unsafe or failed repairs rejected and recorded. |
| **Test procedure** | Live test on a controlled PR. |
| **Evidence required to mark verified** | Diff and branch list. |
| **Hackathon status** | Deferred (P2). Not implemented in the hackathon build; CLI/report must state it is unavailable. |

#### F21 — Revalidation

| Field | Specification |
|---|---|
| **Priority / owner / status** | P2 · Agneay B Nair · planned |
| **Priority rationale** | Follows F20. |
| **Dependencies** | F20, F54-F58 |
| **Expected behaviour** | Runs the M8 pipeline against the new revision; results keyed by new SHA. |
| **Preconditions** | F20 produced a revision. |
| **Input** | Revision SHA. |
| **Expected output** | `VerificationResult` for the new SHA. |
| **Success condition** | Fix that works passes; fix that does not is rejected. |
| **Failure condition** | Reusing a result whose `revision` differs from the repaired SHA fails an assertion. |
| **Test procedure** | Unit test on revision binding + live controlled PR. |
| **Evidence required to mark verified** | Test output. |
| **Hackathon status** | Deferred (P2). Not implemented in the hackathon build; CLI/report must state it is unavailable. |

#### F22 — PR Update

| Field | Specification |
|---|---|
| **Priority / owner / status** | P2 · Agneay B Nair · planned |
| **Priority rationale** | Writes to other people's branches; highest care. |
| **Dependencies** | F21 |
| **Expected behaviour** | Opens a PR from the fix branch into the PR's head branch (no direct push, no force-push); records PR URL. |
| **Preconditions** | F21 accepted; token Contents: write, Pull requests: write. |
| **Input** | Accepted `VerificationResult`. |
| **Expected output** | `PullRequestRef`. |
| **Success condition** | A verified fix creates a PR targeting the PR head branch. |
| **Failure condition** | Unverified fix cannot call `GitHubAdapter.createPullRequest` (guard asserts `task.state==='accepted'`); permission failure gives task state `awaiting_human_review` with reason `BLOCKED_PERMISSIONS`. |
| **Test procedure** | Unit test of the guard + live controlled PR. |
| **Evidence required to mark verified** | Test output. |
| **Hackathon status** | Deferred (P2). Not implemented in the hackathon build; CLI/report must state it is unavailable. |

#### F23 — PR Summary

| Field | Specification |
|---|---|
| **Priority / owner / status** | P1 · Agneay B Nair · planned |
| **Priority rationale** | Cheap once F16-F18 exist. |
| **Dependencies** | F16-F19, F84 |
| **Expected behaviour** | Renders per-PR summary sections into the report model. |
| **Preconditions** | Monitoring data present. |
| **Input** | PR records, analyses, diagnoses, repair attempts. |
| **Expected output** | `PrSummary { pr, failures[], diagnosis?, repairs[], changedFiles[], verification[], unresolved[], outcome }`. |
| **Success condition** | Summaries for successful, failed and untouched PRs list exactly their recorded items. |
| **Failure condition** | Pending items labelled `pending`, never `success`. |
| **Test procedure** | Unit test on three fixtures. |
| **Evidence required to mark verified** | Test output + report snippet. |

### M11 Execution Logging and Morning Reports

#### F79 — Timestamped Logging

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Hackathon requires readable logs. |
| **Dependencies** | — |
| **Expected behaviour** | `Logger` (pino) writes JSON lines with `ts` ISO-8601 UTC (`Z`), `runId`, `component`, plus human log `runs/<runId>/night-shift.log`. |
| **Preconditions** | — |
| **Input** | Log calls. |
| **Expected output** | `LogRecord` lines. |
| **Success condition** | Every line of a real run parses and has `ts`, `runId`, `component`. |
| **Failure condition** | Missing runId in a run-scoped logger throws at construction. |
| **Test procedure** | Validate log file with `scripts/validate-logs.ts` (zod). |
| **Evidence required to mark verified** | Validator output. |

#### F80 — Agent Activity Logging

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Shows agents working. |
| **Dependencies** | F79, F39-F46 |
| **Expected behaviour** | Subscribes to `EventBus` events `agent.*`, `task.assigned`, `task.handoff`, Omega hooks `onAgentStart/onAgentEnd/onHandoff` and writes records. |
| **Preconditions** | — |
| **Input** | Events. |
| **Expected output** | Records with agentId, taskId, runId, eventType. |
| **Success condition** | Live slice log contains each lifecycle event for each agent used. |
| **Failure condition** | Any `agent.*` record lacking agentId fails validator. |
| **Test procedure** | Validator + live slice. |
| **Evidence required to mark verified** | Log excerpt. |

#### F81 — Error Logging

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Transparency. |
| **Dependencies** | F79 |
| **Expected behaviour** | Logs `NightGuardError` with code, component, operation, runId, taskId, safe `details`; passes through `Redactor`. |
| **Preconditions** | — |
| **Input** | Errors. |
| **Expected output** | `error` level records. |
| **Success condition** | Triggered integration errors appear with full shared fields. |
| **Failure condition** | Fake token in error message appears as `[REDACTED]`; swallowed errors detected by test hooking `catch` sites via `reportError`. |
| **Test procedure** | Unit tests. |
| **Evidence required to mark verified** | Test output. |

#### F82 — Recovery Logging

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Pull-the-plug evidence. |
| **Dependencies** | F65 |
| **Expected behaviour** | Logs `checkpoint.written`, `recovery.started`, `recovery.interrupted_detected`, `task.skipped_on_resume`, `recovery.completed`/`recovery.failed`, all with original runId. |
| **Preconditions** | — |
| **Input** | Recovery events. |
| **Expected output** | Records. |
| **Success condition** | Pull-the-plug log shows the full sequence. |
| **Failure condition** | Failed recovery logged as `recovery.failed`, never `completed`. |
| **Test procedure** | Pull-the-plug procedure. |
| **Evidence required to mark verified** | Log excerpt. |

#### F83 — Task Summary

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Report core. |
| **Dependencies** | F63 |
| **Expected behaviour** | Counts tasks by terminal/non-terminal state from state.json; categories are the disjoint task states. |
| **Preconditions** | Run state. |
| **Input** | `RunState`. |
| **Expected output** | `TaskSummary { total, byState: Record<TaskState, number> }`. |
| **Success condition** | Sum of byState equals total and equals task count in state.json. |
| **Failure condition** | Overlap or mismatch fails test. |
| **Test procedure** | Unit test on mixed fixture. |
| **Evidence required to mark verified** | Test output. |

#### F84 — Morning Report Generation

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Required deliverable. |
| **Dependencies** | F83, F15, F70 |
| **Expected behaviour** | `ReportBuilder.build(runId)` assembles `MorningReport` solely from state/history/events; every section carries `dataStatus`. |
| **Preconditions** | Run exists. |
| **Input** | runId. |
| **Expected output** | `MorningReport` (schema in INTEGRATION_MATRIX §7.10) + `report.md`. |
| **Success condition** | Report from a real mixed run matches records (counts, PR URLs, gate statuses). |
| **Failure condition** | Unavailable data shows `dataStatus:'unavailable'`. |
| **Test procedure** | Unit test from fixture state; live run compare script. |
| **Evidence required to mark verified** | Report files. |

#### F85 — HTML Report Export

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Readable morning output. |
| **Dependencies** | F84 |
| **Expected behaviour** | Renders static self-contained HTML (inline CSS, no JS required) to `runs/<runId>/report.html`, escaping all values. |
| **Preconditions** | MorningReport. |
| **Input** | `MorningReport`. |
| **Expected output** | HTML file. |
| **Success condition** | Opens in a browser via file://; contains summary, tasks, verification, failures. |
| **Failure condition** | Issue message containing `<script>` renders escaped (asserted). |
| **Test procedure** | Unit test + manual open. |
| **Evidence required to mark verified** | File + test output. |

#### F86 — JSON Report Export

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Machine-readable output. |
| **Dependencies** | F84 |
| **Expected behaviour** | Writes `runs/<runId>/report.json` validated against `schemas/morning-report.schema.json` (generated from zod). |
| **Preconditions** | MorningReport. |
| **Input** | `MorningReport`. |
| **Expected output** | JSON file. |
| **Success condition** | File parses and validates (ajv). |
| **Failure condition** | Validation failure aborts write with `REPORT_SCHEMA_INVALID`. |
| **Test procedure** | Unit test + `nightguard report --format json` on real run. |
| **Evidence required to mark verified** | Validator output. |

#### F87 — Failure Transparency

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | No hidden failures. |
| **Dependencies** | F84 |
| **Expected behaviour** | Report has an `outcomes` list covering every task and operation with `outcome` in `succeeded\|failed\|rejected\|skipped\|interrupted\|inconclusive\|not_attempted\|unavailable` and reason. |
| **Preconditions** | — |
| **Input** | Run records. |
| **Expected output** | Outcomes section. |
| **Success condition** | Mixed-outcome fixture: every task appears once with reason. |
| **Failure condition** | Any task in state.json missing from outcomes fails test. |
| **Test procedure** | Unit test. |
| **Evidence required to mark verified** | Test output. |

### M12 CLI and Developer Experience

#### F88 — Initialisation

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Onboarding. |
| **Dependencies** | F89 |
| **Expected behaviour** | `nightguard init` writes `nightguard.config.json`, `.env.example`, adds `.nightguard/` and `runs/*/` artefacts to `.gitignore` (append only). |
| **Preconditions** | — |
| **Input** | `--repo`, `--force`. |
| **Expected output** | Created file list. |
| **Success condition** | Clean dir creates exactly documented files; rerun reports 'already initialised' exit 0. |
| **Failure condition** | Existing config without `--force` untouched, exit 3. |
| **Test procedure** | CLI tests in temp dirs. |
| **Evidence required to mark verified** | Test output. |

#### F89 — Configuration Management

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Everything depends on config. |
| **Dependencies** | — |
| **Expected behaviour** | Precedence: CLI flags > env vars (`NIGHTGUARD_*`, secrets) > `nightguard.config.json` > defaults. Secrets only from env. |
| **Preconditions** | — |
| **Input** | Sources. |
| **Expected output** | `NightGuardConfig` (frozen). |
| **Success condition** | Precedence tests pass; `nightguard config show` masks secrets (`ghp_****abcd`). |
| **Failure condition** | Secret in config file rejected with `CONFIG_SECRET_IN_FILE`. |
| **Test procedure** | Unit tests. |
| **Evidence required to mark verified** | Test output. |

#### F90 — Run Command

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Primary entry. |
| **Dependencies** | F95, F72-F75 |
| **Expected behaviour** | `nightguard run` runs doctor checks, then calls `runSession` (C18), which creates the session and starts `WorkflowEngine`; prints runId and exits with its `exitCode`. |
| **Preconditions** | Config. |
| **Input** | Options. |
| **Expected output** | runId on stdout; exit codes per CLI spec. |
| **Success condition** | Valid run prints runId and state appears in `runs/`. |
| **Failure condition** | Failed prerequisite exits 3 with no `running` state written. |
| **Test procedure** | CLI test with stubs + live slice. |
| **Evidence required to mark verified** | Test output. |

#### F91 — Status Command

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Monitoring. |
| **Dependencies** | F76 |
| **Expected behaviour** | `nightguard status [--run-id] [--json]` renders `RunProgress`. |
| **Preconditions** | Run exists. |
| **Input** | runId. |
| **Expected output** | Table or JSON. |
| **Success condition** | Active, completed, failed, interrupted fixtures display their persisted state. |
| **Failure condition** | Unknown id exits 4 `RUN_NOT_FOUND`. |
| **Test procedure** | CLI tests on fixture run dirs. |
| **Evidence required to mark verified** | Test output. |

#### F92 — Logs Command

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Log inspection. |
| **Dependencies** | F79 |
| **Expected behaviour** | `nightguard logs [--run-id] [--follow] [--level] [--task] [--json]`. |
| **Preconditions** | Run exists. |
| **Input** | runId + filters. |
| **Expected output** | Log lines. |
| **Success condition** | Filters return matching lines from a real run. |
| **Failure condition** | Missing log file exits 4 with path. |
| **Test procedure** | CLI tests. |
| **Evidence required to mark verified** | Test output. |

#### F93 — Recovery Command

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Pull-the-plug. |
| **Dependencies** | F65 |
| **Expected behaviour** | `nightguard resume --run-id <id>` calls `resumeSession` (C22), prints the plan it gets from `onPlanned` and exits with its `exitCode`. |
| **Preconditions** | Interrupted run. |
| **Input** | runId. |
| **Expected output** | Recovery summary + continued run. |
| **Success condition** | Pull-the-plug test passes. |
| **Failure condition** | Unknown/corrupt/unsafe state exits 4/5 with actionable message. |
| **Test procedure** | Pull-the-plug procedure + CLI error tests. |
| **Evidence required to mark verified** | Recording + logs. |

#### F94 — Report Command

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Morning output. |
| **Dependencies** | F84-F86 |
| **Expected behaviour** | `nightguard report [--run-id] [--format md\|json\|html\|all] [--out <dir>]`. |
| **Preconditions** | Run exists. |
| **Input** | runId, format, dir. |
| **Expected output** | Files. |
| **Success condition** | Generates files that validate. |
| **Failure condition** | Invalid id exit 4; unwritable out dir exit 1 `REPORT_WRITE_FAILED`. |
| **Test procedure** | CLI tests. |
| **Evidence required to mark verified** | Test output. |

#### F95 — Validation Command

| Field | Specification |
|---|---|
| **Priority / owner / status** | P0 · Agneay B Nair · planned |
| **Priority rationale** | Fail fast before overnight run. |
| **Dependencies** | F02, F07, F39, F47 |
| **Expected behaviour** | `nightguard doctor` checks Node version, Git, config, Omega package + model call (1-token ping via `runAgent`), `tirion --version` + `auth status`, SonarQube `authentication/validate` + project, GitHub repo access + push permission, scanner availability. |
| **Preconditions** | — |
| **Input** | Config. |
| **Expected output** | `DoctorReport { checks[{ id, status: 'pass'\|'fail'\|'warn'\|'not_configured', detail }] }`. |
| **Success condition** | Fully configured env shows all pass. |
| **Failure condition** | Credential present but rejected shows `fail` (live call, not presence check). |
| **Test procedure** | CLI tests with each dependency missing; live run. |
| **Evidence required to mark verified** | Test output. |


## 11. Integration procedure

1. Phase 0: CLI skeleton with all commands registered (returning exit 2 "not implemented yet"), ConfigLoader, Logger, Redactor — these unblock everyone.
2. Phase 1: `git.ts`, RepositoryAdapter, Scanner, BranchDetector, GitHubAdapter read endpoints → live test.
3. Phase 2: wire `run` → `SessionManager`/`WorkflowEngine`; doctor with live checks; `createPullRequest`/`findPullRequestByHead` for Deeraj's PrService.
4. Phase 3: status/logs/report; compare-report; X-11, X-12.
5. Phase 4: `resume`, `stop` with Deeraj and Prasannaa.
6. After IC-4: P1 PR monitoring.
7. README sections (install, configure, commands, evidence links) and the demo video edit.
