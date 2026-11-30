# Production deployment access

Production uses the unprivileged `festival-radar-deploy` account. Its SSH key may
write only to `/var/lib/festival-radar-deploy/incoming`; it has no interactive
root access. The only permitted sudo command is the root-owned
`/usr/local/libexec/festival-radar/activate-release` wrapper with a commit SHA.
The wrapper rejects unexpected callers, paths, symlinks, owners, and commit
formats before invoking the reviewed installer.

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

## Automatic container release and migrations

Every push to `main`, including a merged PR, starts **Deploy production**.
`workflow_dispatch` is only a recovery entry point. Production deployments remain
serialized; GitHub can supersede an older *pending* release with a newer push.
The workflow builds the app, packages the original host worker files and builds
a commit-labelled runtime image. The existing restricted SSH activation
checks the image archive checksum before loading it, then verifies its commit
label and pins the destination Docker daemon’s image ID before changing the schema.
It does not grant the SSH account direct Docker access or require a registry credential.

Use Prisma's existing migration ledger. A short-lived container from the same
image as the web service runs `prisma migrate deploy` before activation; it
receives only the database URL. Failure prevents the new web release from
starting. Do not initialize a second migration ledger or automatically reverse
database changes on application rollback. Keep schema changes compatible
with the prior release, which can be restored by existing runtime rollback.
Keep its Docker image until the replacement passes public health checks.

The web service runs the commit image as UID/GID 33, without Linux capabilities.
It binds only to loopback and uses host networking for the existing localhost
PostgreSQL connection; no database listener or external port changes. Production
environment values are passed at runtime, never added to image layers. The only
host mount in the web container is the read-only scheduler-health directory.
Scheduled ingestion and provider workers remain on the host. A failed first
container activation can restore the previous native web release.

Quality runs the actual image with a disposable PostgreSQL database and checks a
repeat migration, the Prisma adapter, Python dependencies and exact-commit
HTTP health. For rollout, check the exact main-push run and public
`/api/health/deployment/`; on the host inspect `loudweekend-web` and compare
its image revision to the deployed commit. Do not use manual workflow dispatch
to compensate for a queued automatic run.
