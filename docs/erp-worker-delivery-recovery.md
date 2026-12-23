# Delivery recovery before the worker resumes

Run the aggregate-only preflight before any live worker start. It is read-only (`BEGIN READ ONLY`), prints counts
and ages only, and never prints ids, recipients, addresses, payloads, workspace ids or connection strings.

```bash
DATABASE_URL=... ERP_REDIS_JOB_URL=... ERP_REDIS_NAMESPACE=... \
  node scripts/operations/erp-delivery-preflight.mjs --redis --require-no-active-claims
```

The report ends with `recoveryApproval`: `approved_pending` and `approved_attempted_unresolved` are the two numbers the protected
recovery workflow (`erp-worker-recovery.yml`) asks for, counted exactly as the recovery operator recounts them before the
start (every `PENDING` external row, and every external row with an attempt marker still `PENDING`, `CLAIMED` or `UNCERTAIN`).
Enter them only after reviewing the report; the operator refuses to start if the live counts are higher or any `CLAIMED` row exists.

Exit 3 means a valid-lease claim exists: the owner must finish; recheck after the drain. `review` lists items that
need a named owner and the existing audited recovery path (`/admin/jobs/deliveries`, typed confirmation, audit log).

| Observed state | Rule |
|---|---|
| Due `PENDING`, no external attempt | Review stale or time-sensitive work first (age buckets). Eligibility, scope, preferences and schedule are rechecked at delivery. Deterministic job ids. |
| `CLAIMED`, valid lease | Blocks handoff; recheck after drain. |
| Expired `CLAIMED`, no attempt | Left as is for the audited pre-send recovery. Never reset automatically. |
| `UNCERTAIN` or any row with an external attempt | Quarantined for provider evidence. Never inferred delivered from an empty queue, exit or elapsed time. A `PENDING` row that already has an attempt is never claimed or published (corruption guard). |
| `PROVIDER_ACCEPTED`, `SUPPRESSED`, `FAILED` | Preserved. Reports reconcile only when every required recipient accepted. No resend of accepted recipients. |

Throughput floor: notifications concurrency 2, 20/min; reports concurrency 1, 6/min; one external attempt per queue
job. The estimate in the output is a lower bound from those limits. A Redis key count is not a job count:
`QUEUE_DATABASE_MISMATCH` means the database-eligible external work and the waiting/delayed/active queue totals
differ and must be explained before start. Do not use SQL edits, a broad retry or a bulk resend; selective
cancellation outside supported transitions is a separate decision made while consumers stay stopped.
