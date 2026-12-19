#!/usr/bin/env bash
# Hand the ERP worker over to the active immutable release, or recover it.
# Does not touch PostgreSQL data, trigger sends or restart any other service.
#
#   WORKER_SYNC_MODE=handoff  (default) automatic, after a web promotion. Never starts
#                             a failed, inactive or intentionally stopped worker: it
#                             records "recovery required" and exits 75.
#   WORKER_SYNC_MODE=recover  protected dispatch for the fixed active SHA. Needs
#                             RECOVERY_RUN_ID and the reviewed RECOVERY_APPROVED_BACKLOG
#                             ("pending=N attempted_unresolved=M"); the live counts are
#                             rechecked immediately before the start.
#
# Readiness is never inferred from journal text. It needs the unit active with a stable
# PID, the same SystemD invocation, no restart increment, and two advancing healthy
# cycles of the deploy marker written by THAT invocation for THIS release, each with a
# real remaining TTL. The receipt is committed atomically only after every check.
# ERP_OPS_ROOT / ERP_* adapters exist so this can be tested against fakes.
set -Eeuo pipefail
R=${ERP_OPS_ROOT:-}
# Ownership expectations. In production they are root. Only when ERP_OPS_ROOT redirects every
# path into a sandbox may ERP_OPS_UID/ERP_OPS_GID stand in for root, so tests can run unprivileged;
# with no sandbox prefix the override is ignored and root is required.
OPS_UID=0; OPS_GID=0
if [[ -n $R ]]; then OPS_UID=${ERP_OPS_UID:-0}; OPS_GID=${ERP_OPS_GID:-0}; fi
stop() { echo "ERP_PHASE5_WORKER_SYNC_BLOCKED: $*" >&2; exit 1; }
[[ $EUID == "$OPS_UID" ]] || stop 'root required'
[[ ${DEPLOY_SHA:-} =~ ^[a-f0-9]{40}$ ]] || stop 'reviewed DEPLOY_SHA missing'
mode=${WORKER_SYNC_MODE:-handoff}
[[ $mode == handoff || $mode == recover ]] || stop 'unknown WORKER_SYNC_MODE'

state=$R/var/lib/bababuilds-erp/deployment/active.sha
marker=$R/var/lib/bababuilds-erp/phase5/sitewide-activated.sha
recovery_file=$R/var/lib/bababuilds-erp/worker-hold/recovery-required
hold_file=$R/var/lib/bababuilds-erp/worker-hold/hold
lock_file=$R/var/lib/bababuilds-erp/deployment/systemd-deploy.lock
releases=$R/opt/bababuilds-erp/releases
node_bin=${ERP_NODE_BIN:-/opt/bababuilds-erp/node26/bin/node}
proc=${ERP_PROC_ROOT:-/proc}
hold_cmd=${ERP_HOLD_CMD:-/usr/local/sbin/erp-worker-hold}
read -ra psql_cmd <<<"${ERP_PSQL_CMD:-runuser -u postgres -- psql -XAt -d bababuilds_erp}"
ready_seconds=${ERP_SYNC_READY_SECONDS:-60}
poll_seconds=${ERP_SYNC_POLL_SECONDS:-3}
stop_budget=${ERP_SYNC_STOP_BUDGET_SECONDS:-160}
env_files=("${ERP_ENV_FILE_APP:-/var/www/bababuilds-erp/.env}" "${ERP_ENV_FILE_DB:-/etc/bababuilds-erp/production-database.env}")
web=bababuilds-erp.service
worker=bababuilds-erp-worker.service
siblings=(postgresql@17-main.service bababuilds-erp-redis-job.service menuminute-web.service menuminute-worker.service clubkeep-web.service)
modules=(erp-worker.mjs notification-delivery.mjs report-delivery.mjs diagnostics.mjs)

