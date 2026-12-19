#!/usr/bin/env bash
# ERP-worker-only start guard and incident hold. Never restarts or stops any
# service unless a subcommand below says so, never touches PostgreSQL or Redis
# data, and never touches another application's units.
#
#   guard                  ExecCondition of the worker unit: exit 0 starts, 1 skips.
#   ensure                 Install the guard drop-in; hold a failed/inactive worker
#                          across the runtime switch. Used before the web promotion.
#   hold <reason>          Install the hold if absent (no restart).
#   grant <sha> <run>      Write one single-start exception under /run, bound to the
#                          active SHA, this boot and the recovery run.
#   revoke                 Invalidate an unused exception.
#   release <sha>          Lift the hold; only after the receipt names <sha> and the
#                          worker is active.
#   check-unverified <sha> Bounded independent check: stop a worker that is running
#                          under the hold without a matching receipt.
#   status                 Print the hold state.
#
# ERP_OPS_ROOT prefixes every path so the operator can be tested in a sandbox.
set -Eeuo pipefail
R=${ERP_OPS_ROOT:-}
# Ownership expectations. In production they are root. Only when ERP_OPS_ROOT redirects every
# path into a sandbox may ERP_OPS_UID/ERP_OPS_GID stand in for root, so tests can run unprivileged;
# with no sandbox prefix the override is ignored and root is required.
OPS_UID=0; OPS_GID=0
if [[ -n $R ]]; then OPS_UID=${ERP_OPS_UID:-0}; OPS_GID=${ERP_OPS_GID:-0}; fi
worker=bababuilds-erp-worker.service
STATE=$R/var/lib/bababuilds-erp/worker-hold
HOLD=$STATE/hold
PREVIOUS=$STATE/previous
RUN=$R/run/bababuilds-erp
EXCEPTION=$RUN/worker-start-exception
ACTIVE=$R/var/lib/bababuilds-erp/deployment/active.sha
RECEIPT=$R/var/lib/bababuilds-erp/phase5/sitewide-activated.sha
BOOT_ID_FILE=${ERP_BOOT_ID_FILE:-/proc/sys/kernel/random/boot_id}
DROPIN_DIR=$R/etc/systemd/system/$worker.d
DROPIN=$DROPIN_DIR/yz-erp-worker-start-guard.conf
GUARD_BIN=/usr/local/sbin/erp-worker-hold
STOP_BUDGET=${ERP_HOLD_STOP_BUDGET_SECONDS:-160}

stop() { echo "ERP_WORKER_HOLD_BLOCKED: $*" >&2; exit 1; }
sha_ok() { [[ ${1:-} =~ ^[a-f0-9]{40}$ ]]; }
root_file() { [[ -f $1 && ! -L $1 && $(stat -c '%u:%a' "$1") == "$2" ]]; }
boot_id() { tr -d '[:space:]' < "$BOOT_ID_FILE"; }

lock() {
  install -d -o "$OPS_UID" -g "$OPS_GID" -m 0700 "$STATE"
  exec 8> "$STATE/lock"
  flock -w 30 8 || stop 'worker hold lock busy'
}

cmd=${1:-}
[[ $EUID == "$OPS_UID" ]] || stop 'root required'

case $cmd in
guard)
  # ExecCondition: no hold means ordinary behaviour. Otherwise exactly one start is
  # allowed, by an exception that is root-owned, bound to this boot and to the SHA
  # that is active now. The exception is consumed before the start is allowed.
  [[ -e $HOLD || -L $HOLD ]] || exit 0
  if root_file "$EXCEPTION" "$OPS_UID:600" && sha_ok "$(cat "$ACTIVE" 2>/dev/null || true)"; then
    line=$(cat "$EXCEPTION")
    active=$(cat "$ACTIVE")
    if [[ $line == "sha=$active boot=$(boot_id) run="* ]] &&
      mv -- "$EXCEPTION" "$EXCEPTION.used.$$" 2>/dev/null; then
      rm -f -- "$EXCEPTION.used.$$"
      echo "ERP_WORKER_HOLD_EXCEPTION_CONSUMED sha=$active"
      exit 0
    fi
  fi
  echo 'ERP_WORKER_HELD: start refused by the incident hold' >&2
  exit 1
  ;;
