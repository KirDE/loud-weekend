# OpenClaw archive review

The native worker acknowledges a confirmed old archive without invoking a
model. A current or ambiguous homepage creates a protected review case. The
case ID stays stable across identical observations and resolves to the current
sealed candidate. A different observation can open a new case.

The scoped client exposes `inspectArchiveEvent` and `holdArchiveEvent` through
the on-host operator. Inspection returns bounded evidence and an exact proof
digest. Hold checks the current source, generation, attempt, candidate and
sealed manifest inside the same transaction that writes the audit. It leaves
the case actionable for the project lead. The agent has no publication or
rejection operation for this profile.

## Web host

Install the launcher from the reviewed release under the root-owned
`/usr/local/libexec/festival-radar` directory. Create the separate account only
if absent. Its home and authorized keys remain root-owned.

```bash
install -o root -g root -m 0755 scripts/deploy/archive-review-ssh \
  /usr/local/libexec/festival-radar/archive-review-ssh
useradd --system --no-create-home --home-dir /var/lib/festival-radar-archive \
  --shell /bin/bash festival-radar-archive
install -d -o root -g root -m 0755 /var/lib/festival-radar-archive \
  /var/lib/festival-radar-archive/.ssh
```

Authorize the dedicated OpenClaw public key in the root-owned 0644
`authorized_keys` file with this forced command.

```text
restrict,command="/usr/local/libexec/festival-radar/archive-review-ssh" ssh-ed25519 <review-key>
```

Validate the following with `visudo -cf` and install it root-owned at mode
0440 in `/etc/sudoers.d/festival-radar-archive`.

```text
festival-radar-archive ALL=(root) NOPASSWD: /usr/local/libexec/festival-radar/archive-review-ssh ""
```

The launcher accepts only the archive SSH command and passes bounded input to
the current release's relay as `www-data`. The relay uses the existing
short-lived loopback operator session. It exposes no generic administrator
commands or session details to the client.

## OpenClaw host

Install the client and its dependencies from the same reviewed release in
root-owned directories under `/usr/local/libexec/loud-weekend-archive`.
Set the client executable to mode 0755.

- `scripts/archive-review-client.mjs`
- `scripts/archive-review-command.mjs`
- `scripts/recipe-review-io.mjs`

Keep the dedicated private key under the OpenClaw service account at mode 0600
and pin the verified web host key in a root-owned known-hosts file. Write the
target, `identityFile` and `knownHostsFile` in root-owned
`/etc/loud-weekend/archive-review.json` at mode 0640, using the
`festival-radar-archive` target account and absolute file paths. Allowlist only
the installed archive client for this agent.

Install and verify the matching receiver files from the same release. With a
fabricated case, check that the reverse key rejects any different command and
the scoped command returns a blocked response without a model turn. Update the
installed runbook to allow the exact client before enabling
`"archiveReviewTool": true` in the receiver's private configuration.

## Decision and delivery

Inspect with `inspect <eventId> <sourceId>`. For a ready case, run
`hold <eventId> <sourceId> <proofSha256>` with the returned digest. If the
candidate changed between these commands, inspect the case again and use the
new proof. On a lost hold response, repeat that exact hold once. It returns
the same audit ID even after capture body cleanup. A fresh inspection of an
already held case asks for silence. Subsequent identical observations keep
the case available to the project lead with the original hold audit ID.

The client returns a Russian terminal message after a verified hold. Use it
as the normal final reply in the configured Telegram account, chat and topic.
The receiver records the Gateway run ID. Verify the actual terminal message
and delivery receipt from that run, including the case and audit ID. Verify
native cadence and the absence of publication and provider effects.

Before production archive selection, verify the released reverse client and
configured Telegram destination. Use the reviewed retained evidence with the
[protected selection operation](ingestion-persistence.md#protected-archive-selection).
To disable the tool, remove the receiver opt-in, allowlist entry, reverse
key and sudoers grant. The administrator case and decision route remains
available.
