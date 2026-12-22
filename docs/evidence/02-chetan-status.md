# Doc 02 status and evidence (Chetan Kumar G)

`implemented` means code and automated tests exist. `verified` needs live evidence (matrix §20), and **no function here is verified yet**.

| Functions | Status | Automated tests | Still needed for `verified` |
|---|---|---|---|
| F07, F08 | implemented | `tests/integrations/sonarqube` (real HTTP, local server) | `NG_IT_SONAR=1` with the team's project |
| F09–F12 | implemented | `tests/maintenance` | store the test run; confirm the allow-list on demo-target (V-SQ-03) |
| F13, F47, F49 | implemented | `tests/repair`, `tests/integrations/tirion`; real CLI with a scripted model ([transcript](spikes/tirion-cli.md)) | `NG_IT_TIRION=1` with a model provider |
| F14 | implemented | `tests/repair` | a live check through NightGuard ([branch types](spikes/sonar-branches.md)) |
| F15, F48, F50–F53 | implemented | `tests/repair`, `tests/integrations/tirion` | F15 with Deeraj's `FileStateStore` |
| F31–F33, F38 | implemented | `tests/dependencies`; live npm run passed on 2026-12-22 (`NG_IT_NPM=1`) | store the test run |
| F34–F37 | deferred (P2) | none | reported as `dependencies_updates: not_attempted` |

## Commands for the live checks

```sh
NG_IT_SONAR=1 NG_SONAR_ORGANIZATION=<org> NG_SONAR_PROJECT_KEY=<key> pnpm vitest run tests/live/sonar.live.test.ts
NG_IT_TIRION=1 pnpm vitest run tests/live/tirion.live.test.ts
NG_IT_NPM=1 pnpm vitest run tests/live/dependencies.live.test.ts
```

`SONAR_TOKEN` comes from the environment. Tirion uses its own saved login (`tirion auth login`).

## Not done

- V-SQ-01, V-SQ-02 and V-SQ-03: SonarQube Cloud was not reachable from where this was built, so endpoint fields follow the documentation and are unconfirmed.
- The demo-target repository with seeded issues, and the SonarQube Cloud project setup.
- Sign-off on C1, C3, C8, C9, C20, C23 and C24 (issue #6) is the owner's decision and is not implied by this code.

## For the other owners

- **Prasannaa:** `ports.ts` now re-exports these types from the owning modules, as its header asks. `createTechDebtServices()` returns the services for `RunServices`. The engine already appends the repair `AttemptRecord`, so `RepairService` does not append a second one (F15).
- **Whoever wires the services:** pass `analysis: () => sonarAnalysis` to `createTechDebtServices()`. F14 needs it for a second scan ([why](spikes/sonar-branches.md)); without it every repair on a short-lived branch ends as `issue_resolution_inconclusive`. The SonarQube project also needs the branch pattern given there.
- **Deeraj:** `SonarAnalysis` maps the raw gate status itself, while doc 02 returns a mapped `QualityGateResult`. Pass `sonarAnalysisPort(client)`; passing the client directly would read every gate as `unavailable`. In the pull-request fallback, `AnalysisResult.pullRequest` is not set, so `checkIssueResolved` would query the branch; please set it.
- **Agneay:** `doctor` can use `HttpSonarClient.validateAuth()` / `getProject()` and `CliTirionAdapter.preflight()`. `monitorDependencies(scan)` returns the section for `MorningReport.dependencies`.
- **Error routing:** for `TIRION_PERMISSION_DENIED` and `CHANGE_OUT_OF_SCOPE`, `awaiting_human_review` comes from `RetryPolicy` through the `safety` category.
