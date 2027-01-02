# Database scheduler operations

The root-owned `start-db-due COMMIT health|ingest|drain` wrapper checks the exact
active release and serializes with deployment. Source fetching also holds the
shared source-fetch lock. Only the fixed `due-health` and `due-scheduler-health`
operations are exposed through the deploy-user activation entrypoint.

`due-health` returns count-only database health. `due-scheduler-health` returns
bounded timer/service and heartbeat status. No command exposes private artifacts,
credentials, raw systemd output or arbitrary shell arguments.

The scheduled tick runs one bounded database-due fetch and drains notifications
on idle and failed fetches. Its audited heartbeat distinguishes fetch and drain
errors. The tick audit may include a fixed `stage` on fetch-side failure:
`claim` (claiming a due source failed), `source_setup` (its stored recipe is not usable),
`capture_cleanup`, `fetch` or `extraction`; raw child diagnostics are not forwarded.
After a successful drain, `import_failed` counts the import events that will be tried again.
`import_settled` counts those settled without a message by [reason](import-conflict-agent.md#outbox-and-transport),
for example `import_settled=superseded:2,already_sent:1`.
`request_failed=1` means that a [festival request](festival-requests.md) did not reach the agent and will be sent again.
`reply_failed` counts the [replies to requesters](festival-requests.md#reply-to-the-requester) that will be tried again.
Missing or stale heartbeat evidence is not healthy.

A failed `ingest` operation prints the same stage, for example `DB_DUE_FAILURE_STAGE fetch`.
If this line is missing, the worker reported no known stage.

Deployment stops the ingestion timer and rearms it only after exact release and
database health. If the deployment fails, the timer stays off, and the root-owned
marker `/var/lib/festival-radar-scheduler/rearm-pending` tells the next successful
deployment to rearm it. A timer paused by an operator has no marker and remains
paused; a successful deployment then prints that the timer stays off.

- To resume earlier, run `systemctl enable --now festival-radar-db-due.timer` as
  root. The first tick of the active timer removes the marker.
- To keep ingestion paused after a failed deployment, delete the marker.

Ingestion runs of the scheduled tick have the trigger `SCHEDULE`, even if an
administrator made the source due early; that action keeps its own audit entry.
The `ingest` operation, a direct importer call and an administrator refresh have
the trigger `MANUAL`. The trigger does not decide whether a result is published.
Runs that earlier releases stored as `MANUAL` are not rewritten.
