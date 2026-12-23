# Night-Guard-AI

> **Autonomous Overnight Software Maintenance Platform** — *Your repository sleeps. NightGuard works.*

NightGuard AI is an open-source, locally executed CLI platform built with **Future AGI Omega** (multi-agent orchestration), **Tirion CLI** (automated code repair), **SonarQube Cloud** (static analysis and quality gates), and **GitHub REST API** (draft pull requests and PR monitoring).

---

## Architecture Overview

NightGuard AI is structured as a strict TypeScript/Node.js (ESM) modular monolith:

- **Shared Contracts (`src/contracts/`)** — Authoritative TypeScript types, error codes, event catalogue, and Zod validation schemas.
- **Configuration (`src/config/`)** — Strict schema validation, secret-in-file rejection, precedence (`CLI > env > file > defaults`), and secret masking.
- **Repository & GitHub (`src/repository/`, `src/integrations/github/`)** — Single Git CLI wrapper (`git.ts`), read-only repository connection/scanning/branch detection/health analysis, and rate-limited GitHub REST adapter (`@octokit/rest`).
- **PR Monitoring (`src/pr-monitoring/`)** — Pull request lifecycle polling & snapshot diffing, CI failure log extraction, grounded error diagnosis, and PR summaries (automated PR repair F20–F22 deferred to P2).
- **Logging & Reporting (`src/logging/`, `src/reporting/`)** — Run-scoped Pino JSONL logging, automatic secret redaction, human-readable rotating `night-shift.log`, and Morning Reports exported as Markdown, JSON (Ajv-validated against `schemas/morning-report.schema.json`), and self-contained HTML.
- **CLI (`src/cli/`)** — `nightguard` command-line interface built with Commander.

---

## Prerequisites

- **Node.js** `>= 22.18.0`
- **Git** `>= 2.30`
- Fine-grained **GitHub PAT** (`GITHUB_TOKEN`) with `Metadata: read`, `Contents: read & write`, `Pull requests: read & write`, `Checks: read`, `Actions: read`
- **SonarQube Cloud** user token (`SONAR_TOKEN`)
- **Tirion CLI** installed & authenticated (`tirion auth login` or `TIRION_CREDENTIALS_JSON`)
- **LLM provider key** for Omega (`OMEGA_MODEL` + `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`)

---

## Installation & Setup

```powershell
corepack enable          # provides the pnpm version named in package.json
pnpm install
pnpm build
```

NightGuard works from a directory of its own, next to the repository it maintains. Create the configuration there:

```powershell
node dist/cli.js init --repo ../target-repo
```

The commands below are written as `nightguard …`; without a global link that is `node <path>/dist/cli.js …`.

Copy `.env.example` to `.env` and populate your secrets (never commit `.env` or put secrets in `nightguard.config.json`).

Then fill in `nightguard.config.json`:

| Key | Meaning |
|---|---|
| `repository.path` | the local clone to maintain; its `origin` must be the GitHub repository |
| `sonar.organization`, `sonar.projectKey` | the SonarQube Cloud project |
| `omega.model` | `vendor:model`, or set `OMEGA_MODEL` |
| `verification.buildCommand`, `testCommand` | default: found in the target's `package.json`; a repair is never accepted without them |
| `verification.installCommand` | default: found from the lock file (`npm ci`, `pnpm install --frozen-lockfile`, …). It runs in every fresh worktree |
| `github.createPullRequests` | `false` keeps accepted repairs on local branches; `GITHUB_TOKEN` is then not needed |
| `limits.*` | tasks per run, attempts, duration, timeouts |

**One setting in SonarQube Cloud is required.** Set the project's long-lived branches pattern to
`(branch|release)-.*|nightguard-full/.*` before the first run. NightGuard scans every repair a second time under
`nightguard-full/…`, because only a long-lived branch lists all issues. Without the pattern no repair is accepted
(`issue_resolution_inconclusive`), see [sonar-branches.md](docs/evidence/spikes/sonar-branches.md).