candidate_started=false; verified=false; candidate_inv=''
cleanup() {
  local rc=$?
  trap - EXIT INT TERM HUP
  if [[ $candidate_started == true && $verified != true ]]; then
    # Interrupted or failed after the start: stop the candidate only if it is still
    # the invocation this run started. Keep the old receipt and the hold.
    # An empty candidate_inv means the interrupt landed between the start and the
    # bookkeeping: this run holds the lock and the only exception, so it is ours.
    current_inv=$(systemctl show --value -p InvocationID "$worker" 2>/dev/null || true)
    if [[ -z $candidate_inv || $current_inv == "$candidate_inv" ]]; then
      timeout "$stop_budget" systemctl stop "$worker" >/dev/null 2>&1 || true
    fi
    "$hold_cmd" revoke >/dev/null 2>&1 || true
    echo 'ERP_PHASE5_WORKER_ROLLOUT_FAILED: candidate stopped; old receipt kept; web unaffected' >&2
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

is_active() { [[ $(systemctl is-active "$1" 2>/dev/null || true) == active ]]; }
prop() { systemctl show --value -p "$1" "$2" 2>/dev/null || true; }
now_ms() { echo $(( $(date +%s%N) / 1000000 )); }
psql_q() { "${psql_cmd[@]}" -c "$1" | tr -d '[:space:]'; }

# ---- common checks ----------------------------------------------------------
[[ -f $state && ! -L $state && $(cat "$state") == "$DEPLOY_SHA" ]] ||
  stop 'active ERP production release SHA differs'
resolve_runtime() { readlink -f -- "$releases/current"; }
runtime=$(resolve_runtime)
runtime_re="^${releases}/sha-${DEPLOY_SHA}-[0-9]{8}T[0-9]{6}Z/runtime\$"
[[ $runtime =~ $runtime_re ]] || stop 'current ERP runtime is not the expected release'
for file in "${modules[@]}"; do
  [[ -s $runtime/$file && ! -L $runtime/$file ]] || stop "required worker module missing: $file"
done
[[ -f $marker && ! -L $marker && $(stat -c '%u:%a' "$marker") == "$OPS_UID:600" ]] ||
  stop 'sitewide activation receipt missing or invalid; a missing receipt on an activated host is a blocked recovery, not permission to activate again'
old_sha=$(cat "$marker")
[[ $old_sha =~ ^[a-f0-9]{40}$ ]] || stop 'invalid previous receipt SHA'

for unit in "$web" "${siblings[@]}"; do
  is_active "$unit" || stop "required service unhealthy: $unit"
done
for unit in "$web" "$worker"; do
  conf="$R/etc/systemd/system/$unit.d/zz-erp-phase5-sitewide.conf"
  [[ -f $conf && ! -L $conf && $(stat -c '%u:%a' "$conf") == "$OPS_UID:644" ]] ||
    stop "sitewide override invalid: $unit"
  for line in ERP_REDIS_ENABLED=true ERP_REDIS_JOBS_ENABLED=true \
    ERP_REDIS_JOB_WORKER_ENABLED=true ERP_REDIS_EXTERNAL_DELIVERY_SCOPE=sitewide \
    ERP_REDIS_SITEWIDE_DELIVERY_APPROVED=true \
    ERP_REDIS_NOTIFICATION_EMAIL_ENABLED=true \
    ERP_REDIS_NOTIFICATION_PUSH_ENABLED=true ERP_REDIS_REPORT_EMAIL_ENABLED=true; do
    grep -Fxq -- "Environment=$line" "$conf" ||
      stop "sitewide approval missing for $unit ($line); flags are never turned on here"
  done
done
[[ $("$node_bin" -v 2>/dev/null || true) == v26.13.1 ]] || stop 'Node 26.13.1 binary changed or missing'

# ---- host deployment lock (the promoter's lock file) --------------------------
install -d -o "$OPS_UID" -g "$OPS_GID" -m 0700 "$(dirname "$lock_file")"
exec 9> "$lock_file"
flock -n 9 || stop 'concurrent promotion or recovery holds the host deployment lock'
# Identity is rechecked after the lock: the SHA could have moved while waiting.
[[ $(cat "$state") == "$DEPLOY_SHA" && $(resolve_runtime) == "$runtime" ]] ||
  stop 'release changed while waiting for the deployment lock'

# ---- helpers that need the runtime ---------------------------------------------
run_worker() { # run_worker <flag>: read-only probe from the candidate runtime, real unit flags
  local flags; read -ra flags <<<"$(prop Environment "$worker")"
  timeout 40 env "${flags[@]}" "$node_bin" --env-file="${env_files[0]}" --env-file="${env_files[1]}" \
    "$runtime/erp-worker.mjs" "$1"
}
hb_field() { sed -n "s/^$1=//p" <<<"$2" | head -n1; }

claims() { psql_q "SELECT count(*) FROM public.\"ErpJobDelivery\" WHERE \"status\" = 'CLAIMED' AND \"channel\" IN ('EMAIL','PUSH','REPORT_EMAIL');"; }
backlog_snapshot() {
  local pending attempted
  pending=$(psql_q "SELECT count(*) FROM public.\"ErpJobDelivery\" WHERE \"status\" = 'PENDING' AND \"channel\" IN ('EMAIL','PUSH','REPORT_EMAIL');")
  attempted=$(psql_q "SELECT count(*) FROM public.\"ErpJobDelivery\" WHERE \"externalAttemptedAt\" IS NOT NULL AND \"status\" IN ('PENDING','CLAIMED','UNCERTAIN') AND \"channel\" IN ('EMAIL','PUSH','REPORT_EMAIL');")
  [[ $pending =~ ^[0-9]+$ && $attempted =~ ^[0-9]+$ ]] || return 1
  echo "pending=$pending attempted_unresolved=$attempted"
}
no_claims() {
  local c; c=$(claims) || return 1
  [[ $c =~ ^[0-9]+$ && $c -eq 0 ]]
}

FAIL=''
# Two advancing healthy cycles written by invocation $2 of release $DEPLOY_SHA at or after $3 (ms).
observe_two_cycles() { # pid invocation since_ms window_seconds
  local pid=$1 inv=$2 since=$3 window=$4 deadline restarts0 cycles=0 last=-1 out
  restarts0=$(prop NRestarts "$worker")
  deadline=$(( $(date +%s) + window ))
  while (( $(date +%s) <= deadline )); do
    is_active "$worker" || { FAIL='worker stopped during the readiness window'; return 1; }
    [[ $(prop MainPID "$worker") == "$pid" ]] || { FAIL='worker PID changed'; return 1; }
    [[ $(prop InvocationID "$worker") == "$inv" ]] || { FAIL='systemd invocation changed'; return 1; }
    [[ $(prop NRestarts "$worker") == "$restarts0" ]] || { FAIL='worker restarted during the window'; return 1; }
    [[ $(cat "$state") == "$DEPLOY_SHA" && $(resolve_runtime) == "$runtime" ]] ||
      { FAIL='release changed during the window'; return 1; }
    if out=$(run_worker --heartbeat 2>/dev/null); then
      local pub mark pttl mttl ver sha minv cyc st ms
      pub=$(hb_field public "$out"); mark=$(hb_field marker "$out")
      pttl=$(hb_field publicTtlMs "$out"); mttl=$(hb_field markerTtlMs "$out")
      IFS=: read -r ver sha minv cyc st ms <<<"$mark"
      if [[ $ver == v1 && $sha == "$DEPLOY_SHA" && $minv == "$inv" && $st == ok &&
        $cyc =~ ^[0-9]+$ && $ms =~ ^[0-9]+$ && $ms -ge $since &&
        $pub == "ok:$ms" &&
        $pttl =~ ^[0-9]+$ && $pttl -gt 0 && $pttl -le 35000 &&
        $mttl =~ ^[0-9]+$ && $mttl -gt 0 && $mttl -le 35000 ]]; then
        if (( cyc > last )); then
          cycles=$(( cycles + 1 ))
          last=$cyc
        fi
        (( cycles >= 2 )) && return 0
      fi
    fi
    sleep "$poll_seconds"
  done
  FAIL='no two advancing healthy cycles from this invocation within the window'
  return 1
}

process_identity() { # pid
  local pid=$1 exe cmd
  [[ -d $proc/$pid ]] || { FAIL='process missing'; return 1; }
  exe=$(readlink -f "$proc/$pid/exe" 2>/dev/null || true)
  [[ $exe == "$(readlink -f "$node_bin")" ]] || { FAIL='process is not the Node 26 binary'; return 1; }
  cmd=$(tr '\0' ' ' < "$proc/$pid/cmdline" 2>/dev/null || true)
  [[ $cmd == *erp-worker.mjs* ]] || { FAIL='process is not the ERP worker entry'; return 1; }
}

siblings_ok() {
  local unit
  for unit in "$web" "$worker" "${siblings[@]}"; do
    is_active "$unit" || { FAIL="service changed: $unit"; return 1; }
  done
}

commit_receipt() {
  printf '%s\n' "$DEPLOY_SHA" > "$marker.new"
  chmod 0600 "$marker.new"; chown "$OPS_UID:$OPS_GID" "$marker.new"
  mv -f -- "$marker.new" "$marker"
}

# Start the candidate once, verify it, then commit. Caller guarantees the hold exception.
start_and_verify() { # <run id>
  local pre pid inv since
  run_worker --check >/dev/null 2>&1 || stop 'local read-only --check failed; nothing consumed'
  pre=$(run_worker --heartbeat 2>/dev/null || true)
  echo "ERP_PHASE5_WORKER_PRESTART_MARKER $(hb_field marker "$pre")"
  if [[ -e $hold_file ]]; then
    "$hold_cmd" grant "$DEPLOY_SHA" "$1" || stop 'could not issue the single-start exception'
  fi
  since=$(now_ms)
  systemctl reset-failed "$worker" >/dev/null 2>&1 || true
  candidate_started=true
  systemctl start "$worker" || stop 'ERP worker start failed'
  pid=$(prop MainPID "$worker"); inv=$(prop InvocationID "$worker"); candidate_inv=$inv
  [[ $pid =~ ^[0-9]+$ && $pid -gt 0 && -n $inv ]] || stop 'worker did not start (held or refused)'
  process_identity "$pid" || stop "$FAIL"
  observe_two_cycles "$pid" "$inv" "$since" "$ready_seconds" || stop "$FAIL"
  siblings_ok || stop "$FAIL"
  # Final identity recheck immediately before the receipt commit.
  [[ $(cat "$state") == "$DEPLOY_SHA" && $(resolve_runtime) == "$runtime" &&
    $(prop MainPID "$worker") == "$pid" && $(prop InvocationID "$worker") == "$inv" ]] ||
    stop 'identity changed before the receipt commit'
  commit_receipt
  verified=true
  if [[ -e $hold_file ]]; then "$hold_cmd" release "$DEPLOY_SHA" || stop 'hold release failed'; fi
  rm -f -- "$recovery_file"
  echo "ERP_PHASE5_WORKER_SYNC_PASS sha=$DEPLOY_SHA previous=$old_sha worker_pid=$pid invocation=$inv"
  echo 'NO_MIGRATIONS_NO_DIRECT_SENDS_NO_WEB_OR_COHOSTED_RESTARTS'
}

# ---- decide -------------------------------------------------------------------
if is_active "$worker"; then
  pid=$(prop MainPID "$worker"); inv=$(prop InvocationID "$worker")
  [[ $pid =~ ^[0-9]+$ && $pid -gt 0 && -n $inv ]] || stop 'worker PID or invocation missing'
  if [[ $old_sha == "$DEPLOY_SHA" ]]; then
    # Receipt and release agree: trust nothing until the live process proves it.
    process_identity "$pid" || stop "receipt matches but $FAIL"
    observe_two_cycles "$pid" "$inv" "$(now_ms)" "$ready_seconds" ||
      stop "receipt matches but worker is unhealthy: $FAIL"
    siblings_ok || stop "$FAIL"
    verified=true
    echo "ERP_PHASE5_WORKER_ALREADY_VERIFIED sha=$DEPLOY_SHA worker_pid=$pid invocation=$inv"
    exit 0
  fi
  [[ $mode == handoff ]] || stop 'recover mode needs a failed or inactive worker; a running one is handed off, not recovered'
  # Healthy worker on an older release: verify the candidate, quiesce, drain, recheck.
  run_worker --check >/dev/null 2>&1 || stop 'candidate read-only --check failed; old worker left running'
  no_claims || stop 'in-flight external CLAIMED deliveries must finish before handoff'
  "$hold_cmd" ensure >/dev/null || stop 'start guard unavailable; old worker left running'
  "$hold_cmd" hold handoff >/dev/null || stop 'could not install the hold; old worker left running'
  timeout "$stop_budget" systemctl stop "$worker" || stop 'old worker did not stop in budget; handoff blocked'
  [[ $(prop Result "$worker") == success ]] ||
    stop "old worker did not stop cleanly (Result=$(prop Result "$worker")); handoff blocked, evidence preserved"
  no_claims || stop 'CLAIMED deliveries appeared after the stop; handoff blocked for review'
  start_and_verify "handoff-$DEPLOY_SHA"
  exit 0
fi

# Worker is not active.
if [[ $mode == handoff ]]; then
  install -d -o "$OPS_UID" -g "$OPS_GID" -m 0700 "$(dirname "$recovery_file")"
  printf 'sha=%s recorded=%s\n' "$DEPLOY_SHA" "$(date -u +%FT%TZ)" > "$recovery_file"
  echo "ERP_PHASE5_WORKER_RECOVERY_REQUIRED sha=$DEPLOY_SHA (web unaffected; worker held; protected recovery dispatch needed)"
  exit 75
fi

# recover mode: only an approved, held installation for exactly this SHA.
[[ ${RECOVERY_RUN_ID:-} =~ ^[A-Za-z0-9._-]{1,64}$ ]] || stop 'RECOVERY_RUN_ID missing'
[[ -e $hold_file ]] || stop 'no incident hold: a stopped worker without a hold is never started automatically'
[[ $(prop LoadState "$worker") != masked ]] || stop 'worker is masked; the mask is preserved'
approved=${RECOVERY_APPROVED_BACKLOG:-}
[[ $approved =~ ^pending=([0-9]+)\ attempted_unresolved=([0-9]+)$ ]] || stop 'RECOVERY_APPROVED_BACKLOG missing or malformed'
approved_pending=${BASH_REMATCH[1]}; approved_attempted=${BASH_REMATCH[2]}
no_claims || stop 'CLAIMED deliveries are outstanding; recovery blocked for review'
current=$(backlog_snapshot) || stop 'backlog snapshot unavailable'
[[ $current =~ ^pending=([0-9]+)\ attempted_unresolved=([0-9]+)$ ]]
if (( BASH_REMATCH[1] > approved_pending || BASH_REMATCH[2] > approved_attempted )); then
  stop "eligible backlog grew since review ($current vs approved $approved); return for review"
fi
echo "ERP_PHASE5_WORKER_RECOVERY_BACKLOG $current approved=\"$approved\" run=$RECOVERY_RUN_ID"
start_and_verify "$RECOVERY_RUN_ID"
