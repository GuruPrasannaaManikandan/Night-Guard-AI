# Agneay's overnight execution runbook

Operational manual for Agneay and his Claude session: prepare the laptop, prove one real repair, run NightGuard AI
unattended for at least six hours, keep the evidence, and prepare the hackathon submission.

|                    |                                                                                            |
| ------------------ | ------------------------------------------------------------------------------------------ |
| Written            | 2026-12-23, against `main` at `9a9da9f` (always re-check, [section 9.1](#91-preflight))     |
| Submission closes  | **Wednesday 23 December 2026, 11:59 PM IST** (UTC+5:30)                                    |
| Execution machine  | Windows 64-bit, Core Ultra 9 275HX, RTX 5070 Laptop 8 GB, 32 GB RAM, WSL2 Ubuntu           |
| Status of the app  | Automated tests pass with stand-in services. **No full repair with real services has run** |
| Six-hour run       | **Not authorised yet.** It is authorised by the gates in [section 9](#9-the-six-hour-run)  |

How facts are marked in this document:

- **[code]** read in this repository. **[official]** read on the linked official page on 2026-12-22/23.
- **[inference]** a conclusion that nobody has tested. **[unverified]** could not be checked; a check is given.

## Contents

1. [Executive summary](#1-executive-summary)
2. [Official requirements and where we stand](#2-official-requirements-and-where-we-stand)
3. [Architecture: what really happens in a run](#3-architecture-what-really-happens-in-a-run)
4. [Prepare the laptop](#4-prepare-the-laptop)
5. [Models: Tirion, Ollama/Qwen, Omega](#5-models-tirion-ollamaqwen-omega)
6. [SonarQube Cloud](#6-sonarqube-cloud)
7. [GitHub, target repository and configuration](#7-github-target-repository-and-configuration)
8. [Security and credentials](#8-security-and-credentials)
9. [The six-hour run](#9-the-six-hour-run)
10. [Pull-the-plug test](#10-pull-the-plug-test)
11. [Evidence](#11-evidence)
12. [Troubleshooting and recovery](#12-troubleshooting-and-recovery)
13. [Instructions for Agneay's Claude session](#13-instructions-for-agneays-claude-session)
14. [Genuine Tirion development work](#14-genuine-tirion-development-work)
15. [Morning report template](#15-morning-report-template)
16. [Submission](#16-submission)
17. [Checklists](#17-checklists)
18. [Known gaps and unverified points](#18-known-gaps-and-unverified-points)
19. [References](#19-references)

---

## 1. Executive summary

NightGuard reads open SonarQube issues of a target repository, plans repairs with Omega agents, lets Tirion edit one
isolated worktree per issue, verifies each change (build, tests, SonarQube) and opens a **draft** pull request. It
never merges.

**Four things can sink the submission. Deal with them first.**

1. **Tirion is not visibly the main building tool.** The official FAQ says "Tirion has to be the main tool you build
   with". The git history credits Claude on nearly all commits and Tirion on none. See
   [2.2](#22-tirion-compliance-an-honest-assessment). This is the largest risk, and no document can fix it.
2. **This repository has no SonarQube Cloud project that we could find.** Without one, with a passing gate on `main`,
   the project does not qualify. SonarQube computes the gate only after the **second** analysis. See
   [6.1](#61-project-for-night-guard-ai-the-submission-gate).
3. **No real end-to-end repair has been made.** Never start the six-hour run before one succeeded
   ([9.2](#92-first-genuine-repair)).
4. **Time.** Six hours of run, plus set-up, video and submission, must end before 11:59 PM IST.

### 1.1 Time plan for 23 December (IST)

| Latest time | Must be done                                                                        | Who                |
| ----------- | ----------------------------------------------------------------------------------- | ------------------ |
| as soon as possible | SonarQube project for Night-Guard-AI imported; first analysis; new code definition set | Prasanna     |
| 04:00       | Laptop ready, `nightguard doctor` all PASS                                          | Agneay             |
| 06:00       | One genuine repair accepted, with its draft PR                                      | Agneay             |
| 07:00       | 30-minute trial passed                                                              | Agneay             |
| **07:30**   | **Six-hour run started** (ends 14:30 with `--max-duration 420`)                     | Agneay             |
| 15:30       | Pull-the-plug recorded in a separate run                                            | Agneay             |
| 18:00       | Evidence PR and README disclosure merged; gate on `main` still passing              | Agneay, Prasanna   |
| 21:00       | Video finished, form filled in, submission sent                                     | team               |
| 23:59       | Submissions close                                                                   |                    |

**Last sensible start of the six-hour run: 14:00.** A 360-minute run then ends at 20:00. A later start leaves no time to
react to a failure. Times other than the deadline are planning targets, not measurements.

### 1.2 Division of work

Suggested; the team may change it. "Account owner" steps cannot be done by anyone else, and never by Claude.

| Person   | Owns                                                                                                              |
| -------- | ----------------------------------------------------------------------------------------------------------------- |
| Prasanna | SonarQube import of Night-Guard-AI (needs admin of the GitHub account), approving and merging PRs, final submission |
| Agneay   | laptop, tokens, trial, six-hour run, evidence                                                                     |
| Chetan   | access to `demo-target` and its SonarQube project, or agreement to use a fork                                     |
| Deeraj   | review of recovery evidence, second reviewer for PRs                                                              |

---

## 2. Official requirements and where we stand

Sources, all **[official]**: [Rules](https://www.wemakedevs.org/hackathons/nightshift/rules),
[Overview with FAQ and scorecard](https://www.wemakedevs.org/hackathons/nightshift),
[Schedule](https://www.wemakedevs.org/hackathons/nightshift/schedule),
[Resources](https://www.wemakedevs.org/hackathons/nightshift/resources). If a page changed since, the page wins.

### 2.1 Requirement-to-evidence matrix

| Official requirement | Repository implementation | Evidence today | Remaining action | Responsible |
| --- | --- | --- | --- | --- |
| Built with Tirion; Tirion is the main tool; other tools listed in the README | Tirion makes the product's repairs (`src/integrations/tirion/`) | One standalone Tirion repair, `docs/evidence/F13/`. No commit credits Tirion | Real Tirion work ([14](#14-genuine-tirion-development-work)), honest disclosure ([16.2](#162-readme-disclosure)), ask the organisers | team |
| Agents run on Omega | 4 Omega agents, 1 Omega subagent, durable runs (`src/runtime/omega.ts`) | Tests with real Omega 1.9.0 and a stand-in model | Real run | Agneay |
| Public repo, open-source licence, README, no secrets | Public, MIT `LICENSE`, README | GitHub reports 0 open secret-scanning alerts; GitGuardian passed on PR #12 | Check evidence before committing it | Agneay |
| Code, agents and SonarQube project created 17-23 December | First commit 2026-12-21 | git history | Create the SonarQube project before the deadline | Prasanna |
| `main` passes the event's SonarQube gate; gate not changed or weakened | none for this repository | **none** | [6.1](#61-project-for-night-guard-ai-the-submission-gate) | Prasanna |
| Agents run unattended for 6 hours or more, with a log | `run --unattended --detach`, `events.jsonl`, `night-shift.log` | **none** | [9](#9-the-six-hour-run) | Agneay |
| Pull-the-plug: stop in the middle of a job, restart, no finished work repeated | `resume`, `src/recovery/`, checkpoints | Tests with real process kills, stand-in services | [10](#10-pull-the-plug-test) with real services | Agneay |
| Video of 3 minutes or less showing Tirion, the agents and the pull-the-plug test | none | **none** | [16.3](#163-demo-video) | team |
| Feedback form | none | **none** | Fill in when submitting | team |
| Every team member registered; team of up to 4 | four developers | **[unverified]** | Each member checks their registration | everyone |
| No faked logs, staged demos or recycled projects | logs are written by the program | Rule of this runbook | Never edit a run | everyone |

What "six hours" means, from the FAQ: start the agents and do not touch them for at least six hours in a row; the log
shows the timestamps. If an agent stops to ask something, that is allowed, but **answering it counts as touching**.

What judges can see and score (100 points): use of Tirion and SonarQube 25, use of Omega 25, how the two work together
20, "would a real team leave this running?" 20, video 10. "Best" is: Omega agents hand every code change to Tirion, and
nothing gets merged until SonarQube passes it. That is NightGuard's design; it still has to be shown for real.

### 2.2 Tirion compliance: an honest assessment

Two different claims must not be mixed up:

| Claim | Supported by evidence? |
| --- | --- |
| NightGuard **uses** Tirion as its repair engine | Yes in code and tests. One real standalone Tirion repair exists. A repair driven by NightGuard does not exist yet |
| NightGuard **was built** mainly with Tirion | **No.** On 2026-12-23, 6 of the 7 commits on `main` carry a `Co-Authored-By: Claude` line; the seventh is the initial commit. The single commits of the merged pull requests look the same (63 of 70 in a clone that still had all branches). None credits Tirion. Several PR descriptions say "Generated with Claude Code" |

`docs/evidence/F13/README.md` itself says that repair was run by a script and not by NightGuard. It must not be presented
as proof that the application was built with Tirion.

Plan:

1. **Do not touch history.** No rewritten commits, no added "Tirion" trailers on work Tirion did not do.
2. **Ask now.** In the WeMakeDevs Discord, describe the situation truthfully and ask what is acceptable. Suggested text:
   "Our app hands every code change to Tirion at run time, but we wrote most of the app itself with Claude Code. We are
   using Tirion for the remaining development and will list all tools in the README. Does this qualify?"
3. **Use Tirion for all remaining development**, from now on ([14](#14-genuine-tirion-development-work)), and keep the
   session exports.
4. **Disclose** in the README which tool did what ([16.2](#162-readme-disclosure)).
5. **Claim nothing more** in the video, the form or the README than the evidence shows.

Whether the judges accept this is their decision. Nobody should report this requirement as met.

---

## 3. Architecture: what really happens in a run

```mermaid
flowchart LR
  subgraph Laptop["Laptop, WSL2 Ubuntu"]
    CLI["nightguard CLI"] --> Engine["WorkflowEngine + state files in runs/"]
    Engine --> Agents["Omega agents: scout, planner, verifier, reporter"]
    Engine --> Sub["Omega SubagentSupervisor"] --> Tirion["Tirion CLI in one git worktree"]
    Engine --> Verify["install, build, tests, scanner"]
    Ollama["Ollama (optional)"]
  end
  Agents --> LLM["model provider or Ollama"]
  Tirion --> LLM
  Agents --> SQ["SonarQube Cloud"]
  Verify --> SQ
  Engine --> GH["GitHub: push + draft PR"]
```

### 3.1 The steps and the code behind them [code]

| # | Step | Where | Notes |
| --- | --- | --- | --- |
| 1 | Prerequisites | `runDoctorChecks` in `src/cli/commands/doctor.ts` | `run` repeats them and starts nothing if one fails (exit 3) |
| 2 | Lock, session, state | `SessionManager.create`, `FileStateStore.createRun` | one run per repository; lock in `.nightguard/locks/` |
| 3 | Omega start-up and probe | `OmegaRuntimeFactory.create` | the model must answer within 30 s, otherwise the run does not start |
| 4 | Scout | `scan_repository`, `detect_branches` in `src/agents/tools.ts` | hands off to the planner; if the model does not, the engine starts the planner itself |
| 5 | Issue discovery | `SonarIssueService.discover` | open issues of the main branch |
| 6 | Classification and risk | `Classifier.ts`, `RuleRiskAssessor.assess` | rules in code, not the model. Vulnerabilities and hotspots are never repaired unattended |
| 7 | Plans and tasks | `RepairPlanner.ts`, `TaskGraph`, `FileTaskRegistry` | two tasks on one file run one after the other |
| 8 | Worktree and branch | `WorkspaceManager.create` | branch `nightguard/<runId>/...`; the target checkout is not touched |
| 9 | Repair | `RepairStage.run`, `CliTirionAdapter.buildArgs` | `tirion --prompt - --cd <worktree> --mode build --prompt-permission-mode fail-on-ask ...` |
| 10 | Scope check | `ChangeDetector.ts` | a change outside the plan's files is `CHANGE_OUT_OF_SCOPE` |
| 11 | Install, build, tests, regression | `VerificationPipeline.verify` | baseline tests run once in a clean checkout |
| 12 | First SonarQube scan | `SonarAnalysis.analyse` | quality gate of the repair branch |
| 13 | Second scan, is the issue gone? | `TirionRepairService.checkIssueResolved`, `src/repair/fullScan.ts` | branch `nightguard-full/...` |
| 14 | Decision | `DefaultAcceptancePolicy.decide` | pure code; every check must pass |
| 15 | Commit, push, draft PR | `PublishStage.run`, `PrService.createForAcceptedTask` | author "NightGuard AI"; never the default branch, never force |
| 16 | Persistence | `FileStateStore`, checkpoints, `ledger.json` | state is saved before the event is written |
| 17 | Recovery | `DefaultRecoveryService`, `WorkflowEngine.resume` | finished tasks are kept; an interrupted repair starts again as the next attempt |
| 18 | Report | `ReportBuilder`, `ReportRenderer` | `report.md`, `report.json`, `report.html`; written by code even if the reporter agent fails |

Omega concepts used: agents with a handoff allowlist (compare cookbook recipe 45), a planner and an independent verifier
(46), a coding-agent CLI as supervised worker (52), durable runs. Crash recovery (39) and scheduling (41) solve the same
problems as those recipes but are **NightGuard's own code** (`src/recovery/`, `src/runtime/Scheduler.ts`), not Omega's
workflow runner or `omega durable-task`. Say it that way if a judge asks.

### 3.2 What must stay alive, and what talks to the outside

| Must stay alive for the whole run | Uses the network |
| --- | --- |
| Windows (no sleep), the WSL2 VM, the detached `node .../dist/cli.js run --internal-child` process | GitHub API and `git push` |
| Ollama, if a local model is used | SonarQube Cloud API and the scanner |
| | model provider, npm registry (install, scanner download) |

Not needed: the Claude session, the terminal that started the run, a browser.

---

## 4. Prepare the laptop

Rule for every step: run it, compare with "Expected", and stop at the first difference. Unless a step says PowerShell,
commands run in the **Ubuntu** terminal as the normal user, never as root.

### 4.1 Windows

1. **NVIDIA driver.** Install the current Windows driver from NVIDIA. Ollama needs driver 550 or newer **[official]**. Do
   not install a Linux NVIDIA driver inside WSL; the Windows driver serves both.
2. **WSL2 and Ubuntu.** In PowerShell **as administrator** (the only step that needs it):

   ```powershell
   wsl --install
   ```

   Restart, open "Ubuntu", create a user. If WSL is already there, use `wsl --list --online` and
   `wsl --install -d <DistroName>`. Check in PowerShell; the version must be 2:

   ```powershell
   wsl --list --verbose
   ```

3. **Keep WSL alive and give it memory.** By default WSL gets half of the memory, and stops an idle distribution after 15
   seconds and an idle VM after 60 seconds **[official]**. Put this in `%UserProfile%\.wslconfig` (keep existing lines):

   ```ini
   [general]
   instanceIdleTimeout=-1

   [wsl2]
   memory=24GB
   vmIdleTimeout=86400000
   ```

   Then, in PowerShell: `wsl --shutdown`, and open Ubuntu again. **Also keep one Ubuntu window open for the whole run.**
   The settings are the second line of defence.
4. **No sleep.** Plug in the charger. In PowerShell (changes only the "plugged in" values):

   ```powershell
   powercfg /change standby-timeout-ac 0
   powercfg /change hibernate-timeout-ac 0
   ```

   In Settings, set "closing the lid" to do nothing when plugged in, or leave the lid open. Pause Windows Update for the
   day. Write down the old values if you want to restore them.
5. **Heat and network.** Hard, flat surface, free air vents, performance profile. Prefer a cable or a strong Wi-Fi signal;
   no VPN that disconnects, no phone hotspot.

### 4.2 Ubuntu packages, Node.js, pnpm

```bash
sudo apt update && sudo apt install -y git curl build-essential bubblewrap gh jq
git --version && bwrap --version && gh --version | head -1 && nvidia-smi
```

Expected: git 2.30 or later, versions of `bwrap` and `gh`, and a table that names the RTX 5070. `bubblewrap` is Tirion's
sandbox on Linux **[official]**. If `nvidia-smi` fails: update the Windows driver, `wsl --shutdown`, try again. A run with
a hosted model does not need the GPU.

Node.js must be **22.18 or later** (`package.json` `engines`, `doctor`). With [nvm](https://github.com/nvm-sh/nvm):

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.42.0/install.sh | bash
printf '. "$HOME/.nvm/nvm.sh"\nexport PATH="$HOME/.local/bin:$PATH"\n' > ~/ng-env.sh
grep -q ng-env.sh ~/.bashrc || echo '. ~/ng-env.sh' >> ~/.bashrc
. ~/ng-env.sh
nvm install 22 && nvm alias default 22
corepack enable
node -v
```

Expected: `v22.18.0` or higher. `which node` must not start with `/mnt/c/`; that would be the Windows Node.js.

**For a Claude session:** its shell commands may run without `.bashrc`. Start each command with `. ~/ng-env.sh;` when `node`, `tirion` or
`nightguard` is not found.

### 4.3 NightGuard

Clone into the Linux home directory, **not** under `/mnt/c`: file access there is slow.

```bash
cd ~ && git clone https://github.com/GuruPrasannaaManikandan/Night-Guard-AI.git
cd ~/Night-Guard-AI && git log -1 --format='%H %s'
COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --frozen-lockfile
pnpm build
```

Expected: the current `main` commit (note it), "Done in ...", and no output from the compiler. A warning about ignored
build scripts of `esbuild` is normal.

Make a `nightguard` command (the package is private and not on npm):

```bash
mkdir -p ~/.local/bin
printf '#!/bin/sh\nexec node "$HOME/Night-Guard-AI/dist/cli.js" "$@"\n' > ~/.local/bin/nightguard
chmod +x ~/.local/bin/nightguard
nightguard --version
```

Expected: `0.1.0`. If "command not found": `. ~/ng-env.sh` ([4.2](#42-ubuntu-packages-nodejs-pnpm)).

Optional check of the machine (about 1 minute, stand-in services, no tokens): `pnpm test`. Expected on Linux at `9a9da9f`:
626 passed, 16 skipped.

---

## 5. Models: Tirion, Ollama/Qwen, Omega

Two programs need a model, and they are configured **separately**:

| Program | Configured in | Needs |
| --- | --- | --- |
| Omega agents (scout, planner, verifier, reporter) | `OMEGA_MODEL` or `omega.model`, as `vendor:model` | reliable tool calls; small prompts |
| Tirion (writes the repairs) | `~/.tirion/config/user-settings.toml` through `/setup` | a capable coding model and a large context |

### 5.1 Which model: decision

| Profile | Omega | Tirion | Use it when |
| --- | --- | --- | --- |
| **A (start here)** | `gemini:gemini-3.1-flash-lite` | Google Gemini API, `gemini-3.1-flash-lite` | first real repair. Tirion with this model made the one real repair we have (F13) |
| B, mixed | `ollama:qwen3.5:4b` | as in A | profile A works, but the daily request limit is too low for a night |
| C, fully local | `ollama:qwen3.5:4b` | Qwen through Ollama ([5.4](#54-tirion-with-a-local-model)) | only if it passed 9.2 and 9.3 on this laptop |

Any other provider that both programs support is fine, e.g. `openai:` or `anthropic:` for Omega. **[unverified]**: no real
model has ever driven NightGuard's Omega agents, in any profile.

**Cost.** Tirion is free in beta, Omega is open source, SonarQube Cloud is free for public projects, Ollama runs locally
**[official]**. Model use may cost money. Gemini 3.1 Flash-Lite has a free tier (paid: $0.25 per million input and $1.50 per
million output tokens) **[official]**, but it is **not unlimited**: requests per minute and per day are limited per project,
and Google may use free-tier content to improve its products. That is acceptable for a public repository only. Look up your
own limits in [AI Studio](https://aistudio.google.com/rate-limit) and compare them with the trial
([9.3](#93-thirty-minute-trial)). If billing is on, set a budget limit first.

### 5.2 Install and set up Tirion

Tirion is Sonar's coding agent. It exists as a desktop app and as a terminal app; both share settings and sessions. NightGuard
uses only the terminal program, in its headless form `tirion --prompt`. The desktop app is good for the video.

```bash
curl -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh | sh -s -- --no-app
. ~/ng-env.sh
tirion --version
tirion doctor --linux-sandbox
```

Expected: a version, and `linux-bwrap` as the sandbox. NightGuard's command line was tested with **0.6.0.998**, the newest
release on 2026-12-22. If a newer one misbehaves, add `--version 0.6.0.998` after `--no-app`. Do not update during a run.

Set it up interactively, by the person who owns the key:

```bash
cd ~/Night-Guard-AI && tirion
```

- **Provider / Model**: profile A, or another. Paste the key only here, never into a chat.
- **Access**: `Workspace`, the default. NightGuard does not pass `--access`, so the start-up level applies. With `Manual`,
  every edit would need a person and every repair would fail.
- **SonarQube**: connect it if your organisation offers "Vortex", otherwise Skip. It is useful for section 14 and not needed
  by NightGuard.
- **Session traces**: "Not now". A trace holds prompts and code. Usage data is on by default and can be turned off.

Check:

```bash
tirion auth status
tirion doctor --probe
tirion --prompt "Reply with exactly: OK" --mode ask --timeout 60; echo "exit $?"
```

Expected: your provider with a source, no `error` row, then `OK` and `exit 0`.

**What NightGuard passes to Tirion [code].** The process gets `PATH`, `HOME` and temporary-directory variables, plus only
those of `TIRION_CREDENTIALS_JSON`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY` that are set.
So these do **not** reach it: `TIRION_HOME`, `OLLAMA_HOST`, `OLLAMA_NUM_CTX`, `TIRION_SESSION_EXPORT_FILE`, `TIRION_VORTEX_*`.
Everything else must be in Tirion's settings file in the default home `~/.tirion`.

### 5.3 Ollama and Qwen

Only for profiles B and C.

```bash
curl -fsSL https://ollama.com/install.sh | sh
ollama -v
curl -s http://localhost:11434/api/version
```

If the last command fails, run `ollama serve` in a second terminal that stays open. The RTX 5070 is on Ollama's list of
supported GPUs **[official]**.

Sizes from the [Ollama library](https://ollama.com/library) on 2026-12-22. The download must fit in 8 GB **together with** the
context memory.

| Tag | Download | Verdict for 8 GB VRAM |
| --- | --- | --- |
| `qwen3.5:4b` | 4.0 GB | **fits, with room for context. Recommended for Omega.** Too weak to be trusted with repairs **[inference]** |
| `qwen3:8b` | 5.2 GB | fits with a small context; its maximum is 40K tokens |
| `qwen3.5:9b` | 7.6 GB | no room for context; part runs on the CPU. First candidate for Tirion in profile C |
| `qwen3-coder:30b` | 19 GB | mostly on the CPU, needs `memory=24GB` or more. Better coder, much slower. Second candidate |
| `qwen3.5:27b`, `qwen3.6:27b`, `gpt-oss:20b` | 14-20 GB | not recommended on this laptop |

These verdicts are **[inference]** from file sizes. Measure:

```bash
ollama pull qwen3.5:4b
ollama run qwen3.5:4b "Reply with exactly: OK"
ollama ps
nvidia-smi
```

Expected in `ollama ps`: `100% GPU` under PROCESSOR. A CPU share means it does not fit and is several times slower.

**Context.** Below 24 GB VRAM, Ollama's default context is only **4K tokens** **[official]**, and NightGuard sets no other
value for Omega **[code]**. A longer conversation is cut without an error. The scout's requests measured 4-5.4 KB, which fits.
The reporter's do not: `get_run_summary` returns the whole report. That is not fatal, because the final report is written by
code, but the narrative may be missing. Raise the default on the server:

```bash
sudo systemctl edit ollama
```

```ini
[Service]
Environment="OLLAMA_CONTEXT_LENGTH=16384"
Environment="OLLAMA_KEEP_ALIVE=-1"
```

```bash
sudo systemctl restart ollama
```

If you started Ollama by hand: `OLLAMA_CONTEXT_LENGTH=16384 OLLAMA_KEEP_ALIVE=-1 ollama serve`. `KEEP_ALIVE=-1` keeps the
model loaded; without it a cold start can exceed the 30-second probe in step 3 of [3.1](#31-the-steps-and-the-code-behind-them-code).

### 5.4 Tirion with a local model

Tirion's requests "run to well over 10,000 tokens before your first word", and it asks Ollama for 65,536 tokens unless
`num_ctx` is set **[official]**. That does not fit in 8 GB, so set it, in `~/.tirion/config/user-settings.toml`:

```toml
[provider_profiles.ollama]
authentication = { primary = { source = "none" } }
num_ctx = 32768

[model_profiles.local]
provider_profile = "ollama"
base_model = "qwen3.5:9b"

[roles]
build = "local"
```

```bash
tirion config validate
tirion doctor --probe
```

- Raise `tirion.timeoutSec` in NightGuard's configuration to 1800 (maximum 3600); a slow model needs it.
- **[unverified]** NightGuard's check `tirion.auth` expects `tirion auth status --json` to report a status other than
  `not_configured`. Nobody has tried it with a server that needs no key. If only this check fails while
  `tirion doctor --probe` passes, that is a NightGuard defect (`authConfigured` in `TirionAdapter.ts`): fix it properly. **Do
  not** set a dummy `TIRION_CREDENTIALS_JSON` to silence it.
- Give up on profile C when a repair of a simple issue takes more than 15 minutes, or two of three simple issues fail.

### 5.5 Omega

`pnpm install` already installed the only Omega package NightGuard uses: **`@future-agi/omega-core` 1.9.0**, pinned. You do
not need `@future-agi/omega` (its CLI), `omega-sdk` or `omega-memory`. **Never install anything from the `@omega` scope**; the
official page warns about it.

Omega's model is `vendor:model`. Verified against the installed version: `openai:`, `anthropic:`, `gemini:` (key
`GEMINI_API_KEY` or `GOOGLE_API_KEY`), `openrouter:` (`OPENROUTER_API_KEY`), `groq:` (`GROQ_API_KEY`), `ollama:` (no key; reads
`OLLAMA_HOST`). `doctor` reports a missing key by name only for `openai:`; for others the probe fails with the provider's message.

---

## 6. SonarQube Cloud

There are **two** projects with different purposes and opposite settings:

| | Night-Guard-AI | target repository (`demo-target` or a fork) |
| --- | --- | --- |
| Purpose | submission: the gate on `main` | the backlog that NightGuard repairs |
| Analysis method | Automatic Analysis **on** | Automatic Analysis **off**, scanner only |
| Long-lived branches pattern | leave the default | `(branch\|release)-.*\|nightguard-full/.*` |

Why the difference: branch analysis "is not available with automatic analysis" **[official]**, and NightGuard analyses
branches. In the configuration and in SonarQube the pattern is written without the backslashes:

```text
(branch|release)-.*|nightguard-full/.*
```

### 6.1 Project for Night-Guard-AI (the submission gate)

**Human only: Prasanna.** Importing installs SonarQube's GitHub App on the account that owns the repository. Agneay has write
access there, not admin.

1. Open the [sign-up page](https://www.sonarsource.com/products/sonarqube/cloud/signup-free/), choose GitHub, sign in.
2. Create the organisation by importing the personal GitHub account. Under repository access choose **only**
   `Night-Guard-AI`. Choose the Free plan.
3. Select the repository and start the analysis. Automatic Analysis then analyses `main`.
4. Set the **new code definition** when the project asks for it (button "Set New Code Definition"): "Previous version".
5. **Do not change the quality gate.** The event pages speak of "the event's quality gate" without naming it. The default is
   the built-in, read-only "Sonar way", and custom gates need a paid plan **[official]**. That the default is the event's gate
   is an **[inference]**: ask in the Discord if in doubt.
6. **Cause a second analysis.** The gate stays "Not computed" after the first one **[official]**. Any merged PR does it, for
   example the one that adds this document.
7. Note the project key and check:

```bash
KEY=<project key shown in SonarQube>
curl -s "https://sonarcloud.io/api/qualitygates/project_status?projectKey=$KEY" | jq .projectStatus.status
```

Expected: `"OK"`. `"NONE"`: not computed, repeat step 6. `"ERROR"`: open the project, read the failed condition and **fix the
code**, preferably with Tirion ([14](#14-genuine-tirion-development-work)). Never mark issues as false positives or exclude
files to pass.

The link for the submission is `https://sonarcloud.io/project/overview?id=<project key>`. Open it in a private window: it must be
visible without signing in.

Also look at the issues and the security hotspots. The scorecard gives points when "the quality gate passes on real code".

### 6.2 Project for the target

`Chetan-Kumar-G/demo-target` is ready. Read without an account on 2026-12-23: 68 open issues in 27 files, Automatic Analysis
off, the pattern above set, gate `OK`. What is missing is **access**:

| Option | Do this | Good because | Watch out |
| --- | --- | --- | --- |
| **1. Shared original** | Chetan invites Agneay to the repository with write access, and to the SonarQube organisation with permission to browse and to run analyses | everything else is configured | the GitHub token must be a **classic** one, see [7.1](#71-tokens) |
| **2. Fork** | Agneay forks it and imports the fork into his own SonarQube organisation | independent of others; fine-grained token works | all SonarQube settings below are on you |

The FAQ allows a sample project or a fork. Never share a token between people; each person creates their own.

For a fork, in this order:

1. Fork on GitHub, import the fork in SonarQube, wait for the first analysis. It must show about 68 issues.
2. **Administration → Analysis Method**: turn Automatic Analysis off.
3. In the project's branch settings, set the long-lived branches pattern given above, **before** the first NightGuard run. The
   type of a branch is decided by its first scan and cannot be changed later.
4. Keep the default quality gate. Set the new code definition.
5. When the clone ([7.2](#72-clone-the-target-and-let-git-sign-in)) and `.env` ([7.4](#74-environment-variables)) exist: analyse `main` once
   more, so that the gate is computed. The command line overrides Chetan's keys in `sonar-project.properties`, and the scanner gets only
   the one token it needs:

```bash
cd ~/demo-target
SONAR_TOKEN=$(grep '^SONAR_TOKEN=' ~/nightguard-work/.env | cut -d= -f2-) \
  npx --yes @sonar/scan@5.1.0 -Dsonar.organization=<org> -Dsonar.projectKey=<key> -Dsonar.host.url=https://sonarcloud.io
```

### 6.3 Why two scans, and what the results mean [code]

SonarQube has short-lived and long-lived branches. On a short-lived branch it computes a gate but lists only new issues; an old
issue that is still in the code is **not** shown there. On a long-lived branch it lists everything, but the first scan has no
gate. So NightGuard scans twice: `nightguard/<run>/...` (short-lived) for the gate, and `nightguard-full/<run>/...` (long-lived)
to see whether the issue is gone. Measurements: `docs/evidence/spikes/sonar-branches.md`. **NightGuard has not made this second
scan for real yet**; check it in the first repair.

| Result | Meaning | Accepted? |
| --- | --- | --- |
| Quality gate `passed` | the change breaks no gate condition. Says **nothing** about the issue | needed, not enough |
| `issueResolution.resolved: "yes"` | the full scan lists everything and the issue is not in it | needed, not enough |
| `"no"` → `issue_not_resolved` | the issue is still there | no |
| `"inconclusive"` → `issue_resolution_inconclusive` | it could not be decided: wrong branch pattern, failed scan, incomplete list | no |

If **every** task ends `issue_resolution_inconclusive`, the pattern is wrong. Stop, fix it, start a new run.

---

## 7. GitHub, target repository and configuration

### 7.1 Tokens

| Situation | Token type | Settings |
| --- | --- | --- |
| Target belongs to **you** (fork) | fine-grained | only that repository; Contents read and write, Pull requests read and write, Metadata read. Expires in 7 days |
| You are a **collaborator** on somebody's personal repository | classic | scope `public_repo` only, expires in 7 days |

GitHub states that fine-grained tokens cannot be used for repositories where you are only a collaborator **[official]**. A
classic token with `public_repo` reaches **all** your public repositories: delete it after the event.

SonarQube token: your account → security settings → generate. It needs access to the target project only.

### 7.2 Clone the target and let git sign in

```bash
cd ~ && git clone https://github.com/<owner>/demo-target.git
git config --global credential.https://github.com.helper '!gh auth git-credential'
cd ~/demo-target && npm ci && npm run build && npm test
git status --short
```

Expected: build and tests pass, and `git status` prints nothing. `gh` answers git with the `GITHUB_TOKEN` that NightGuard passes
on for a push; the token is not written to a file. `doctor` tests it with `git push --dry-run`.

### 7.3 Working directory and configuration

NightGuard works from a directory of its own. **Run every `nightguard` command from it**; `.env`, `runs/` and `.nightguard/`
belong to it.

```bash
mkdir -p ~/nightguard-work && cd ~/nightguard-work
nightguard init --repo ../demo-target --yes
```

Expected: a list with `nightguard.config.json`, `.env.example`, `.gitignore`. Set the project; replace the two placeholders:

```bash
node -e '
const fs = require("fs"), f = "nightguard.config.json", c = JSON.parse(fs.readFileSync(f, "utf8"));
[c.sonar.organization, c.sonar.projectKey] = process.argv.slice(1);
fs.writeFileSync(f, JSON.stringify(c, null, 2) + "\n");
' "<sonar organization key>" "<sonar project key>"
```

Values that matter; the others can stay:

| Key | Default from `init` | For this run |
| --- | --- | --- |
| `repository.path` | from `--repo` | `../demo-target` |
| `sonar.organization`, `sonar.projectKey` | empty | set above |
| `omega.model` | `openai:gpt-4o-mini` | overridden by `OMEGA_MODEL` in `.env` |
| `tirion.timeoutSec` | 900 | 1800 for a local model (at most 3600) |
| `limits.maxConcurrentTasks` | 1 | leave 1 |
| `limits.maxAttempts` | 2 | leave 2 (at most 5) |
| `limits.stopWhenIdle` | `false` | leave `false`, or the run ends when the backlog is empty |
| `limits.rediscoverEveryMinutes` | 60 | leave |
| `github.draftPullRequests`, `createPullRequests` | `true` | leave |
| `verification.buildCommand`, `testCommand` | found in the target | `npm run build`, `npm run test` or similar |

### 7.4 Environment variables

NightGuard reads `.env` in the working directory; variables already set in the shell win. Create it so that no value ends up in
the shell history:

```bash
cd ~/nightguard-work && cp .env.example .env && chmod 600 .env && nano .env
```

**Trap:** the copied file contains `OMEGA_MODEL=openai:gpt-4o-mini`, and it overrides `omega.model`. Set it to your profile.

| Variable | Purpose | Required | Where to obtain | Secret? |
| --- | --- | --- | --- | --- |
| `GITHUB_TOKEN` | API and push | yes | GitHub → Settings → Developer settings ([7.1](#71-tokens)) | **yes** |
| `SONAR_TOKEN` | issues, gate, scanner | yes | SonarQube Cloud → account → security | **yes** |
| `OMEGA_MODEL` | model of the Omega agents | yes, or `omega.model` | [5.1](#51-which-model-decision) | no |
| `GEMINI_API_KEY` | key for `gemini:` | for profile A | Google AI Studio | **yes** |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY` | keys of other vendors | only for that vendor | the vendor | **yes** |
| `OLLAMA_HOST` | address of Ollama, for Omega only | no | default `http://localhost:11434` | no |
| `TIRION_CREDENTIALS_JSON` | keys for Tirion as JSON | no; prefer Tirion's own `/setup` | you | **yes** |
| `NIGHTGUARD_CONFIG`, `NIGHTGUARD_RUNS_DIR`, `NIGHTGUARD_LOG_LEVEL`, `NIGHTGUARD_REPO` | override configuration | no; leave empty | | no |
| `OMEGA_STORE_KEY` | in the template, but no code in `src/` uses it except to hide it | no | | **yes** |
| `NG_IT_*`, `NG_SONAR_*` | live tests for developers | no | | no |

### 7.5 Doctor

```bash
cd ~/nightguard-work && nightguard config show && nightguard doctor
```

Expected: the configuration with your keys, then 14 rows and `Ready: every required check passed.` (exit 0).

| Row | If it is not PASS |
| --- | --- |
| `node`, `git`, `config` | the message names the version or the field |
| `repo` | path in `repository.path`; WARN about the default branch is harmless |
| `github.auth` | token missing, wrong or expired |
| `github.push` | "may not push": permissions of the token. `"git push" cannot`: credential helper of [7.2](#72-clone-the-target-and-let-git-sign-in) |
| `sonar.auth`, `sonar.project` | token; organisation and project key |
| `sonar.branches` | FAIL: pattern or Automatic Analysis, [6.2](#62-project-for-the-target). WARN: the token may not read settings; check the pattern by eye |
| `sonar.scanner` | `npx` does not start: Node.js installation |
| `omega.model` | key or model name; for Ollama: is it running, is the model loaded? |
| `tirion.binary` | set `tirion.binary` to the output of `which tirion` |
| `tirion.auth` | `/setup` in Tirion; for Ollama see [5.4](#54-tirion-with-a-local-model) |

---

## 8. Security and credentials

**Present in `main` at `9a9da9f` [code]:** git gets no secrets, except the GitHub token for commands that talk to the remote
(`src/core/secretEnv.ts`); build, test and npm commands get a minimal environment without tokens; only the scanner gets
`SONAR_TOKEN`; Tirion gets only model keys, never `GITHUB_TOKEN` or `SONAR_TOKEN`; logs, prompts and stored results pass a
redactor; a secret in `nightguard.config.json` is refused; pushes go only to `nightguard/` branches.

**Remaining risks:**

- A `pre-push` hook of the target can read the GitHub token. Use only a target you trust.
- The scanner is started as `npx --yes @sonar/scan` without a fixed version, and it gets `SONAR_TOKEN`. A fix that pins it exists
  on Prasanna's machine and is **not** in `main` yet.
- Two processes that start at the same moment after a crash could both get the repository lock. Same fix, same status. Until it is
  merged: **never start two `run` or `resume` commands at once.**
- The redactor knows the variables of the table above and common token formats. Keys of other vendors (for example
  `OPENROUTER_API_KEY`) are **not** on its list.

**Rules:**

1. Tokens are typed by their owner into `.env`, Tirion's setup or a browser. Never into a Claude conversation, a commit, an issue
   or a screenshot. Blank the screen before opening `.env` while recording.
2. Smallest permission, shortest lifetime, one token per purpose.
3. No administrator rights except for `wsl --install`; no `sudo` for NightGuard, Tirion or npm.
4. If a token was exposed: revoke it first, then replace it in `.env`, then look for where it went.
5. After the event: delete all tokens.

---

## 9. The six-hour run

Four gates. Do not skip one, and do not start the next while one is open.

| Gate | Passed when |
| --- | --- |
| G1 Preflight | every line of [9.1](#91-preflight) is ticked |
| G2 First repair | one task `accepted`, its draft PR correct, `resolved: "yes"` |
| G3 Trial | [9.3](#93-thirty-minute-trial) completed without a systematic failure |
| G4 Start | G1-G3 passed and it is not later than 14:00 IST |

### 9.1 Preflight

```bash
cd ~/Night-Guard-AI && git fetch origin && git status -sb && git rev-parse HEAD origin/main
gh run list -R GuruPrasannaaManikandan/Night-Guard-AI --branch main --limit 1
cd ~/demo-target && git fetch origin && git status --short && git rev-parse HEAD origin/main
cd ~/nightguard-work && df -h ~ | tail -1 && free -g | sed -n 2p
nightguard status; ls .nightguard/locks 2>/dev/null
nightguard doctor
```

- [ ] Night-Guard-AI: both SHAs are equal, and CI of that commit is `success`. After an update: `pnpm install --frozen-lockfile && pnpm build`
- [ ] Target: clean, both SHAs equal
- [ ] 20 GB or more free
- [ ] No run in state `running`; no lock of a living process
- [ ] `doctor`: Ready
- [ ] SonarQube project of Night-Guard-AI: gate `OK` ([6.1](#61-project-for-night-guard-ai-the-submission-gate))
- [ ] Charger, no sleep, one Ubuntu window stays open
- [ ] Model limits looked up ([5.1](#51-which-model-decision))

### 9.2 First genuine repair

Plan first; this repairs nothing:

```bash
cd ~/nightguard-work
nightguard run --dry-run --max-tasks 1
nightguard status
```

Expected: `Run ng-... completed (dry_run)`, and all planned tasks in state `skipped` (a dry run plans the whole backlog, also with
`--max-tasks 1`). This proves that the model calls Omega's tools and that
SonarQube is read. If it ends with "initial discovery failed", see [12.1](#121-problems-and-answers).

Then one repair, in the foreground:

```bash
nightguard run --max-tasks 1
```

Follow it in a second terminal with `cd ~/nightguard-work && nightguard logs --follow`. A single task includes install, build, tests,
a baseline and two scans; allow 30 minutes. With `--max-tasks 1` the run ends by itself when the task is finished.

Check the result yourself, not only the summary:

```bash
RUN=$(ls -d runs/ng-* | tail -1); echo "$RUN"
nightguard status --history
jq '.tasks[] | select(.state != "queued") | {taskId, state, attempt, pullRequest: .pullRequest.url}' "$RUN/state.json"
jq '{decision, reasons, gate: .evidence.qualityGate.status, resolved: .evidence.issueResolution}' "$RUN"/verification/*/result.json
cat "$RUN"/tirion/*.patch
```

- [ ] `state` is `accepted`, `decision` is `accepted`, `resolved` is `yes`
- [ ] The patch is a sensible fix of that one issue, and touches only the planned file
- [ ] The pull request exists, is a **draft**, comes from a `nightguard/...` branch and contains the same change
- [ ] SonarQube shows two new branches, `nightguard/...` and `nightguard-full/...`, the second one as long-lived
- [ ] `main` of the target is unchanged

**If it is not accepted:** a rejected repair is a correct result of the program, but not the proof that is needed. Read `reasons` and
[12.1](#121-problems-and-answers), fix the cause, and repeat. If a second issue is rejected for a reason that lies in the code
(`tests_failed`, `issue_not_resolved`), the model is probably too weak: change the profile. Do not go on to 9.3.

Keep this run directory. A later run does not open a second PR for the same issue while its PR is open.

### 9.3 Thirty-minute trial

```bash
nightguard run --unattended --detach --max-duration 30 --max-tasks 100
```

Expected, with your own id: `Run ng-20261223-... started in the background (pid ...)` and `Log: .../night-shift.log`. Then **close this
terminal** (keep the other window open), wait a minute, and check from a new one that the run is alive:

```bash
cd ~/nightguard-work && nightguard status
```

After 30 minutes:

```bash
RUN=$(ls -d runs/ng-* | tail -1)
nightguard status
cd ~/Night-Guard-AI && pnpm validate-logs ~/nightguard-work/$RUN/nightguard.jsonl && pnpm compare-report ~/nightguard-work/$RUN
```

The trial is passed when all of these hold:

- [ ] The run ended by itself in state `completed`
- [ ] At least two tasks reached a final state, and at least one was accepted
- [ ] No failure that would hit every task: `TIRION_AUTH_MISSING`, `issue_resolution_inconclusive`, `analysis_unavailable`, rate limits
- [ ] Both checks above succeed; exactly one PR per accepted task

**Estimate the night** with the figures of the trial:

- Minutes per task `m` = 30 / finished tasks. Tasks waiting `n` = tasks in state `queued` or `interrupted`. Expected work ≈ `m × n`
  minutes. If that is far below 360, the run will be alive but idle at the end; see [9.5](#95-what-counts-as-six-hours).
- Model requests per finished task × `n` must stay below the daily limit. F13 needed 5 requests for Tirion alone; Omega adds a few per
  task, and a second attempt doubles both.

### 9.4 Start, watch, end

The proposed command is valid; its options were checked against `nightguard run --help` and the limits in `src/contracts/config.ts`:

```bash
cd ~/nightguard-work && nightguard run --unattended --detach --max-duration 420 --max-tasks 100
```

| Part | Effect |
| --- | --- |
| `--unattended` | recorded in the session as unattended |
| `--detach` | the run gets a process of its own and survives the terminal and Claude |
| `--max-duration 420` | ends in order after 420 minutes, **seven** hours. Leaves an hour of margin. Allowed: up to 720. Use `390` when time is short |
| `--max-tasks 100` | at most 100 different tasks; 100 is the hard limit. Retries do not count |

Write the run id down at once:

```bash
RUN_ID=ng-...   # from the output
echo "$RUN_ID started $(date --iso-8601=seconds)" >> ~/nightguard-work/observer.txt
```

**A passive observer.** `heartbeat.json` is overwritten every 15 seconds, so by itself it leaves no history. This loop writes the status
every five minutes to a file **outside** the run. It only reads:

```bash
cd ~/nightguard-work
nohup sh -c 'while :; do nightguard status --run-id "$0" --json | jq -c --arg at "$(date -u +%FT%TZ)" "{observedAt: \$at} + ."; sleep 300; done' \
  "$RUN_ID" >> "observer-$RUN_ID.jsonl" 2>&1 &
echo $! > observer.pid
```

Stop it after the run with `kill "$(cat observer.pid)"`.

**Allowed during the run (reads only):**

```bash
nightguard status --run-id "$RUN_ID"
nightguard logs --run-id "$RUN_ID" --level warn
tail -5 ~/nightguard-work/observer-$RUN_ID.jsonl | jq '{observedAt, state, counts}'
```

**Not allowed:** `stop`, `resume`, a second `run`, editing any file under `runs/`, `.nightguard/` or the target, changing tokens or
models, updating Tirion or Ollama, merging or closing the run's PRs, answering an agent.

Healthy: state `running`, heartbeat younger than 60 seconds, the number of `accepted` and `failed` tasks grows. Failed tasks alone are not
a problem; the report must simply name them. Sick: heartbeat older than 60 seconds, or the same error for every task.

At the end the state is `completed` and `report.md`, `report.json` and `report.html` exist. Exit code 1 with "Accepted, but without a pull
request" means that publishing failed for some tasks: `nightguard resume --run-id "$RUN_ID"` publishes them. Do this **after** you have
saved the evidence ([11](#11-evidence)).

### 9.5 What counts as six hours

The qualifying interval is one **uninterrupted span without human action** in which the agents' process ran.

1. Start: `session.started`. End: `session.completed`, or the last event before anybody touched the run.
2. If the process died and **you** resumed it, that is a touch. Only a span of 6 hours before or after it counts. The spans must not be
   added together.
3. If the laptop slept, the gap is visible in the events. Do not count it.
4. Waiting for the next discovery cycle is part of an unattended run, but it is not work. **Report working time and idle time
   separately.** If the backlog ended after three hours, say so. The FAQ asks for six hours untouched with a log; it does not say how idle
   time is judged **[unverified]**.

Compute it from the raw files; this changes nothing:

```bash
cat > ~/nightguard-work/interval.mjs <<'EOF'
import { readFileSync } from 'node:fs';
const dir = process.argv[2];
const lines = (f) => readFileSync(`${dir}/${f}`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const events = lines('events.jsonl');
const t = (s) => Date.parse(s);
const h = (ms) => (ms / 3_600_000).toFixed(2) + ' h';
let gap = [0, ''];
events.forEach((e, i) => { if (i && t(e.ts) - t(events[i - 1].ts) > gap[0]) gap = [t(e.ts) - t(events[i - 1].ts), events[i - 1].ts]; });
// Time in which at least one repair or verification was in progress; overlaps are counted once.
let busy = 0, end = 0;
for (const [a, b] of lines('history.jsonl').map((r) => [t(r.startedAt), t(r.endedAt)]).sort((x, y) => x[0] - y[0])) {
  busy += Math.max(0, b - Math.max(a, end));
  end = Math.max(end, b);
}
// The session's own end: a report that is written later must not make the run longer.
const last = events.findLast((e) => e.type === 'session.completed' || e.type === 'session.stopped') ?? events.at(-1);
const count = (type) => events.filter((e) => e.type === type).length;
console.log('first event      ', events[0].ts, events[0].type);
console.log('end of session   ', last.ts, last.type);
console.log('elapsed          ', h(t(last.ts) - t(events[0].ts)));
console.log('working on tasks ', h(busy));
console.log('longest silence  ', h(gap[0]), 'after', gap[1]);
console.log('resumes (touches)', count('recovery.started'), ' stop requests', count('session.stopped'));
EOF
node ~/nightguard-work/interval.mjs ~/nightguard-work/runs/$RUN_ID
```

The run qualifies when `elapsed` is 6.00 h or more, resumes and stop requests are 0, and the longest silence is explained: up to one hour
is the normal wait for the next discovery cycle when nothing is left to do.

### 9.6 If the run fails

| What happened | Do |
| --- | --- |
| The same error for every task in the first 30 minutes | `nightguard stop --run-id "$RUN_ID"`, keep the directory, fix the cause, start a **new** run |
| The process is gone (heartbeat old, `ps -p $(jq .pid runs/$RUN_ID/pid.json)` empty) | save a copy, then `nightguard resume --run-id "$RUN_ID" --detach`. The six hours start again |
| The laptop slept or lost power | as above |
| Network or provider was away for some minutes | leave it. Failed tasks are retried after 30 seconds and 2 minutes, up to `maxAttempts` |
| Model quota used up | the remaining tasks fail one after the other. Stop, change the profile, new run |
| Six hours are over but the run failed or did nothing | it is **not** a success. Report it as it is, and repeat if time allows |

---

## 10. Pull-the-plug test

**A separate run, never the six-hour run.** Judges may repeat it. Meaning of a restart **[code]**: finished tasks keep their result and
their PR; the interrupted repair starts again in a clean worktree as the next attempt; it is not continued in the middle of a file. Omega's
own recipe behaves the same way: the step that was running runs again.

For a clean demonstration the target needs open issues that have no open NightGuard PR yet.

1. Start: `nightguard run --unattended --detach --max-tasks 4 --max-duration 120`, and note `RUN_ID`.
2. Wait until `nightguard status` shows **at least one `accepted`** and **one `running`** task.
3. Copy the state, and pull the plug:

   ```bash
   cd ~/nightguard-work
   nightguard status --run-id "$RUN_ID"
   PID=$(jq .pid "runs/$RUN_ID/pid.json")
   kill -9 "$PID"; pkill -9 -f "tirion --prompt"
   sleep 2; ps -p "$PID" || echo "process $PID is gone"
   cp "runs/$RUN_ID/state.json" ~/nightguard-work/state-at-kill.json
   ```

   Closing the terminal is not enough: a detached run survives that on purpose.
4. Show the plan, then resume:

   ```bash
   nightguard resume --run-id "$RUN_ID" --dry-run
   nightguard resume --run-id "$RUN_ID" --detach
   ```

   The plan prints, for example (from a test with stand-in services):

   ```text
   Recovery plan for ng-20261222-180516-6316f5 (from checkpoint #10):
     Outcome: recovered
     Finished before, kept: 1
     To resume: 1
       - t-5d39b72c3fc44e38 (restart_stage)
   ```

   For up to 60 seconds after the kill, `status` may still say `running`; the age of the heartbeat shows the truth.
5. Wait until the state is `completed`, then prove it:

   ```bash
   cd ~/Night-Guard-AI
   node --experimental-strip-types scripts/check-recovery.ts ~/nightguard-work/runs/$RUN_ID ~/nightguard-work/state-at-kill.json
   ```

   Expected: every criterion passes. It checks that tasks accepted before the kill were not executed again, that the interrupted task kept
   its id with the next attempt, and that the report lists the recovery. Also check that each task has one PR:
   `gh pr list -R <owner>/demo-target --state all --search "nightguard:task=<taskId>"`.

`scripts/pull-the-plug.sh` does steps 2-5 as a **rehearsal** (`cd ~/nightguard-work && RUN_ID=... ~/Night-Guard-AI/scripts/pull-the-plug.sh`). It
writes its notes into the run directory. For the video, do the steps by hand.

---

## 11. Evidence

### 11.1 What a run leaves

| File in `runs/<runId>/` | Content |
| --- | --- |
| `events.jsonl` | every event with number and time. **The primary proof** |
| `night-shift.log`, `nightguard.jsonl` | the readable and the structured log |
| `state.json`, `checkpoints/`, `ledger.json`, `history.jsonl` | state, checkpoints, finished external actions, attempts |
| `heartbeat.json`, `pid.json` | last sign of life, process id |
| `prompts/`, `tirion/`, `stage-outputs/` | what Tirion was asked, its result files and patches |
| `verification/`, `sonar-full/` | logs and results of build, tests and both scans |
| `recovery/` | after a resume only |
| `report.md`, `report.json`, `report.html`, `narrative.json` | morning report |

### 11.2 Freeze it first

Directly after the end, before anything else, also before `resume`:

```bash
cd ~/nightguard-work && mkdir -p evidence
tar -czf "evidence/$RUN_ID.tar.gz" "runs/$RUN_ID" "observer-$RUN_ID.jsonl"
(cd "runs/$RUN_ID" && find . -type f -print0 | sort -z | xargs -0 sha256sum) > "evidence/$RUN_ID.sha256"
sha256sum "evidence/$RUN_ID.tar.gz" | tee "evidence/$RUN_ID.tar.gz.sha256"
chmod -R a-w "runs/$RUN_ID"
```

Copy `evidence/` to a second disk or a private cloud folder. `nightguard report` writes into the run directory, so give it another place:
`nightguard report --run-id "$RUN_ID" --out ~/nightguard-work/report-copy`. If you must resume the run to publish PRs, do it after
`chmod -R u+w "runs/$RUN_ID"`; the archive keeps the original.

**Never** edit, reorder, trim or regenerate a file, change a time, or join two runs. The rules name disqualification for faked logs.

### 11.3 Put the log into the repository

The event asks for the log in a `runs/` folder of the repository. `.gitignore` excludes `runs/*` so that this is always a decision. Look for
secrets first; neither search may print a file name:

```bash
cd ~/nightguard-work
( set -a; . ./.env; set +a; for v in GITHUB_TOKEN SONAR_TOKEN GEMINI_API_KEY OPENAI_API_KEY ANTHROPIC_API_KEY GOOGLE_API_KEY; do
    s=$(printenv "$v"); [ -n "$s" ] && grep -rlF -- "$s" "runs/$RUN_ID" && echo "FOUND $v"; done; true )
grep -rlE 'gh[pousr]_[A-Za-z0-9]{20,}|github_pat_|sq[pua]_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{30,}' "runs/$RUN_ID"
du -sh "runs/$RUN_ID"
```

If something is found: do not commit, revoke the token, tell the team. Otherwise commit through a pull request:

```bash
cd ~/Night-Guard-AI && git fetch origin && git switch -c evidence/six-hour-run origin/main
mkdir -p "runs/$RUN_ID"
cp -a ~/nightguard-work/runs/$RUN_ID/{events.jsonl,night-shift.log,nightguard.jsonl,history.jsonl,state.json,heartbeat.json,pid.json,report.md,report.json,report.html} "runs/$RUN_ID/"
cp -a ~/nightguard-work/evidence/$RUN_ID.sha256 "runs/$RUN_ID.sha256"
git add -f "runs/$RUN_ID" "runs/$RUN_ID.sha256" && git status --short
```

If the whole directory is small (below about 20 MB), copy it completely instead. If you commit a selection, say so in the PR and keep the
archive for the judges. The logs contain local paths with your Linux user name.

---

## 12. Troubleshooting and recovery

### 12.1 Problems and answers

| Symptom | Cause | Answer |
| --- | --- | --- |
| `Prerequisites failed, no run was started` | a `doctor` row | [7.5](#75-doctor) |
| `OMEGA_INIT_FAILED ... liveness probe failed` | wrong key or model; Ollama not running or loading for more than 30 s | `ollama run <model> "OK"` first, `KEEP_ALIVE=-1`; check the key |
| `initial discovery failed` | the model did not call its tools, or SonarQube was away | up to `maxAttempts` tries are made. Then use a stronger Omega model |
| `agent verifier did not call run_verification` | the model missed its tool call; the attempt is repeated | if it happens often: stronger Omega model |
| `TIRION_NOT_INSTALLED` | `tirion` is not on the PATH of the run | absolute path in `tirion.binary` |
| `TIRION_AUTH_MISSING` | no provider in `~/.tirion` | `/setup`. A key in a shell variable is not passed on, except the five of [5.2](#52-install-and-set-up-tirion) |
| `TIRION_PERMISSION_DENIED`, task `awaiting_human_review` | Tirion asked for something nobody can allow | read `tirion/*.stderr.log`. Access level `Workspace`, `bubblewrap` installed? Do not weaken `permissionMode` |
| `TIRION_TIMEOUT` | slow model | raise `tirion.timeoutSec`, or a faster model |
| `no_change` | Tirion found no safe fix | normal for hard issues |
| `CHANGE_OUT_OF_SCOPE` | Tirion changed other files | correctly rejected |
| `analysis_unavailable` | the scanner failed | `verification/*/sonar-scan.stderr.log`; often Automatic Analysis is still on |
| `quality_gate_unavailable` | gate not computed | [6.2](#62-project-for-the-target), steps 4 and 5 |
| `issue_resolution_inconclusive` everywhere | branch pattern | [6.3](#63-why-two-scans-and-what-the-results-mean-code) |
| `RUN_LOCKED` (exit 6) | another run is alive | `nightguard status`. Never delete a lock of a living process |
| `PR_CREATE_FAILED`, exit 1 | push or API refused | fix the token, then `resume`; it publishes what is missing |
| Everything stops when the last terminal closes | WSL shut down | [4.1](#41-windows), step 3 |
| 429 / quota errors | limit of the provider | another profile or paid tier with a budget limit |

Exit codes: 0 success, 1 failed or something unpublished, 2 usage, 3 configuration or prerequisite, 4 run not found, 5 state unusable, 6
locked, 130 forced by a second Ctrl+C.

### 12.2 Recovery rules

1. **Look first**: `nightguard status`, then `nightguard resume --run-id <id> --dry-run`. The dry run works on a copy.
2. A graceful end is `nightguard stop --run-id <id>`. A run that was stopped can be resumed.
3. Resume with the **same** run id. A new `run` starts a new night, and does not finish the old one.
4. A resumed run gets a new full time window.
5. `RECOVERY_UNSAFE` or `STATE_CORRUPT` (exit 5): stop. Keep the directory, do not repair JSON by hand, start a new run.

---

## 13. Instructions for Agneay's Claude session

> Paste this section, or point Claude to this file, at the start.

You are helping Agneay to run NightGuard AI. Read this whole file first. Then work through it in order.

**Do:**

1. Check the state of `main`, this file's date and the current time in IST. Compare with [1.1](#11-time-plan-for-23-december-ist).
2. Keep a log in `~/nightguard-work/execution-log.md`: time, step, command, result. Write failures down too.
3. Work through sections 4, 5, 6.2, 7 and 9 one step after the other. After each installation run its check, and stop at the first
   difference.
4. Use Tirion for code changes to this repository ([14](#14-genuine-tirion-development-work)). You may review and test; if you write code
   yourself, it must be disclosed as such.
5. Before the six-hour run, state for each gate G1-G4 whether it is passed, with its evidence.
6. During the run only read. Report every hour at most, and only what the files show.
7. Afterwards freeze the evidence, compute the interval, fill in section 15.

**Without asking** you may: install the packages listed here, clone, build, test, run `doctor`, `--dry-run`, status and log commands, create a
branch and a pull request for documentation or evidence.

**Ask Agneay first:** starting a run that creates pull requests (once per gate G2, G3, G4), anything that costs money, `stop` or `resume` of the
six-hour run, `sudo` beyond this file.

**Only a human may:** create accounts, enter or create tokens, install the GitHub App, change SonarQube settings, approve and merge PRs, submit.
Name the exact action and the reason, and wait. Work on something independent meanwhile.

**Never:** ask for or print a secret, read `.env` aloud, weaken a quality gate, a test or `permissionMode`, set dummy credentials to pass a check,
force-push, push to `main`, merge your own PR, delete branches, edit files under `runs/`, call something successful without the evidence in this
file, or continue a broken run while reporting success.

**When something blocks you:** stop that stage, keep the logs, and report: what failed, the exact message, what you tried, the one action needed
and from whom.

**About staying awake.** You do not carry the run. `--detach` makes NightGuard an independent process with its own state; it goes on when this
session ends, is closed or reaches a limit. You cannot act when your session is not running, so do not promise to watch all night. Do not keep a chat
busy to simulate activity: it proves nothing. To continue in a new session, read `execution-log.md` and run `nightguard status`.

---

## 14. Genuine Tirion development work

Purpose: useful improvements that Tirion really makes, on its own branch, tested and reviewed. **Not** changes made to look busy. Do this before or
after the six-hour run, never during it: a rebuild of `dist/` would change the program under the run. Use a second clone if you must work in
parallel.

Candidates, found by reading the code:

| # | Work | Where | Why it matters |
| --- | --- | --- | --- |
| 1 | Fix what the first SonarQube analysis of this repository reports | project from [6.1](#61-project-for-night-guard-ai-the-submission-gate) | "SonarQube issues are found and fixed where you can see it" is on the scorecard |
| 2 | Return a compact summary to the reporter model instead of the full report | `get_run_summary` in `src/agents/tools.ts` | with a long night the report does not fit into a local model's context |
| 3 | Make the 30 s probe timeout configurable | `OmegaRuntimeFactory`, `src/config/schema.ts` | a local model that has to load can miss it |
| 4 | Name the missing key for every vendor, not only `openai:` | `omega.model` check in `src/cli/commands/doctor.ts` | clearer set-up errors |
| 5 | Hide the keys of all supported vendors in logs | `SECRET_ENV_KEYS` in `src/logging/Redactor.ts` | e.g. `OPENROUTER_API_KEY`, `GROQ_API_KEY` |
| 6 | End-to-end test of Ctrl+C on Linux | `tests/e2e/` | listed as open in `docs/evidence/05-pr4-integration.md` |

Start with 1, then 5. How to work:

```bash
cd ~ && git clone https://github.com/GuruPrasannaaManikandan/Night-Guard-AI.git ng-dev && cd ng-dev
COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --frozen-lockfile
git switch -c fix/<topic>
tirion
```

In Tirion: `/ask` about the code, `/build <the task, with its acceptance test>`, `/diff`, `/review`. Then in the shell `pnpm validate`, commit,
push, open a PR, and let a teammate approve it. If SonarQube checks ("Vortex") are available to your organisation, connect them with
`/config vortex`; Tirion then analyses its change before it finishes.

**Keep the proof** with `/export ./tirion-export` in the session: it writes `session.html`, `session.json` and more, with secrets masked. Read it before
sharing. Note in the PR: Tirion version, model, what Tirion did and what a person or another tool did.

---

## 15. Morning report template

The project has its own `report.md`. This one is for the team. Collect the numbers from the files:

```bash
cat > ~/nightguard-work/summary.mjs <<'EOF'
import { existsSync, readFileSync, readdirSync } from 'node:fs';
const dir = process.argv[2];
const read = (f) => JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
const s = read('state.json');
const tasks = Object.values(s.tasks);
const by = {};
for (const t of tasks) by[t.state] = (by[t.state] ?? 0) + 1;
const v = `${dir}/verification`;
const results = (existsSync(v) ? readdirSync(v) : []).filter((d) => existsSync(`${v}/${d}/result.json`)).map((d) => read(`verification/${d}/result.json`));
const reasons = {};
for (const r of results) for (const x of r.reasons) reasons[x] = (reasons[x] ?? 0) + 1;
console.log('run              ', s.session.runId, s.session.state, s.session.startedAt, '->', s.session.endedAt ?? '-');
console.log('base commit      ', s.session.baseSha);
console.log('issues with plan ', Object.keys(s.issues).length, ' plans', Object.keys(s.plans).length);
console.log('tasks by state   ', JSON.stringify(by));
console.log('tasks attempted  ', tasks.filter((t) => existsSync(`${dir}/prompts/${t.taskId}-1.md`)).length);
console.log('verifications    ', results.length, ' accepted', results.filter((r) => r.decision === 'accepted').length, ' rejected', results.filter((r) => r.decision === 'rejected').length);
console.log('rejection reasons', JSON.stringify(reasons));
console.log('pull requests    ', tasks.filter((t) => t.pullRequest).map((t) => t.pullRequest.url).join('\n                  ') || 'none');
EOF
node ~/nightguard-work/summary.mjs ~/nightguard-work/runs/$RUN_ID
grep sonar.issues_retrieved ~/nightguard-work/runs/$RUN_ID/events.jsonl | head -1 | jq .data
```

"Inconclusive" is the number of `issue_resolution_inconclusive` in the rejection reasons.

```markdown
# Morning report, <date>, written by <name>

## Verified (each with its file or link)
- Night-Guard-AI `main`:                    CI:
- Laptop, Windows / Ubuntu / Node / driver:
- Tirion version, provider, model:
- Omega: @future-agi/omega-core 1.9.0, model:
- SonarQube project of Night-Guard-AI, gate, time checked:
- First real repair: run, issue, PR, accepted?
- Six-hour run id:
  - first event / last event (UTC):          elapsed:          working:          longest silence:
  - resumes and stop requests (must be 0):
  - issues found / plans / attempted / accepted / rejected / inconclusive / failed:
  - pull requests:
  - archive and its SHA-256:
- Pull-the-plug run id, result of check-recovery:

## Estimates and assumptions (not verified)
-

## Failed operations, also those that were repaired later
-

## Open, with the person who has to act
-

## Submission readiness: ready / not ready, because
-
```

---

## 16. Submission

Deadline: **23 December 2026, 11:59 PM IST** = 18:29 UTC. Submit on the project page of
[WeMakeDevs](https://www.wemakedevs.org/hackathons/nightshift). Check the page again before you rely on this list.

### 16.1 Deliverables

- [ ] Public repository with licence (MIT, present), README, no secrets
- [ ] README explains what the agents do and how to run them, and discloses all AI tools
- [ ] SonarQube Cloud project link; gate on `main` passes **at the time of submission**
- [ ] Log of at least six hours in `runs/`
- [ ] Demo video, at most 3:00 minutes, link works without signing in
- [ ] Feedback form about Tirion and Omega
- [ ] Every team member registered
- [ ] Optional: posts on X **and** LinkedIn that tag Sonar, Future AGI and WeMakeDevs; star Omega on GitHub

After the last merge into `main`, wait for the analysis and check the gate again. A late merge can break it.

### 16.2 README disclosure

The README does not mention other AI tools yet; the FAQ requires it. Proposal; correct it to what is true when you submit:

> **AI tools used.** Most of NightGuard's code was written with Claude Code (see the co-author lines in the history). Tirion was used for
> \<list the PRs\>, and it makes every repair that NightGuard proposes at run time. All changes were reviewed by the team.

### 16.3 Demo video

It must show Tirion, the agents at work and the pull-the-plug test, all real. Cutting waiting time is fine if you say so on screen; a staged
or simulated scene is not.

| Time | Scene |
| --- | --- |
| 0:00-0:20 | the chore: SonarQube backlog of the target, what NightGuard does |
| 0:20-0:55 | Tirion working on NightGuard itself (a real session of section 14), SonarQube result |
| 0:55-1:35 | the agents: `status`, log with handoffs, a Tirion repair, the decision, the draft PR |
| 1:35-2:20 | pull the plug: `kill -9`, `resume --dry-run`, `resume`, finished work kept |
| 2:20-2:50 | the six-hour log with first and last time, the morning report with its failures, the passing gate |
| 2:50-3:00 | what did not work, and the link |

Close `.env`, the mail program and notifications before recording.

---

## 17. Checklists

### 17.1 Machine readiness

- [ ] `wsl --list --verbose`: Ubuntu, version 2; `.wslconfig` set; Ubuntu window open
- [ ] Sleep and hibernation off, charger connected, updates paused, lid open
- [ ] `node -v` ≥ 22.18, not from `/mnt/c`; `pnpm build` clean; `nightguard --version` prints `0.1.0`
- [ ] `tirion --version`, `tirion doctor --linux-sandbox` shows `linux-bwrap`, `tirion doctor --probe` without errors
- [ ] For Ollama: `ollama ps` shows the model with `100% GPU`; context length set
- [ ] `.env` has mode 600; `git push --dry-run` works (part of `doctor`)
- [ ] `nightguard doctor`: Ready
- [ ] 20 GB free

### 17.2 Six-hour run

- [ ] G1 preflight · [ ] G2 first repair accepted, PR checked · [ ] G3 trial passed, night estimated · [ ] G4 not later than 14:00 IST
- [ ] Started from `~/nightguard-work`; run id written down; observer running
- [ ] After 10 minutes: heartbeat fresh, a task `running`
- [ ] Nobody touches anything until the end
- [ ] State `completed`; evidence frozen **before** any other command
- [ ] `interval.mjs`: elapsed ≥ 6.00 h, 0 resumes, 0 stop requests
- [ ] `validate-logs` and `compare-report` succeed
- [ ] Secrets search clean; evidence PR opened

---

## 18. Known gaps and unverified points

| Point | Consequence |
| --- | --- |
| No complete repair with real services has ever run | everything in section 9 may show new defects. Plan time for it |
| Tirion as main building tool is not shown by the history | [2.2](#22-tirion-compliance-an-honest-assessment) |
| No real model has driven the Omega agents | tool calls may be missed; retries exist |
| NightGuard's second scan was never made against the real SonarQube | check in the first repair |
| `tirion.auth` with a server without key | [5.4](#54-tirion-with-a-local-model) |
| Model recommendations for 8 GB are derived from file sizes | measure with `ollama ps` |
| The event's gate is not named on the official pages | assumed to be the default |
| Exact menu names in SonarQube may differ | follow the meaning, then verify with `doctor` and the API |
| How judges see idle time in the six hours | report it separately |
| Contract sign-offs C25-C28 (issue #6) are incomplete | internal; needs the owners, does not block a run |
| This runbook was checked on another Windows PC, by reading code and documentation and with stand-in services; not on the target laptop | correct it by PR when you find a difference |

## 19. References

**Event:** [overview, FAQ, scorecard](https://www.wemakedevs.org/hackathons/nightshift) ·
[rules](https://www.wemakedevs.org/hackathons/nightshift/rules) · [resources](https://www.wemakedevs.org/hackathons/nightshift/resources) ·
[schedule](https://www.wemakedevs.org/hackathons/nightshift/schedule) · [Discord](https://discord.gg/wemakedevs)

**Tirion:** [docs](https://www.tirioncode.com/docs/) · [first task](https://www.tirioncode.com/docs/quickstart/) ·
[providers](https://www.tirioncode.com/docs/providers/) · [local models](https://www.tirioncode.com/docs/local-models/) ·
[scripts and CI](https://www.tirioncode.com/docs/automation/) · [install and update](https://www.tirioncode.com/docs/platforms/) ·
[access](https://www.tirioncode.com/docs/access/) · [sandbox](https://www.tirioncode.com/docs/sandbox/) ·
[SonarQube checks](https://www.tirioncode.com/docs/vortex/) · [privacy](https://www.tirioncode.com/docs/privacy/) ·
[sessions](https://www.tirioncode.com/docs/sessions/) · [session export](https://www.tirioncode.com/reference/sessions/export/) ·
[command line](https://www.tirioncode.com/reference/reference/cli/) · [Ollama settings](https://www.tirioncode.com/reference/models/local-and-offline/)

**Omega:** [repository](https://github.com/future-agi/omega) ·
[quickstart](https://github.com/future-agi/omega/blob/main/docs/public-docs/get-started/quickstart.md) ·
recipes [39 crash-safe workflow](https://github.com/future-agi/omega/tree/main/examples/cookbook/39-crash-safe-workflow),
[41 nightly agent](https://github.com/future-agi/omega/tree/main/examples/cookbook/41-nightly-scheduled-agent),
[45 triage desk](https://github.com/future-agi/omega/tree/main/examples/cookbook/45-triage-handoff-desk),
[46 planner, solver, verifier](https://github.com/future-agi/omega/tree/main/examples/cookbook/46-planner-solver-verifier-team),
[52 CLI workers](https://github.com/future-agi/omega/tree/main/examples/cookbook/52-supervise-cli-subagents) ·
[resume after a crash](https://github.com/future-agi/omega/blob/main/docs/public-docs/how-to/workflows/resume-after-a-crash.md)

**SonarQube Cloud:** [start with GitHub](https://docs.sonarsource.com/sonarqube-cloud/getting-started/github/) ·
[automatic analysis](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/automatic-analysis) ·
[branch analysis](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/branch-analysis/branch-analysis-setup) ·
[quality gates](https://docs.sonarsource.com/sonarqube-cloud/standards/managing-quality-gates/introduction-to-quality-gates) ·
[new code](https://docs.sonarsource.com/sonarqube-cloud/standards/about-new-code) ·
[tokens](https://docs.sonarsource.com/sonarqube-cloud/managing-your-account/managing-tokens)

**Machine and models:** [install WSL](https://learn.microsoft.com/en-us/windows/wsl/install) ·
[WSL settings](https://learn.microsoft.com/en-us/windows/wsl/wsl-config) ·
[GPU in WSL](https://learn.microsoft.com/en-us/windows/wsl/tutorials/gpu-compute) · [Ollama on Linux](https://docs.ollama.com/linux) ·
[context length](https://docs.ollama.com/context-length) · [Ollama GPU support](https://docs.ollama.com/gpu) ·
[Ollama library](https://ollama.com/library) · [Gemini prices](https://ai.google.dev/gemini-api/docs/pricing) ·
[Gemini limits](https://ai.google.dev/gemini-api/docs/rate-limits) ·
[GitHub tokens](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)

**In this repository:** [README](../README.md) · [release audit](evidence/06-release-audit.md) · [CLI integration](evidence/04-cli-integration.md) ·
[SonarQube branches](evidence/spikes/sonar-branches.md) · [Tirion command line](evidence/spikes/tirion-cli.md) ·
[first Tirion repair](evidence/F13/README.md) · [integration matrix](engineering/INTEGRATION_MATRIX.md)
