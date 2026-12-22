# V-TI-01, V-TI-02, V-TI-03: the real Tirion CLI

2026-12-22, Linux x86-64, Tirion `0.6.0.998+810b44006d6a` from the official installer (release signature verified).

**What this is:** the real binary, started with our command line, talking to a scripted model on localhost. **What it is not:** a real repair. No provider key was available, so no model reasoned about code. F13, F47 and F49 still need `NG_IT_TIRION=1`.

Repeat it with `NG_IT_TIRION_CLI=1 pnpm vitest run tests/live/tirion.live.test.ts` (through Omega's supervisor).

| Case | Exit | `exit_classification` | Observation |
|---|---|---|---|
| read, then edit a file | 0 | `success` | file changed under `--cd` with no question asked; no commit, same branch |
| edit without reading first | 1 | `incomplete` | Tirion refuses to edit a file it has not read |
| write outside the workspace | 1 | `permission_fail` | refused under `fail-on-ask`; nothing written |
| `git commit` through the shell tool | 1 | `permission_fail` | refused here because this host has no usable Landlock sandbox; may differ on other hosts |
| `--timeout 5`, model hangs | 143 | `cancelled` | stderr: `--timeout elapsed` |
| SIGTERM / SIGINT | 143 / 130 | `cancelled` | 143 is the same as for `--timeout` |
| provider connection dropped | 1 | `failure` | not 75 in this case; mapped to `TIRION_FAILED`, which is retried |
| no provider configured | 1 | `failure` | stderr: `error: no provider is configured` |
| unknown option | 2 | no result file | |
| `--resume` with an unknown session | 3 | no result file | |

Corrections made to doc 02 §3.2 and §3.3:

1. `--allow-network=deny` was wrong. `tirion --help` describes the value as a list of hosts to approve. The option is now left out, and network access stays refused.
2. A relative `--result-file` is written under `--cd`, inside the worktree, where it would count as an out-of-scope change. The adapter passes an absolute path.
3. Omega reports a missing binary as exit 1 with `spawn tirion ENOENT` on stderr, not as a missing exit code.
4. Omega's sandbox passes `HOME` and `PATH`, so credentials saved by `tirion auth login` are found. A provider that reads its key from the environment needs that variable's name in `tirionSecretEnv`.
