# OpenClaw linked admission review

The importer queues an `admission` review event when the native worker
completes the exact pending candidate. Readiness is checked against the
current source, edition, generation and unchanged catalogue baseline.
The event identifies the attempt, capture and manifest. Shared-origin
deferral and failed collection follow the existing native schedule.

The scoped client exposes `inspectAdmissionEvent`, `approveAdmissionEvent`
and `holdAdmissionEvent` through the on-host automation operator. It accepts
the exact stored event and, for approval or hold, the returned decision digest.
The application replays the protected evidence and checks current state
inside the publishing transaction. Existing date corrections stay pending
for an explicitly authorized administrator. The scoped decision may confirm
unchanged facts, apply a supported change or report a specific blocker.
If the agent is uncertain after a ready inspection, the hold records one
audit for that delivery and leaves the candidate available to administrators.

## Web host

Install the launcher from the reviewed release under the root-owned
`/usr/local/libexec/festival-radar` directory. Create the separate account
only if absent. Its home and authorized keys remain root-owned.

```bash
install -o root -g root -m 0755 scripts/deploy/admission-review-ssh \
  /usr/local/libexec/festival-radar/admission-review-ssh
useradd --system --no-create-home --home-dir /var/lib/festival-radar-admission \
  --shell /bin/bash festival-radar-admission
install -d -o root -g root -m 0755 /var/lib/festival-radar-admission \
  /var/lib/festival-radar-admission/.ssh
```

Authorize the dedicated OpenClaw public key in the root-owned 0644
`authorized_keys` file with the exact forced command:

```text
restrict,command="/usr/local/libexec/festival-radar/admission-review-ssh" ssh-ed25519 <review-key>
```

Validate the following with `visudo -cf` and install it root-owned at mode
0440 in `/etc/sudoers.d/festival-radar-admission`.

```text
festival-radar-admission ALL=(root) NOPASSWD: /usr/local/libexec/festival-radar/admission-review-ssh ""
```

The launcher allows no arguments and invokes only the selected release's
admission relay as `www-data`. The relay uses the existing short-lived
loopback operator session. The agent's dedicated key cannot obtain the
session or call generic administrator operations through this relay.

## OpenClaw host

Install the reviewed files under `/usr/local/libexec/loud-weekend-admission`
in root-owned directories. Set the client executable to mode 0755.

- `scripts/admission-review-client.mjs`
- `scripts/admission-review-command.mjs`
- `scripts/recipe-review-io.mjs`
- `lib/ingestion/import-event-transport.mjs`

Keep the dedicated private key under the OpenClaw service account with mode
0600. Pin the verified web host key in a root-owned known-hosts file. Use
absolute filenames in root-owned `/etc/loud-weekend/admission-review.json`
with mode 0640 and read access for the OpenClaw service group.

```json
{
  "target": "festival-radar-admission@web-host.example",
  "identityFile": "/home/openclaw/.ssh/loud-weekend-admission",
  "knownHostsFile": "/etc/loud-weekend/admission-review-known-hosts"
}
```

Allow only the installed executable for this agent:

```bash
openclaw approvals allowlist add --gateway --agent "$agent_id" \
  /usr/local/libexec/loud-weekend-admission/scripts/admission-review-client.mjs
```

Deploy the matching receiver and event transport together. Compare installed
hashes with the reviewed release. Run the existing inbound connectivity probe.
Confirm the reverse key rejects any different command and that a well-formed
fabricated admission event returns a blocked response without a model turn.
Update the installed runbook to allow the exact scoped client, then set
`"admissionReviewTool": true` in the receiver's private configuration.

## Decision and delivery

The client returns a bounded plan, exact evidence, and decision digest. After
checking the existing source, homepage dates, child route and stock evidence,
the agent submits that same digest when the plan agrees. If the approval or
hold response is lost, the agent can retry that exact command once to recover
its original audit ID and the publication ID when applicable. A later
administrator decision leaves the original hold receipt readable. A recorded hold
stops automatic decisions for that event. If the first inspection finds an
approval, an administrator rejection, a recorded hold, or an obsolete event,
the client requests no reply. A genuine blocker on a pending case is reported once.

For a verified new decision, the client renders one Russian terminal message
from the audited outcome. The receiver requests the normal final reply in its
configured Telegram account, chat and topic. Its durable SSH acknowledgement
records the Gateway run ID, which proves admission to Gateway. For live
acceptance, also read the actual Telegram message and its delivery receipt
from that run. Match the candidate, audit ID, no-op or publication result,
account and topic. A command transcript or Gateway admission alone does not
establish terminal delivery.

Release acceptance remains in #881. Verify the actual publication or exact
no-op, the filtered notification effects, the original receipt on replay and
the Telegram message for a single authorized native case. To disable the
tool, remove the receiver opt-in, executable allowlist entry, reverse key
and sudoers grant. The existing administrator workflow remains available.
