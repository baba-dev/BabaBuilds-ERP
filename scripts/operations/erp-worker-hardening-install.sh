#!/usr/bin/env bash
# Install (or roll back) the ERP-worker-only restart/stop/journal drop-in.
# Touches ONLY bababuilds-erp-worker.service.d. It never restarts or stops any
# unit, never changes sibling apps, journald or CPU quotas, and keeps the previous
# state for rollback. Usage: erp-worker-hardening-install.sh install <dropin.conf>
#                            erp-worker-hardening-install.sh rollback
set -Eeuo pipefail
stop() { echo "ERP_WORKER_HARDENING_BLOCKED: $*" >&2; exit 1; }
EXPECTED_DROPIN_SHA256=a399f965c45b78fe4cfa2b785c80ca5a649945b6e9e050fc5fd26bf9c09540c6
ROOT=${ERP_HARDENING_ROOT:-}
[[ -n $ROOT || $EUID == 0 ]] || stop 'root required'
UNIT=bababuilds-erp-worker.service
DIR=$ROOT/etc/systemd/system/$UNIT.d
CONF=$DIR/yy-erp-worker-hardening.conf
STATE=$ROOT/var/lib/bababuilds-erp/worker-hardening
action=${1:-}

# Effective setting -> microseconds / plain value, via systemd itself.
usec() { systemd-analyze timespan "$1" | awk '/μs:/ {print $2; exit}'; }
effective() { systemctl show --value -p "$1" "$UNIT"; }
verify_effective() {
  local got
  got=$(effective RestartPreventExitStatus); [[ $got == *78* ]] || return 1
  got=$(effective StartLimitBurst); [[ $got == 3 ]] || return 1
  got=$(effective StartLimitIntervalUSec); [[ $(usec "$got") == 180000000 ]] || return 1
  got=$(effective RestartUSec); [[ $(usec "$got") == 15000000 ]] || return 1
  got=$(effective TimeoutStopUSec); [[ $(usec "$got") == 150000000 ]] || return 1
  got=$(effective LogRateLimitIntervalUSec); [[ $(usec "$got") == 30000000 ]] || return 1
  got=$(effective LogRateLimitBurst); [[ $got == 60 ]] || return 1
}

case $action in
install)
  src=${2:-}
  [[ -f $src && ! -L $src ]] || stop 'drop-in source missing'
  [[ $(sha256sum -- "$src" | cut -d' ' -f1) == "$EXPECTED_DROPIN_SHA256" ]] ||
    stop 'drop-in does not match the reviewed pin'
  systemctl cat "$UNIT" >/dev/null 2>&1 || stop 'worker unit not found'
  mkdir -p "$DIR" "$STATE"
  chmod 700 "$STATE"
  # Record the previous state before any change: file (if any) and effective settings.
  snap=$STATE/previous
  rm -rf -- "$snap"; mkdir -p "$snap"
  if [[ -e $CONF ]]; then cp -p -- "$CONF" "$snap/yy-erp-worker-hardening.conf"; else : >"$snap/ABSENT"; fi
  systemctl show -p Restart -p RestartUSec -p RestartPreventExitStatus -p TimeoutStopUSec \
    -p StartLimitBurst -p StartLimitIntervalUSec -p LogRateLimitIntervalUSec \
    -p LogRateLimitBurst "$UNIT" >"$snap/effective.txt"
  pid_before=$(systemctl show --value -p MainPID "$UNIT")
  tmp=$(mktemp -p "$DIR" .hardening.XXXXXX)
  install -m 0644 -o root -g root -- "$src" "$tmp" 2>/dev/null || install -m 0644 -- "$src" "$tmp"
  mv -f -- "$tmp" "$CONF"
  systemctl daemon-reload
  if ! verify_effective; then
    "$0" rollback >&2 || true
    stop 'effective settings differ after daemon-reload; previous state restored'
  fi
  [[ $(systemctl show --value -p MainPID "$UNIT") == "$pid_before" ]] ||
    stop 'worker process changed during installation'
  echo "ERP_WORKER_HARDENING_INSTALLED sha256=$EXPECTED_DROPIN_SHA256"
  ;;
rollback)
  snap=$STATE/previous
  [[ -d $snap ]] || stop 'no previous state recorded'
  if [[ -f $snap/yy-erp-worker-hardening.conf ]]; then
    install -m 0644 -- "$snap/yy-erp-worker-hardening.conf" "$CONF"
  else
    rm -f -- "$CONF"
  fi
  systemctl daemon-reload
  echo 'ERP_WORKER_HARDENING_ROLLED_BACK'
  ;;
*) stop 'usage: install <dropin.conf> | rollback' ;;
esac
