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

## Handoff, hold and recovery (Commit 7)

Web promotion and worker handoff are separate results. A healthy web release with an
unverified worker is reported as **incomplete**, never as success.

### Start guard and incident hold (`erp-worker-hold`)

- The protected web promotion first installs `/usr/local/sbin/erp-worker-hold` (blob-pinned in
  `deploy.yml`) and runs `erp-worker-hold ensure` **before** the shared runtime switch. It adds a
  worker-only drop-in `yz-erp-worker-start-guard.conf` (`ExecCondition=… guard`), shows the
  guard effective after `daemon-reload`, and, if the worker is failed or inactive, creates a
  root-owned hold at `/var/lib/bababuilds-erp/worker-hold/hold`. If the guard cannot be shown
  effective the step fails and the runtime is not switched. A masked worker keeps its mask; an
  existing hold is preserved; a running worker is left alone.
- While the hold exists only a **single-start exception** lets the unit start: a root-owned 0600
  file under `/run/bababuilds-erp/`, bound to the active SHA, this boot and the recovery run, and
  consumed by the guard before the start. A reboot, a different SHA, or a second start (for
  example a systemd restart after a crash) is held again.
- The hold is lifted only by `release <sha>`, which requires the receipt to name that SHA and the
  worker to be active. A failed or interrupted candidate leaves the hold in place.

### Handoff (`erp-phase5-worker-sync`)

Runs after the web promotion under the **host deployment lock** (the promoter's own lock file, so a
concurrent promotion is refused rather than raced). Identity is rechecked after the lock and again
before the receipt commit.

| Condition | Result |
| --- | --- |
| No receipt on an activated host | Blocked; never permission to activate again |
| Active worker, receipt = SHA, live evidence | `ALREADY_VERIFIED`, no restart (process identity, PID, invocation and two fresh healthy cycles) |
| Active worker, receipt = SHA, stale/degraded/other-invocation heartbeat or reused PID | Blocked with the failed check; no restart |
| Healthy worker on an older release | `--check` the candidate, no outstanding claims, quiesce and drain (a non-clean stop blocks), recheck claims after the stop, start once |
| Failed, inactive, held or stopped worker | `RECOVERY_REQUIRED` (exit 75); never silently started |
| Disabled flags, bad receipt, state mismatch | Blocked with the exact check; flags and receipts are never changed |
| Candidate not healthy within 60 s, restarts, loses progress or the session is interrupted | Candidate stopped (only if still the same invocation), old receipt and hold kept, `ROLLOUT_FAILED` |

Readiness never relies on journal text. It needs a stable PID and invocation, no restart
increment, two advancing `ok` cycles of the deploy marker written by that invocation for that
release at or after the start, a public pulse equal to the marker's, and a real remaining TTL of
1–35 s for both keys (read with `erp-worker.mjs --heartbeat`, which writes nothing). The receipt is
committed atomically only after a final sibling-service check.

### Protected recovery (`erp-worker-recovery.yml`)

`workflow_dispatch` only, under `erp-production`. It requires the exact latest reviewed `main` SHA,
a verified successful web promotion for it, and the **reviewed aggregate counts** from
`erp-delivery-preflight` (`approved_pending`, `approved_attempted_unresolved`). The operator
rechecks the live counts immediately before the start: more pending or attempted-unresolved rows
than reviewed, or any CLAIMED row, returns it for review. It needs an existing hold, an unmasked
unit and a valid historical receipt. A failed service alone never approves a start.

### Visibility

`erp-phase5-sitewide.yml` publishes a SHA-keyed summary and an `ERP worker handoff` commit status
(failure whenever the worker is unverified) and, after a failed handoff, runs the bounded
`check-unverified` step. `erp-worker-completion-check.yml` is a scheduled, GitHub-only check that
marks a release incomplete if no handoff result was ever recorded; nothing waits on a downstream
workflow.

### Pause

`erp-phase5-sitewide-pause` restarts the worker only if it was running; a stopped worker stays
stopped, and a failed worker restart leaves it stopped under the hold. Changing producer flags
alone can re-enable synchronous delivery paths in the web app: contain a worker incident with the
worker-only hold above, not by editing the flags.
