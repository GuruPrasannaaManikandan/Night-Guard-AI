# Night-Guard-AI

> **Autonomous Overnight Software Maintenance Platform** — *Your repository sleeps. NightGuard works.*

NightGuard AI is an open-source, locally executed CLI platform built with **Future AGI Omega** (multi-agent orchestration), **Tirion CLI** (automated code repair), **SonarQube Cloud** (static analysis and quality gates), and **GitHub REST API** (draft pull requests and PR monitoring).

---

## Architecture Overview

NightGuard AI is structured as a strict TypeScript/Node.js (ESM) modular monolith (`pnpm@10.34.10`, Node `>= 22.18.0`, Zod 4):

- **Shared Contracts (`src/contracts/`)** — Authoritative TypeScript types, error codes, event catalogue, and Zod 4 validation schemas.
- **Orchestration & Runtime (`src/orchestration/`, `src/runtime/`, `src/core/`, `src/agents/`)** — Future AGI Omega multi-agent orchestration, durable execution, atomic session locking (`SessionManager`), delayed start (`Scheduler`), background execution (`Detach`), heartbeats, and graceful shutdown (`ShutdownController`).
- **Configuration (`src/config/`)** — Strict Zod 4 schema validation (`HARD_CAPS`, `flaky.maxReruns <= 20`), secret-in-file rejection (`CONFIG_SECRET_IN_FILE`), precedence (`CLI > env > file > defaults`), and secret masking.
- **Repository & GitHub (`src/repository/`, `src/integrations/github/`)** — Single Git CLI wrapper (`src/repository/git.ts`), read-only repository connection/scanning/branch detection/health analysis, and rate-limited GitHub REST adapter (`@octokit/rest`).
- **PR Monitoring (`src/pr-monitoring/`)** — Pull request lifecycle polling & snapshot diffing, CI failure log extraction, grounded error diagnosis, and PR summaries (automated PR repair F20–F22 deferred to P2).
- **Logging & Reporting (`src/logging/`, `src/reporting/`)** — Run-scoped Pino JSONL logging, automatic secret redaction, human-readable rotating `night-shift.log`, and Morning Reports exported via `ReportRenderer.renderAll(report, narrative?)` as Markdown, JSON (Ajv Draft 2020-12 validated against `schemas/morning-report.schema.json`), and self-contained HTML.
- **CLI (`src/cli/`)** — `nightguard` command-line interface built with Commander.

---

## Prerequisites

- **Node.js** `>= 22.18.0` and **pnpm** `10.34.10`
- **Git** `>= 2.30`
- Fine-grained **GitHub PAT** (`GITHUB_TOKEN`) with `Metadata: read`, `Contents: read & write`, `Pull requests: read & write`, `Checks: read`, `Actions: read`
- **SonarQube Cloud** user token (`SONAR_TOKEN`)
- **Tirion CLI** installed & authenticated (`tirion auth login` or `TIRION_CREDENTIALS_JSON`)
- **LLM provider key** for Omega (`OMEGA_MODEL` + `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`)

---

## Installation & Setup

```bash
pnpm install
pnpm schemas:generate
pnpm build
```

Initialize configuration in your working directory:

```bash
node dist/cli.js init --repo ../target-repo
```

Copy `.env.example` to `.env` and populate your secrets (never commit `.env` or place secrets in `nightguard.config.json`).

---

## CLI Commands

Global options available on all commands:

- `--config <path>` — Path to `nightguard.config.json` (default: `./nightguard.config.json`)
- `--runs-dir <dir>` — Directory for persisted run artifacts (default: `./runs`)
- `--json` — Machine-readable JSON output
- `--log-level <debug|info|warn|error>` — Override log level
- `--no-color` — Disable ANSI color output

