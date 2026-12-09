# OpenClaw lineup review

The `lineup` review profile uses the existing importer outbox for an exact
dated additive candidate. The receiver checks the protected readiness result.
A dedicated reverse SSH command can inspect the proof and submit its digest
through the existing on-host administrator. Approval rederives the exact
identity mapping and lineup plan in the publication transaction.

## Web host

Install the launcher from the reviewed release under the root-owned
`/usr/local/libexec/festival-radar` directory. Create the separate account only
if it is absent. Its home and authorized keys are root-owned.

```bash
install -o root -g root -m 0755 scripts/deploy/lineup-review-ssh \
  /usr/local/libexec/festival-radar/lineup-review-ssh
useradd --system --no-create-home --home-dir /var/lib/festival-radar-lineup \
  --shell /bin/bash festival-radar-lineup
install -d -o root -g root -m 0755 /var/lib/festival-radar-lineup \
  /var/lib/festival-radar-lineup/.ssh
```

Use the dedicated OpenClaw public key in the root-owned 0644 `authorized_keys`.

```text
restrict,command="/usr/local/libexec/festival-radar/lineup-review-ssh" ssh-ed25519 <review-key>
```

Validate the following with `visudo -cf` before installing it root-owned at
mode 0440 in `/etc/sudoers.d/festival-radar-lineup`.

```text
festival-radar-lineup ALL=(root) NOPASSWD: /usr/local/libexec/festival-radar/lineup-review-ssh ""
```

The forced command checks the SSH command name and starts the current
release's lineup relay as `www-data`. The relay accepts only
`inspectLineupEvent` and `approveLineupEvent` for a bounded lineup event.

## OpenClaw host

Install the following files from the same reviewed release in root-owned
directories under `/usr/local/libexec/loud-weekend-lineup`. Set the client
mode to 0755.

- `scripts/lineup-review-client.mjs`
- `scripts/lineup-review-command.mjs`
- `scripts/recipe-review-io.mjs`
- `lib/ingestion/import-event-transport.mjs`

Keep the dedicated private key under the OpenClaw service account with mode
0600. Pin the verified web host key in a root-owned known-hosts file. Use
absolute filenames in root-owned `/etc/loud-weekend/lineup-review.json` with
mode 0640 and read access for the OpenClaw service group.

```json
{
  "target": "festival-radar-lineup@web-host.example",
  "identityFile": "/home/openclaw/.ssh/loud-weekend-lineup",
  "knownHostsFile": "/etc/loud-weekend/lineup-review-known-hosts"
}
```

Allow exactly the installed client for the receiver's agent in Gateway exec
approvals.

```bash
openclaw approvals allowlist add --gateway --agent "$agent_id" \
  /usr/local/libexec/loud-weekend-lineup/scripts/lineup-review-client.mjs
```

Install the matching importer event receiver and transport together. Compare
all installed hashes with the release and verify the existing inbound probe.
Check that the reverse key rejects any other command and that a well-formed
fabricated lineup event returns blocked. Those probes exercise the transport
without an agent turn. Update the installed runbook to allow this scoped
lineup command, then enable `"lineupReviewTool": true` in its private config.

The agent inspects the exact event and checks the sealed source, edition
dates and planned additions. It submits the returned `proofSha256` for the
same event. A partial announcement confirms existing membership and appends
reviewed additions in source order. Existing rows retain their positions.
The partial proof can include proposed name-only additions with an official
act path and zero current identity owners. Approval rechecks those names and
creates unresolved catalogue identities atomically with publication.
Require the matching `lineup-review-command.mjs` on both hosts before enabling
a partial-link recipe. A successful new decision gets one final Russian reply, including
the audit ID and the publication ID when present. An obsolete event or a
previous decision stays quiet. Native backoff owns retry timing for typed
collection failures.

Before selecting a real lineup recipe, verify native collection, protected
decision, exact receipt replay and the final reply in the configured topic.
Read back the edition and bounded publication effects. To disable the tool,
remove the opt-in, executable allowlist entry and dedicated reverse key and
sudoers grant. The existing protected lineup review remains available to
the operator.