ensure)
  lock
  install -d -o "$OPS_UID" -g "$OPS_GID" -m 0755 "$DROPIN_DIR"
  want=$'[Service]\nExecCondition=/usr/local/sbin/erp-worker-hold guard\n'
  if [[ ! -f $DROPIN || $(cat "$DROPIN") != "${want%$'\n'}" ]]; then
    tmp=$(mktemp "$DROPIN.XXXXXX")
    printf '%s' "$want" > "$tmp"
    chmod 0644 "$tmp"; chown "$OPS_UID:$OPS_GID" "$tmp"
    mv -f -- "$tmp" "$DROPIN"
  fi
  systemctl daemon-reload
  # Effective settings must show the guard, otherwise the promotion must not run.
  if [[ $(systemctl show --value -p ExecCondition "$worker" 2>/dev/null) != *erp-worker-hold* ]]; then
    rm -f -- "$DROPIN"; systemctl daemon-reload || true
    stop 'start guard not effective after daemon-reload'
  fi
  active=$(systemctl is-active "$worker" 2>/dev/null || true)
  load=$(systemctl show --value -p LoadState "$worker" 2>/dev/null || true)
  enabled=$(systemctl is-enabled "$worker" 2>/dev/null || true)
  if [[ ! -e $PREVIOUS ]]; then
    printf 'active=%s load=%s enabled=%s hold=%s\n' "$active" "$load" "$enabled" \
      "$([[ -e $HOLD ]] && echo yes || echo no)" > "$PREVIOUS"
    chmod 0600 "$PREVIOUS"
  fi
  if [[ -e $HOLD ]]; then
    echo 'ERP_WORKER_HOLD_PRESENT'
  elif [[ $load == masked || $enabled == masked ]]; then
    echo 'ERP_WORKER_MASKED_PRESERVED'
  elif [[ $active != active ]]; then
    printf 'created=%s prior=%s reason=incident\n' "$(date -u +%FT%TZ)" "$active" > "$HOLD.new"
    chmod 0600 "$HOLD.new"; chown "$OPS_UID:$OPS_GID" "$HOLD.new"
    mv -f -- "$HOLD.new" "$HOLD"
    echo "ERP_WORKER_HOLD_INSTALLED prior=$active"
  else
    echo 'ERP_WORKER_ACTIVE_NO_HOLD_NEEDED'
  fi
  ;;
hold)
  reason=${2:-incident}
  [[ $reason =~ ^[a-z0-9-]{1,32}$ ]] || stop 'bad hold reason'
  lock
  if [[ ! -e $HOLD ]]; then
    printf 'created=%s reason=%s\n' "$(date -u +%FT%TZ)" "$reason" > "$HOLD.new"
    chmod 0600 "$HOLD.new"; chown "$OPS_UID:$OPS_GID" "$HOLD.new"
    mv -f -- "$HOLD.new" "$HOLD"
  fi
  echo "ERP_WORKER_HOLD_INSTALLED reason=$reason"
  ;;
grant)
  sha=${2:-}; run=${3:-}
  sha_ok "$sha" || stop 'grant needs a full SHA'
  [[ $run =~ ^[A-Za-z0-9._-]{1,64}$ ]] || stop 'grant needs a recovery run id'
  lock
  [[ -e $HOLD ]] || stop 'no hold to grant against'
  [[ $(cat "$ACTIVE" 2>/dev/null || true) == "$sha" ]] || stop 'active SHA differs from the approved SHA'
  install -d -o "$OPS_UID" -g "$OPS_GID" -m 0700 "$RUN"
  printf 'sha=%s boot=%s run=%s\n' "$sha" "$(boot_id)" "$run" > "$EXCEPTION.new"
  chmod 0600 "$EXCEPTION.new"; chown "$OPS_UID:$OPS_GID" "$EXCEPTION.new"
  mv -f -- "$EXCEPTION.new" "$EXCEPTION"
  echo "ERP_WORKER_START_EXCEPTION_GRANTED sha=$sha"
  ;;
revoke)
  rm -f -- "$EXCEPTION" "$EXCEPTION".used.* 2>/dev/null || true
  echo 'ERP_WORKER_START_EXCEPTION_REVOKED'
  ;;
release)
  sha=${2:-}
  sha_ok "$sha" || stop 'release needs a full SHA'
  lock
  [[ $(cat "$RECEIPT" 2>/dev/null || true) == "$sha" ]] || stop 'receipt does not name the verified SHA'
  [[ $(systemctl is-active "$worker" 2>/dev/null || true) == active ]] || stop 'worker not active'
  rm -f -- "$HOLD" "$EXCEPTION"
  echo "ERP_WORKER_HOLD_RELEASED sha=$sha"
  ;;
check-unverified)
  sha=${2:-}
  sha_ok "$sha" || stop 'check needs a full SHA'
  lock
  active=$(systemctl is-active "$worker" 2>/dev/null || true)
  if [[ ! -e $HOLD ]]; then
    echo 'ERP_WORKER_HOLD_NOT_PRESENT'; exit 0
  fi
  if [[ $active == active && $(cat "$RECEIPT" 2>/dev/null || true) != "$sha" ]]; then
    # The worker runs under the hold without a verified receipt: an interrupted
    # recovery. Stop it, bounded, and keep the hold.
    timeout "$STOP_BUDGET" systemctl stop "$worker" || true
    rm -f -- "$EXCEPTION"
    echo 'ERP_WORKER_UNVERIFIED_CANDIDATE_STOPPED'
    exit 2
  fi
  echo "ERP_WORKER_HOLD_STANDING active=$active"
  ;;
status)
  printf 'hold=%s exception=%s\n' "$([[ -e $HOLD ]] && echo yes || echo no)" \
    "$([[ -e $EXCEPTION ]] && echo yes || echo no)"
  ;;
*) stop 'usage: guard|ensure|hold <reason>|grant <sha> <run>|revoke|release <sha>|check-unverified <sha>|status' ;;
esac
