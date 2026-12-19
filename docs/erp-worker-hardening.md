# ERP worker hardening (restart, stop and log limits)

Worker-only. No sibling unit, journald, CPU quota or PostgreSQL/Redis setting changes.

| Behavior | Setting |
|---|---|
| Permanent initialization defect (bad config, missing driver, denied credentials, missing schema) | worker exits **78**; `RestartPreventExitStatus=78` |
| Transient failure | `Restart=on-failure`, `RestartSec=15s`, at most 3 starts per 180s |
| Normal stop | worker drains in-flight work for up to **135s** (`ERP_WORKER_DRAIN_MS`, bounded 1s-135s); `TimeoutStopSec=150s` |
| Startup failure / burst with no active work | 10s cleanup deadline |
| Drain expires | terminal `DRAIN_TIMEOUT`, nonzero exit; leases and delivery rows are left untouched for the audited recovery path |
| Journal | `LogRateLimitIntervalSec=30s`, `LogRateLimitBurst=60` for this unit only (secondary to the worker's own limits) |

Install (root, does not restart the worker; the previous drop-in and effective settings are kept for rollback):

```bash
sudo bash scripts/operations/erp-worker-hardening-install.sh install ops/systemd/bababuilds-erp-worker-hardening.conf
sudo bash scripts/operations/erp-worker-hardening-install.sh rollback
```

The installer refuses a drop-in that does not match its pinned SHA-256, reloads systemd, verifies the
effective values with `systemctl show`, and restores the previous state if they differ. Change the drop-in
only together with the pin in the installer. A forced kill (SIGKILL after timeout) or `DRAIN_TIMEOUT` means
an unresolved claim may exist and must block any automatic handoff.
