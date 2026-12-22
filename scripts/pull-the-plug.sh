#!/usr/bin/env bash
# Pull-the-plug rehearsal (doc 03 §9, steps 2-5). For REHEARSAL only: the recorded video uses the manual steps.
# Runs on the six-hour host (Linux/WSL2) against demo-target. Everything is real; nothing is edited by hand.
#
#   RUN_ID=ng-... scripts/pull-the-plug.sh
#
# Precondition (step 1, done by you): `nightguard doctor` passes and
# `nightguard run --unattended --detach --max-tasks 6` printed RUN_ID.
#
# Env: RUN_ID (required), RUNS_DIR (default .nightguard/runs), NG (default nightguard),
#      MIN_ACCEPTED (default 2), POLL_SEC (default 10), WAIT_MAX_SEC (default 14400), FINISH_MAX_SEC (default 21600)
set -euo pipefail

: "${RUN_ID:?set RUN_ID to the run printed by nightguard run}"
RUNS_DIR="${RUNS_DIR:-.nightguard/runs}"
NG="${NG:-nightguard}"
MIN_ACCEPTED="${MIN_ACCEPTED:-2}"
POLL_SEC="${POLL_SEC:-10}"
WAIT_MAX_SEC="${WAIT_MAX_SEC:-14400}"
FINISH_MAX_SEC="${FINISH_MAX_SEC:-21600}"
RUN_DIR="$RUNS_DIR/$RUN_ID"
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$RUN_DIR/pull-the-plug"
mkdir -p "$OUT"
log() { printf '[pull-the-plug %s] %s\n' "$(date -u +%H:%M:%S)" "$*" | tee -a "$OUT/rehearsal.log"; }

[ -f "$RUN_DIR/state.json" ] || { log "no $RUN_DIR/state.json: wrong RUN_ID or RUNS_DIR"; exit 2; }

# Counts tasks by state from state.json (the file the state machine persists before emitting, D7).
count() { node -e '
  const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  console.log(Object.values(s.tasks).filter((t) => t.state === process.argv[2]).length);
' "$RUN_DIR/state.json" "$1"; }

# --- step 2: wait until >= MIN_ACCEPTED accepted and one task running ---
log "step 2: waiting for accepted >= $MIN_ACCEPTED and running >= 1"
deadline=$(( $(date +%s) + WAIT_MAX_SEC ))
while :; do
  acc=$(count accepted); run=$(count running)
  cps=$(ls "$RUN_DIR/checkpoints" 2>/dev/null | wc -l | tr -d ' ')
  log "accepted=$acc running=$run checkpoints=$cps"
  if [ "$acc" -ge "$MIN_ACCEPTED" ] && [ "$run" -ge 1 ]; then break; fi
  [ "$(date +%s)" -lt "$deadline" ] || { log "timed out waiting (step 2)"; exit 3; }
  sleep "$POLL_SEC"
done
"$NG" status --run-id "$RUN_ID" | tee "$OUT/status-before-kill.txt"
[ "$cps" -ge 4 ] || log "WARNING: only $cps checkpoint files (doc expects >= 4)"

# --- step 3: SIGKILL the engine (no graceful shutdown), and Tirion with it ---
PID=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).pid)' "$RUN_DIR/pid.json")
log "step 3: kill -9 $PID (engine) and Tirion"
KILL_TS=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
kill -9 "$PID"
pkill -9 -f "tirion --prompt" || true
sleep 2
if kill -0 "$PID" 2>/dev/null; then log "engine $PID still alive after SIGKILL"; exit 4; fi
# Snapshot AFTER the kill: nothing writes any more, so this is exactly what the crash left behind.
cp "$RUN_DIR/state.json" "$OUT/state-at-kill.json"
"$NG" status --run-id "$RUN_ID" | tee "$OUT/status-after-kill.txt" || true

# --- step 4: resume with the ORIGINAL run id ---
log "step 4: nightguard resume --run-id $RUN_ID"
"$NG" resume --run-id "$RUN_ID" 2>&1 | tee "$OUT/resume.txt"

# --- step 5: let it finish, then report ---
log "step 5: waiting for the session to complete"
deadline=$(( $(date +%s) + FINISH_MAX_SEC ))
until node -e '
  const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  process.exit(["completed", "stopped", "failed", "failed_to_start"].includes(s.session.state) ? 0 : 1);
' "$RUN_DIR/state.json"; do
  [ "$(date +%s)" -lt "$deadline" ] || { log "timed out waiting (step 5)"; exit 5; }
  sleep "$POLL_SEC"
done
"$NG" report --run-id "$RUN_ID" --format all | tee "$OUT/report.txt"
grep -E '"type":"(recovery\.|task\.skipped_on_resume)' "$RUN_DIR/events.jsonl" > "$OUT/recovery-events.jsonl" || true

# --- pass criteria (a), (b), (d); (c) via gh; (e) via compare-report ---
log "checking pass criteria"
status=0
node --experimental-strip-types "$HERE/check-recovery.ts" "$RUN_DIR" "$OUT/state-at-kill.json" \
  | tee "$OUT/criteria.txt" || status=1

if command -v gh >/dev/null 2>&1; then
  for id in $(node -e '
    const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    console.log(Object.keys(s.tasks).join(" "));
  ' "$RUN_DIR/state.json"); do
    n=$(gh pr list --state all --search "nightguard:task=$id" --json number --jq length)
    if [ "$n" -gt 1 ]; then log "FAIL (c): $n PRs for task $id"; status=1; fi
  done
  log "(c) duplicate-PR check done"
else
  log "SKIP (c): gh not installed; run: gh pr list --search \"nightguard:task=<id>\" for each task"
fi

if [ -f "$HERE/compare-report.ts" ]; then
  node --experimental-strip-types "$HERE/compare-report.ts" "$RUN_DIR" | tee "$OUT/compare-report.txt" || status=1
else
  log "SKIP (e): scripts/compare-report.ts not present yet (Agneay, X-12)"
fi

log "killed at $KILL_TS; evidence in $OUT; result: $([ $status -eq 0 ] && echo PASS || echo FAIL)"
exit $status
