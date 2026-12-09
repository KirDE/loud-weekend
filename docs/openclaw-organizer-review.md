# OpenClaw organizer review

The organizer review wake-up can run the exact protected decision as the
site's `loud-weekend-automation` administrator. The receiver verifies the event
with its readiness bearer. A separate SSH key admits the organizer review
client, and the web host creates and removes a short-lived session through
[the administrator operator](production-deployment.md#administrator-automation-on-the-host).
The agent receives only the bounded organizer proof or receipt.

## Web host

After deploying the reviewed release, use a trusted root checkout of that
commit to install the fixed launcher. The operator must already be enabled.
The host runner uses the standard loopback port 3100.

```bash
install -d -o root -g root -m 0755 /usr/local/libexec/festival-radar
install -o root -g root -m 0755 scripts/deploy/organizer-review-ssh \
  /usr/local/libexec/festival-radar/organizer-review-ssh
useradd --system --no-create-home --home-dir /var/lib/festival-radar-organizer \
  --shell /bin/bash festival-radar-organizer
install -d -o root -g root -m 0755 /var/lib/festival-radar-organizer \
  /var/lib/festival-radar-organizer/.ssh
```

Create the dedicated account only if it is absent. Its home and authorized
keys stay root-owned. Put the dedicated OpenClaw public key in its root-owned,
0644 `.ssh/authorized_keys` with this prefix and no other keys:

```text
restrict,command="/usr/local/libexec/festival-radar/organizer-review-ssh" ssh-ed25519 <review-key>
```

Validate the following with `visudo -cf` in a temporary file before installing
it as root-owned, mode 0440 in `/etc/sudoers.d/festival-radar-organizer`:

```text
festival-radar-organizer ALL=(root) NOPASSWD: /usr/local/libexec/festival-radar/organizer-review-ssh ""
```

The forced command checks the SSH command name and accepts no arguments. Its
privileged phase starts only the current release's relay as `www-data`.
The relay accepts the exact organizer review envelope on bounded stdin and
calls the protected importer recipe route with one of two allowed operations.

## OpenClaw host

Deploy these reviewed files under `/usr/local/libexec/loud-weekend-organizer`
with root-owned directories and files. Only the client needs mode 0755.

- `scripts/organizer-review-client.mjs`
- `scripts/organizer-review-command.mjs`
- `scripts/recipe-review-io.mjs`
- `lib/ingestion/import-event-transport.mjs`

Create a separate Ed25519 key as the OpenClaw service account and keep its
private key in that account's private directory, mode 0600. Pin the web
host's independently verified SSH key in a root-owned known-hosts file.
Use absolute filenames and create root-owned
`/etc/loud-weekend/organizer-review.json` with read access for only the
OpenClaw service group, mode 0640:

```json
{
  "target": "festival-radar-organizer@web-host.example",
  "identityFile": "/home/openclaw/.ssh/loud-weekend-organizer",
  "knownHostsFile": "/etc/loud-weekend/organizer-review-known-hosts"
}
```

Add only the installed executable to the receiver's configured agent on the
Gateway host. Pass the configured receiver `agentId`:

```bash
openclaw approvals allowlist add --gateway --agent "$agent_id" \
  /usr/local/libexec/loud-weekend-organizer/scripts/organizer-review-client.mjs
```

Check that agent's effective exec policy. This installation requires only the
literal executable entry. Keep the existing policy for shell, SSH, other
executables and other agents. The dedicated key and fixed launcher enforce the
web boundary regardless of Gateway exec policy. Approval re-reads the sealed
proof and obtains the name inside the client, keeping official page text out of
the tool's command arguments.

Deploy the matching `scripts/import-event-receiver.mjs` to the existing
receiver installation. Update the installed runbook section for organizer
events to allow this scoped tool to decide. Earlier operator-only instructions
for organizer events otherwise conflict with the new receiver prompt. Enable
`"organizerReviewTool": true` in its private configuration after these checks:

1. Compare the installed client, helper, transport, receiver and web launcher
   hashes to the reviewed release. Run the existing inbound connectivity probe.
2. As the OpenClaw service account, run the outbound client with
   `inspect EVENT_ID SOURCE_ID ATTEMPT_ID CANDIDATE_ID` and fabricated identifiers
   of the correct format. Confirm the web route blocks the request. This check
   issues no model turn or publication. Confirm that the reverse key rejects
   any other SSH command.
3. Use a single authorized fresh event to verify the exact sealed proof,
   decision audit, public readback, replay and final message delivery receipt
   in the configured Telegram topic. Gateway admission, candidate approval
   and final message delivery are separate receipts.

The agent inspects the exact event, verifies the bounded organizer clause and
both dates, and requests approval only when the evidence agrees. The decision
repeats the protected checks in the application. After a ready inspection and
a verified `organizerEvent` approval, use the normal final reply to send one
concise Russian result with the event or candidate ID and audit ID. Say whether
the organizer changed. Include the publication ID only when there is one.
If the approval response is uncertain, retry the same exact approval once
in that run and use the reconciled receipt for the single final reply.

An event that is already decided at initial inspection or has become obsolete
stays quiet. An `administrator` receipt identifies a previous exact decision
by the same service actor and stays quiet as well. The receiver suppresses
duplicate admissions. Skip progress updates and separate messaging tools.
Missing service configuration or unresolved proof gets one precise escalation.
Native source retry behavior and the legacy import and provider paths keep
their own routing.

To disable this lane, remove the receiver's opt-in or set it to false, then
remove the agent's exact executable allowlist entry and the reverse key and
sudoers grant. The existing handoff remains available to the administrator.
