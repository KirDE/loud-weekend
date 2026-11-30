# Production deployment access

Production uses the unprivileged `festival-radar-deploy` account. Its SSH key may
write only to `/var/lib/festival-radar-deploy/incoming`; it has no interactive
root access. The deploy account can invoke
the root-owned `activate-release` and `upgrade-deployment-assets` wrappers
in `/usr/local/libexec/festival-radar`, not a shell or a caller-supplied installer.
The activation wrapper checks the caller, commit and incoming file paths, types
and owners before invoking the reviewed installer.

Provision or rotate the key from a trusted root checkout:

```bash
sudo bash scripts/deploy/bootstrap-deploy-user.sh /path/to/reviewed-public-key
```

Verify with `ssh production id` and
`ssh production sudo -n /usr/local/libexec/festival-radar/activate-release 0000000000000000000000000000000000000000`.
The first must report the deploy user; the second must reach the wrapper and
reject the missing deployment inputs. Roll back by restoring the previous authorized key
and root-owned wrapper files from the server backup. Remove obsolete root key
authorization only after a successful deployment and external health checks.

## Deployment asset downloads and first rollout

Before uploading or activating a release, the workflow runs the **already installed**
`upgrade-deployment-assets` helper. It checks that the requested SHA is the
current GitHub main head, then fetches the root-managed scripts from that exact
commit over HTTPS and validates all of them before installing any. The helper
retries only curl receive failures (exit 56): at most three attempts per GET,
with 1s and 2s delays and a 20s timeout per attempt. It discards partial files
before retrying. Other failures and exhausted retries stop the deployment.

On the first deployment containing this change, the old helper still makes the
initial downloads. If it returns curl 56, Actions retries only the asset
updater once, before upload or activation. The new helper returns exit 6 on
exhaustion so Actions does not retry it again. A successful update installs
the retrying helper; no separate host edit or new sudo grant is needed. Verify the root-owned
`DEPLOYMENT_ASSETS_COMMIT` and the installed helper against the reviewed release
SHA after deployment. The marker alone does not prove that the app activated.

If that bootstrap fails, check the exact Actions attempt, the installed assets
marker (read-only), the current main SHA and live deployment health before
deciding whether to rerun. Rerun an authorized exact-SHA deploy only after
confirming it is still current, no equivalent deploy is running or has
succeeded, and the failure occurred before upload or activation. If activation
may have begun, reconcile its actual state first; do not blindly retry the
workflow, SSH, upload or activation commands.

## Notification scheduler

Deployments install `festival-radar-notifications.timer` on the production host.
It invokes the authenticated loopback dispatcher every ten minutes, uses `flock`
to prevent overlap, and records only timestamps and aggregate statuses in the
shared scheduler-state file. GitHub Actions retains a manual diagnostic dispatch
but is not the production scheduler.

Verify ownership and cadence with `systemctl status
festival-radar-notifications.timer`, `systemctl list-timers
festival-radar-notifications.timer`, and
`journalctl -u festival-radar-notifications.service`. The public
`/api/health/notification-scheduler/` endpoint returns 503 when the last
successful completion is missing, failed, or older than twenty minutes. A failed
unit is retried on the next timer interval; after correcting the underlying
secret, provider, or application failure, run `systemctl start
festival-radar-notifications.service` and verify the health endpoint returns 200.

## Node.js runtime

Development, Quality CI and production builds use Node.js 26.13.0, pinned in
`.node-version`. The supported package engine is Node.js >=26.13.0 <27 and
`@types/node` tracks major 26. The release bundles the builder’s Node binary
and npm; web, importer and playlist workers use that release-local runtime,
not the host-wide Node installation. Runtime packaging rejects a builder whose
Node version differs from `.node-version`. Roll back using the previous release
with its own bundled runtime; do not replace the system Node binary.

Node 26 Linux prerequisites: install the distribution's `libatomic1` package
(alongside the supported glibc/libstdc++ runtime) before deployment. The installer
executes the archive's actual Node binary before changing releases, timers, or
assets, and fails closed with the loader error and a provisioning hint if any
shared library is missing. It does not install host packages automatically.
