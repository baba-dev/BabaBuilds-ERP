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

## Release gate: the packaged worker must run

Both ARM64 build paths (PR `arm64-release`, trusted-main `arm64-build`) run `scripts/ci/worker-artifact-smoke.mjs`
on the exact verified archive after packaging and before upload: clean extraction outside the checkout, no
`NODE_PATH`/`NODE_OPTIONS`, no ancestor `node_modules`, `--check` writes nothing, a live boot against disposable
PostgreSQL 17 and jobs Redis (two advancing healthy pulses bound to the SHA and invocation, one in-app event
exactly once, notification/report consumers start, CPU and output bounded, SIGTERM exits cleanly and the pulse
expires), plus negative runs on disposable copies (driver removed, transitive module removed, corrupt entry,
denied credentials, Redis killed under a healthy worker). Evidence (`worker-smoke.json`) records the archive
SHA-256 and git SHA; the transfer and promote jobs recheck it against the downloaded archive before any VPS copy.
The Redis 7 run is mandatory. A Redis 8 run (production's version) is recorded but advisory; its result is the
documented version-gap evidence. Not covered: interrupting PostgreSQL mid-run and an injected 100,000-error flood
against the packaged process (the flood limits are unit-tested in `tests/jobs/worker-diagnostics.test.ts`).
