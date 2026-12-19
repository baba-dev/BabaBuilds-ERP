#!/usr/bin/env bash
# Emergency sitewide E/P/R cutout. Leaves PostgreSQL delivery ledger untouched.
# Restarts ERP web, and the worker only if it was running; graceful worker SIGTERM drain.
set -Eeuo pipefail
stop() { echo "ERP_PHASE5_SITEWIDE_PAUSE_BLOCKED: $*" >&2; exit 1; }
[[ $EUID == 0 ]] || stop 'root required'
web=bababuilds-erp.service
worker=bababuilds-erp-worker.service
# The web must be up. A worker that is already stopped (failed, held or stopped on
# purpose) is never started by this command: its producer flags are paused and it stays
# stopped for the protected recovery path to decide.
[[ $(systemctl is-active "$web" 2>/dev/null) == active ]] || stop "ERP unit $web inactive"
worker_was_active=false
[[ $(systemctl is-active "$worker" 2>/dev/null) == active ]] && worker_was_active=true
for unit in "$web" "$worker"; do
  path=/etc/systemd/system/$unit.d/zz-erp-phase5-sitewide.conf
  [[ -f $path && ! -L $path && $(stat -c '%u:%a' "$path") == 0:644 ]] ||
    stop "sitewide override missing or not root-owned: $unit"
done
# Pause new producer intents first. Existing accepted/UNCERTAIN rows are NEVER reset.
for unit in "$web" "$worker"; do
  path=/etc/systemd/system/$unit.d/zz-erp-phase5-sitewide.conf
  tmp=$(mktemp "$path.XXXXXX")
  sed \
    -e 's/^Environment=ERP_REDIS_SITEWIDE_DELIVERY_APPROVED=true$/Environment=ERP_REDIS_SITEWIDE_DELIVERY_APPROVED=false/' \
    -e 's/^Environment=ERP_REDIS_NOTIFICATION_EMAIL_ENABLED=true$/Environment=ERP_REDIS_NOTIFICATION_EMAIL_ENABLED=false/' \
    -e 's/^Environment=ERP_REDIS_NOTIFICATION_PUSH_ENABLED=true$/Environment=ERP_REDIS_NOTIFICATION_PUSH_ENABLED=false/' \
    -e 's/^Environment=ERP_REDIS_REPORT_EMAIL_ENABLED=true$/Environment=ERP_REDIS_REPORT_EMAIL_ENABLED=false/' \
    "$path" > "$tmp"
  chmod 0644 "$tmp"
  chown root:root "$tmp"
  mv -f -- "$tmp" "$path"
done
systemctl daemon-reload
systemctl restart "$web" || stop 'ERP web pause restart failed'
if [[ $worker_was_active == true ]]; then
  if ! systemctl restart "$worker"; then
    # Failure path: leave the worker STOPPED (and held) rather than half-started.
    systemctl stop "$worker" >/dev/null 2>&1 || true
    [[ -x /usr/local/sbin/erp-worker-hold ]] && /usr/local/sbin/erp-worker-hold hold pause-failed >/dev/null 2>&1 || true
    stop 'ERP worker pause restart failed; worker left stopped'
  fi
fi
units=("$web" menuminute-web.service menuminute-worker.service clubkeep-web.service)
[[ $worker_was_active == true ]] && units+=("$worker")
for unit in "${units[@]}"; do
  [[ $(systemctl is-active "$unit" 2>/dev/null) == active ]] || stop "service unavailable: $unit"
done
[[ $worker_was_active == true ]] || echo 'ERP_WORKER_WAS_STOPPED_LEFT_STOPPED'
# Changing producer flags alone can re-enable synchronous delivery paths in the web app;
# contain a worker incident with worker-only measures, not by flipping these flags.
echo 'ERP_PHASE5_SITEWIDE_EXTERNAL_DELIVERY_PAUSED'
echo 'ERP_POSTGRES_DELIVERY_LEDGER_PRESERVED_NO_REPLAY_NO_MIGRATIONS'