Check everything with `nightguard doctor` before the first night. `run` makes the same checks and starts nothing
when one fails (exit 3).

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
| `nightguard doctor` | Run live prerequisite checks (Node, Git, config, repo, GitHub, Sonar, Omega, Tirion) | `nightguard doctor --json` |
| `nightguard run` | Start an autonomous maintenance session (supports `--unattended`, `--detach`, `--dry-run`, `--max-tasks`, `--max-duration`, `--workflows`, `--start-at`) | `nightguard run --unattended --detach --max-duration 420` |
| `nightguard status` | Inspect run progress, heartbeat age/staleness, task counts, and agents | `nightguard status --watch` |
| `nightguard logs` | View and filter run logs (`--follow`, `--level`, `--task`, `--agent`, `--since`, `--json`) | `nightguard logs --follow --level info` |
| `nightguard resume` | Recover and resume an interrupted run from persisted checkpoints (`--run-id` required, `--dry-run` supported) | `nightguard resume --run-id ng-20261222-013005-a1b2c3` |
| `nightguard report` | Generate Morning Report in Markdown, JSON, and/or HTML (`--format md\|json\|html\|all`, `--out`, `--open`) | `nightguard report --format all --open` |
| `nightguard stop` | Request graceful shutdown via `runs/<runId>/STOP` and wait for `session.stopped` | `nightguard stop --run-id ng-20261222-013005-a1b2c3` |
| `nightguard config show` | Print effective merged configuration with masked secrets | `nightguard config show --json` |

### Exit Codes

| Code | Meaning |
|---|---|
| `0` | Success |
| `1` | Operation failed (runtime error, report write/schema failure) |
| `2` | Usage error or unsupported/deferred option (e.g. `--cron`) |
| `3` | Configuration or prerequisite failure (`doctor` fail, missing config, `init` conflict) |
| `4` | Run or log file not found |
| `5` | Persisted state corrupt, schema-incompatible, or recovery unsafe |
| `6` | Run locked (another active NightGuard run holds the repository lock) |
| `130` | Forced to end by a second Ctrl+C (the first one stops the run in order: `0`); end of `logs --follow` |

---

## What a night does

1. **Scout and planner** read the open SonarQube issues and plan a repair for each safe one.
2. **Repair**: Tirion edits one worktree per task, on a branch `nightguard/<runId>/…`. Your checkout is not touched.
3. **Verifier**: diff scope, install, build, tests, SonarQube analysis of the branch, quality gate. Code decides, not the model.
4. Accepted repairs become **draft** pull requests. NightGuard never merges and never pushes to the default branch.
5. **Reporter** writes `report.md`, `report.json` and `report.html` in `runs/<runId>/`.

A run that was killed continues with `nightguard resume --run-id <id>`. A run whose accepted repairs could not all be
published ends with exit code 1 and can be resumed as well.

### Known limits

- `sonar.analysisMode: "pull_request"` is not implemented; the SonarQube plan must support branch analysis.
- `--cron`, automated PR repair (F20–F22) and dependency updates (F34–F37) are deferred (P2).
- What was tested with real services and what with stand-ins: [docs/evidence/04-cli-integration.md](docs/evidence/04-cli-integration.md).

---

## Development

```powershell
pnpm validate            # typecheck, lint, format, import cycles, tests, build
pnpm test:e2e            # the built CLI against stand-in services, about 5 minutes
pnpm schemas:generate    # after a change of the configuration or report schema
pnpm validate-logs runs/<runId>/nightguard.jsonl
pnpm compare-report runs/<runId>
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

## AI Tools Used

Most of NightGuard's code was written with Claude Code; see the `Co-Authored-By` lines in the history. In the product itself, code repairs are delegated to Tirion and the agents run on Omega. The one repair recorded with real Tirion so far ([docs/evidence/F13](docs/evidence/F13/README.md)) was started by a script, not by NightGuard. A full NightGuard run against the real services, and the six-hour unattended run, have not been done.

---

## License

MIT — see [LICENSE](LICENSE).
