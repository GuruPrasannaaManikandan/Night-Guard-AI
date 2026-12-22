#!/bin/bash
# 1. Pushes the demo app to Chetan-Kumar-G/demo-target (branch main, no force).
# 2. Lets the real Tirion fix ONE issue in a separate working copy, then runs the tests. Nothing from step 2 is pushed.
# Results are saved in first-repair/. No key or password is written there.
set -uo pipefail
cd "$(dirname "$0")"; HERE="$PWD"; OUT="$HERE/first-repair"
export PATH="$HOME/.local/bin:$PATH"

echo "== 1/3 Pushing the demo code"
[ -d demo-target/.git ] || git clone -q -b main demo-target.bundle demo-target || exit 1
git -C demo-target remote set-url origin https://github.com/Chetan-Kumar-G/demo-target.git
git -C demo-target push -u origin main || { echo "PUSH FAILED: send Claude the message above"; exit 1; }

echo "== 2/3 Tirion is repairing one issue (up to 5 minutes)"
N=$(date +%H%M%S); RUN="$OUT/$N"; mkdir -p "$RUN"
WT="$RUN/worktree"; BRANCH="nightguard/manual/first-repair-$N"
git -C demo-target worktree add -q -b "$BRANCH" "$WT" main || exit 1
{ tirion --version; echo "node $(node -v 2>&1)"; date -u; } > "$RUN/versions.txt" 2>&1
tirion --prompt - --cd "$WT" --mode build --prompt-permission-mode fail-on-ask --format result-json \
  --result-file "$RUN/result.json" --timeout 300 --max-model-requests 20 --no-subagents \
  < repair-prompt.md > "$RUN/stdout.log" 2> "$RUN/stderr.log"
echo "exit $?" | tee "$RUN/exit.txt"

echo "== 3/3 Checking the change"
git -C "$WT" diff > "$RUN/change.patch"; git -C "$WT" status --short > "$RUN/status.txt"
git -C "$WT" log --oneline -2 > "$RUN/log.txt"
( cd "$WT" && npm run build && npm test ) > "$RUN/tests.log" 2>&1; echo "build and tests exit $?" | tee "$RUN/tests-exit.txt"
cat "$RUN/change.patch"
echo; echo "FINISHED. Go back to Claude and say: done"