| Command | Description | Example |
|---|---|---|
| `nightguard init` | Create `nightguard.config.json`, `.env.example`, and append `.gitignore` entries | `nightguard init --repo ../demo-target` |
| `nightguard doctor` | Run live prerequisite checks (Node, Git, config, repo, GitHub, Sonar via `SonarClient`, Omega via `OmegaRuntimeFactory.probe`, Tirion) | `nightguard doctor --json` |
| `nightguard run` | Start an autonomous maintenance session via `runSession` (`--unattended`, `--detach`, `--dry-run`, `--max-tasks`, `--max-duration`, `--workflows`, `--start-at`) | `nightguard run --unattended --detach --max-duration 420` |
| `nightguard status` | Inspect `RunProgress`, heartbeat staleness, task counts, and agents | `nightguard status --watch` |
| `nightguard logs` | View and filter run logs (`--follow`, `--level`, `--task`, `--agent`, `--since`, `--json`) | `nightguard logs --follow --level info` |
| `nightguard resume` | Recover and resume an interrupted run via `resumeSession` (`--run-id` required, `--dry-run` supported) | `nightguard resume --run-id ng-20261222-013005-a1b2c3` |
| `nightguard report` | Generate Morning Report in Markdown, JSON, and/or HTML (`--format md\|json\|html\|all`, `--out`, `--open`) | `nightguard report --format all --open` |
| `nightguard stop` | Request graceful shutdown via `runs/<runId>/STOP` and wait for `session.stopped` | `nightguard stop --run-id ng-20261222-013005-a1b2c3` |
| `nightguard config show` | Print effective merged configuration with masked secrets | `nightguard config show --json` |

### Exit Codes

| Code | Meaning |
|---|---|
| `0` | Success (including graceful first-`SIGINT` shutdown) |
| `1` | Operation failed (runtime error, PR monitoring failure, report write/schema failure) |
| `2` | Usage error or unsupported/deferred option (e.g. `--cron`, `resume --detach`, unwired runtime) |
| `3` | Configuration or prerequisite failure (`doctor` fail, missing config, `BRANCH_UNKNOWN`, `init` conflict) |
| `4` | Run or log file not found |
| `5` | Persisted state corrupt, schema-incompatible, or recovery unsafe |
| `6` | Run locked (another active NightGuard run holds the atomic repository lock) |
| `130` | Interrupted by forced second `SIGINT` |

---

## Verification & Utility Scripts

```bash
pnpm validate              # Full CI gate: typecheck, lint, format:check, deps:circular, test, build
pnpm schemas:generate      # Regenerate Zod 4 JSON Schemas under schemas/
pnpm validate-logs -- runs/<runId>/nightguard.jsonl
pnpm compare-report -- runs/<runId>
```

---

## Team & Module Ownership

| Developer | Primary Scope | Engineering Spec |
|---|---|---|
| **Prasannaa** | Omega Orchestration Engine & Overnight Scheduling (F39–F46, F72–F78) | [01_PRASANNAA_OMEGA_ORCHESTRATION.md](docs/engineering/01_PRASANNAA_OMEGA_ORCHESTRATION.md) |
| **Chetan Kumar G** | Tirion Repair Engine & SonarQube Intelligence (F07–F15, F31–F38, F47–F53) | [02_CHETAN_TIRION_SONARQUBE.md](docs/engineering/02_CHETAN_TIRION_SONARQUBE.md) |
| **C S Deeraj** | Verification Pipeline, Persistent State & Crash Recovery (F24–F30, F54–F71) | [03_DEERAJ_VERIFICATION_RECOVERY.md](docs/engineering/03_DEERAJ_VERIFICATION_RECOVERY.md) |
| **Agneay B Nair** | Repository/GitHub Integration, PR Monitoring, CLI, Logging & Reporting (F01–F06, F16–F23, F79–F95) | [04_AGNEAY_GITHUB_CLI_REPORTING.md](docs/engineering/04_AGNEAY_GITHUB_CLI_REPORTING.md) |

Authoritative shared contract: [docs/engineering/INTEGRATION_MATRIX.md](docs/engineering/INTEGRATION_MATRIX.md).

## License

MIT — see [LICENSE](LICENSE).
