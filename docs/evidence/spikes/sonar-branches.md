# V-SQ-02: what SonarQube Cloud shows on a branch

2026-12-22, `Chetan-Kumar-G/demo-target`, OSS plan, scans started by GitHub Actions. Both branches hold the same commit, `59cbf4f`, in which one of five unused imports (`javascript:S1128`) is fixed. `main` has 68 open issues.

| Branch | Type | Analysis | Quality gate | Open issues | Open S1128 |
|---|---|---|---|---|---|
| `nightguard/manual/branch-scan-1` | SHORT | `1a34631c-0f0b-4b53-bf5e-5d8b9b5f1114` | OK | 0 | 0 |
| `nightguard/manual/branch-scan-2` | LONG | `2c665d12-e52f-41cd-a174-0fd82681d9a3` | NONE | 67 | 4 |
| a branch that was never scanned | none | none | error: not found | 0 | 0 |

- Branch analysis works on the plan.
- A short-lived branch has a gate but hides the issues it shares with `main`. "Issue not found" there proves nothing.
- A long-lived branch lists every issue, but its first scan has no gate, so `AcceptancePolicy` would reject it (`quality_gate_unavailable`).
- An issue search on an unknown branch answers `total: 0` with no error.

F14 therefore reads the gate from the short-lived repair branch and the issue from a second scan named `nightguard-full/...`. Set the project's long-lived branches pattern to:

```
(branch|release)-.*|nightguard-full/.*
```

It applies to the first scan of a branch, and the type cannot be changed later. Long-lived branches stay in SonarQube until someone deletes them.

**Not done:** the second scan has not yet been run by NightGuard itself.
