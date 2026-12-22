# F13: first real Tirion repair (standalone)

**This repair was run by a script (`first-repair.sh`), not by the full NightGuard engine.** The script used NightGuard's Tirion prompt and command-line arguments. F13 is not marked `verified` by this evidence.

| | |
|---|---|
| Date | 2026-12-22, 15:31 UTC (21:01 IST) |
| Target | `Chetan-Kumar-G/demo-target`, commit `23f909a` |
| Issue | `javascript:S1128`, `src/importer.js` line 3: unused import `titleKey` |
| Tirion | 0.6.0.998, model `gemini-3.1-flash-lite` (Gemini API free tier) |
| Result | exit 0, `success`, 18 s, 5 model requests, 4 tool calls, 0 denials |
| Change | one line removed in one file; no commit made by Tirion |
| Checks after the repair | build passed, 26 of 26 tests passed |

The cost shown in the logs ($0.01) is Tirion's estimate at paid prices.

## What was real

- Tirion, the Gemini model, the repository, the build and the tests. Nothing was mocked.
- SonarQube Cloud reports the same issue at the same line. That scan ran after the repair (15:43 UTC), on the unrepaired `main`. The issue in the prompt was written by hand, not fetched from SonarQube.

## What this does not prove

- A repair driven by the full NightGuard engine.
- That SonarQube closes the issue after the repair.
- That Tirion gives the same result every time: it was run once. The same change was applied by hand to a fresh clone, which gave an identical file (blob `51b3386`) and 26 of 26 passing tests.

## Files

The files below are unedited output, apart from the script and prompt, which are the inputs.

| File | Content |
|---|---|
| `first-repair.sh`, `repair-prompt.md` | script and prompt used |
| `result.json`, `stdout.log`, `stderr.log`, `exit.txt` | Tirion's result file, output and exit code |
| `change.patch`, `status.txt`, `log.txt` | the change, Git status and last commit after the repair |
| `tests.log`, `tests-exit.txt` | build and test run after the repair |
| `versions.txt` | tool versions and time |
