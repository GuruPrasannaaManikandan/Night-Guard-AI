# Submission status, 23 December 2026 (evening IST)

Deadline: 11:59 PM IST.

## Verified

On a Windows 11 laptop, Node.js 24.15.0, commit `d9a0f8b` (`main` at `9a9da9f` plus a README change):

| Command | Result |
| --- | --- |
| `typecheck`, `lint`, `format:check`, `deps:circular`, `build` | all pass |
| `test` | 620 passed, 22 skipped, 46 files passed, 6 skipped |
| `test:e2e` | 10 of 10 passed |

`test:e2e` runs the built CLI against **stand-in services**. It includes a real process kill in the middle of a repair,
followed by `resume`, with one pull request per task (`tests/e2e/kill.e2e.test.ts`). It does not show the real Tirion,
SonarQube or GitHub at work.

## Not done

- No full NightGuard run against the real services.
- No unattended run of six hours, so there is no log of one. It can no longer finish before the deadline.
- SonarQube Cloud: the project exists since this evening
  ([overview](https://sonarcloud.io/project/overview?id=GuruPrasannaaManikandan_Night-Guard-AI)). The first scan of `main`
  (`b3401b9`) found 47 open issues. The gate is computed from the second scan
  on; the project page shows its current state.
- No demo video linked here yet.
- Tirion was not the main tool for building the application (see "AI Tools Used" in the README).

## Text for the submission form

> NightGuard AI is a CLI that reads open SonarQube issues, plans repairs with Omega agents, has Tirion edit one isolated
> worktree per issue, verifies each change and opens a draft pull request. It never merges. Current state: the automated
> tests pass with stand-in services, including kill and resume. A full run against the real services and the six-hour
> unattended run have not been done. Most of the code was written with Claude Code.

## Video, if one is recorded (3 minutes or less)

Say on screen and aloud that the services are stand-ins.

1. README: what NightGuard does (30 s).
2. `pnpm build`, then `pnpm exec tsx scripts/demo-kill-resume.ts`: kill and resume (90 s). The status right after the kill still
   says `running`; point at the heartbeat, which no longer moves.
3. `docs/evidence/F13/`: the one real Tirion repair, started by a script and not by NightGuard (40 s).
4. What is missing, from the list above (20 s).

## Still needs a person

1. Decide whether to submit without the six-hour run.
2. Check the quality gate on the SonarQube Cloud project page.
3. Record the video, fill in the feedback form, submit.
