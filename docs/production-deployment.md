# Production deployment access

Production uses the unprivileged `festival-radar-deploy` account. Its SSH key may
write only to `/var/lib/festival-radar-deploy/incoming`; it has no interactive
root access. Sudo permits only two root-owned wrappers in
`/usr/local/libexec/festival-radar/`, each with a commit SHA.
`upgrade-deployment-assets` installs both wrappers and the installer from the
current `main` commit. `activate-release` rejects unexpected callers, paths,
symlinks, owners, and commit formats before invoking the reviewed installer.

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

## File ownership on the host

Root owns `/opt/festival-radar`, the release directories and `shared` itself. Host
workers run as `www-data`. They can read the release and write only below these
subdirectories of `shared`:

- `analytics`: result of the last analytics retention run;
- `collection-jobs`: job output and provider locks;
- `ingestion`: source-fetch lock and temporary worker output;
- `public-health`: scheduler state, mounted read-only into the web container.

The provider credential directory also belongs to `www-data`, because the playlist worker
renews its token there. The installer neither creates nor changes it.

`shared/production.env` is readable only by root; systemd loads it before it starts
a worker as `www-data`. A worker that needs another directory gets it in
`install-release.sh`, never by writing into `shared` directly. The installer stops if
one of these entries is a symbolic link, and it does its own work below the
subdirectories as `www-data`. It does not repair ownership there, so do not run host
jobs as root.

The next deployment converts a server from before this layout. If that rollout fails,
the installer returns `shared` to its former owner, because the previous release still
writes into it. Before a later manual return to such a release, run
`chown www-data:www-data /opt/festival-radar/shared`.

## Administrator automation on the host

Background tasks can use the site's administrator routes through the existing
authorized operator SSH connection. The production deployment account retains
its release-only grant. Each command runs as `www-data`, uses the current
release's environment and contacts the same app on loopback.

Run this in the authorized root shell. The port is the web service's configured
loopback port (3100 for a standard installation).

```bash
operator() {
  local app=/opt/festival-radar release
  release=$(readlink -e -- "$app/current") || return
  systemd-run --quiet --pipe --wait --collect \
    --property=User=www-data --property=Group=www-data --property=NoNewPrivileges=yes \
    --property=EnvironmentFile="$app/shared/production.env" --property=WorkingDirectory="$release" \
    --setenv=NODE_ENV=production --setenv=PORT=3100 \
    "$release/.runtime/node" scripts/admin-operator.mjs "$@"
}

operator enable
operator GET /api/admin/
```

`enable` provisions or re-enables the reserved `loud-weekend-automation` actor
with site `ADMIN` privileges. Use `GET` on administrative pages and APIs, or pass
JSON over stdin to the existing admin API for writes. For example, an exact
source selection read uses the existing importer route with
`operator POST /api/admin/importer-recipes/` and a JSON object containing
`operation: "selection"` and the authorized `sourceId`. Commands return the
route body and exit with code 3 for a rejected HTTP request. Keep responses
inside the authorized workflow because administrative reads can include
private data. Reconcile a timed-out write using the route's receipt.

The credential is generated on the host for each command. It authorizes
only administrative routes, expires within one minute and is removed when
the command finishes. The host checks the live release first. Existing route
authorization, origin checks, publication safeguards and audit receipts apply.
The operator additionally records dispatch and HTTP status under its own actor
ID. Query strings, request bodies and credentials are excluded from that audit.
The audit tab of the admin console shows these entries.

For private parity checks of a registered executable recipe, use the same
operator with the fixed `shadow-program` command. Its single JSON input on
stdin contains the current `release` SHA, `sourceId`, `editionId`, draft
`revision`, `registrationAuditId`, `sourceSha256`, `pairSha256`, `programSha256`
and current `selection` object (nullable `revision`, integer `generation`).
Use the source authority key for the registered pair and the selection read
above. For a reviewed multi-document, alternate-entry or registered
immediate subdomain candidate include
`scope` with the exact `profile`, `allowedFields`, `evidenceAuthority` and
`authorityAuditId` intended for selection. The audit must match the current
source, immutable pair, verifier, transport and effects before and after the
request. The operator cannot override a request URL, code, actor or headers.

Connect stdout directly to the private comparison process. The result contains
the captured UTF-8 pages, observation times, acquisition receipts, entry
hash and stored preview, including its verifier when present. Never print the
pages, log the result or forward it to an HTTP endpoint. Terminal or regular
file output is refused. Exit 3 with `unavailable` means transport failure or
an occupied or paused origin. Respect the shared retry window. Other errors
return exit 1. A captured preview is diagnostic only and never authorizes a
selection or publication. See [recipe diagnostics](ingestion-persistence.md).

Run `operator disable` to revoke outstanding sessions and stop issuing new ones
while retaining the actor in history. Finish or reconcile in-flight operations
before interpreting their outcome. Releases predating this feature cannot read
operator credentials.

## Notification scheduler

Deployments install `festival-radar-notifications.timer` on the production host.
It calls the authenticated dispatch route on the application's loopback port
every ten minutes, so a problem with the public domain, its certificate or the
web server does not stop it. It uses `flock` to prevent overlap, and records only
timestamps and aggregate statuses in the shared scheduler-state file.

Verify ownership and cadence with `systemctl status
festival-radar-notifications.timer`, `systemctl list-timers
festival-radar-notifications.timer`, and
`journalctl -u festival-radar-notifications.service`. The public
`/api/health/notification-scheduler/` endpoint returns 503 when the last
successful completion is missing, failed, or older than twenty minutes, or when
[no delivery succeeds](notifications.md#claiming-retries-and-observability). A failed
unit is retried on the next timer interval; after correcting the underlying
secret, provider, or application failure, run `systemctl start
festival-radar-notifications.service` and verify the health endpoint returns 200.

## Daily database backup

The job backs up the database and the application files: everything in `/opt/festival-radar/shared`, including
`production.env` and the provider credentials. Both belong to one run.

Deployments install `festival-radar-database-backup.timer`. Its job is due every day at 02:47 UTC, with up to five
minutes of random delay. It does nothing until the operator has configured the storage and the key on the host.

### Switch it on

The host needs `curl`, `gnupg`, a PostgreSQL client that is not older than the server, and free space in `/var/tmp`
for about twice the size of a dump, or of the application files if they are larger. The storage must offer FTP with
TLS and a login for one directory.

1. The backups contain accounts, private documents and the secrets of the application. State the storage provider and
   the retention in the [privacy notice](privacy-data-inventory.md). A deleted account stays in older backups until
   they expire.
2. Create the key pair on your own computer. The server gets only the public key and cannot read its own backups.
   Keep the private key in the password manager. The backups would stop with an expired key, so this one has no end.

   ```bash
   gpg --quick-generate-key "Loud Weekend backup" default default never
   gpg --armor --export "Loud Weekend backup" > public-key.asc
   gpg --armor --export-secret-keys "Loud Weekend backup"
   ```

3. Create `/etc/festival-radar/database-backup/` (owner root, mode 0700) with three files of mode 0600. Write
   `settings.env` last, because this file switches the job on.

   | File | Content |
   | --- | --- |
   | `public-key.asc` | The public key from step 2 |
   | `storage.curl` | The storage login as a curl option: `user = "name:password"` |
   | `settings.env` | `DATABASE_BACKUP_STORAGE_URL=ftp://host/directory/`; optional `DATABASE_BACKUP_RETENTION_DAYS` |

   `ftp://` changes to TLS before the login, `ftps://` starts with TLS. The job never logs in without TLS. For a
   private or self-signed certificate add the lines `pinnedpubkey = "sha256//…"` and `insecure` to `storage.curl`:
   curl then checks only this key.
4. Run `systemctl start festival-radar-database-backup.service`, read
   `journalctl -u festival-radar-database-backup.service` and [restore this first backup](#restore-a-backup).

### What a run does

The job writes the dump and its [restore manifest](disposable-restore-verification.md) from one database snapshot,
encrypts both and stores them as `loud-weekend-pg-20270131T024812Z.tar.gpg` with the UTC time of the run. Then it
downloads the stored file and compares every byte. If they differ, it deletes this file and fails. The journal names
the size and SHA-256 of a verified file.

The application files follow in the same way as `loud-weekend-files-20270131T024812Z.tar.gpg`. They are a second
file, so a problem with them never costs the database backup, and a restore rehearsal of the database does not unpack
secrets. Other jobs keep running, so a file can change or disappear while the job reads it. That does not stop the
backup. A file that the service account cannot read does: the journal names it, and the run fails. Only the
short-lived work directories of the ingestion are left out.

A run that is killed during the upload can leave an incomplete file with a normal name. The journal does not list it,
and decrypting it fails.

If a deployment changes a table during a dump, the migration and later queries on this table wait until the dump
has finished.

After both verified uploads the job deletes its own files that are older than 30 days, or than
`DATABASE_BACKUP_RETENTION_DAYS`. A failed run deletes no older backup, and files with other names always stay. The
storage login can delete backups, so also use snapshots or a second copy if the storage offers them.

### Notice a missing backup

`/api/health/database-backup/` returns 200 while the last complete run is at most 26 hours old. Otherwise it returns
503: `stale` with the time of the last backup, or `missing` when there was none. A failed or skipped run therefore
shows about two hours after it was due. Add the address to the monitoring; nothing in this repository reads it.
`systemctl --failed` lists a failed run too. After you have corrected the cause, start the service again.

### Restore a backup

Use a trusted computer with Docker, the private key and a checkout of the deployed release, not the production host.
If this computer did not create the key, load it first with `gpg --import`. Repeat this check at least every quarter.

```bash
umask 077
cd "$(mktemp -d)"
name=loud-weekend-pg-20270131T024812Z.tar.gpg
curl --config /path/to/storage.curl --ssl-reqd --remote-name "ftp://host/directory/$name"
sha256sum "$name"
gpg --decrypt "$name" | tar --extract
bash /path/to/checkout/scripts/backup/verify-disposable-restore.sh "$PWD/database.dump" "$PWD/expected-counts.json"
```

Compare the SHA-256 with the journal. The last command restores into a disposable database and compares all tables.

For a real recovery of the database, pass this check first. Then restore into a new, empty database and point
`DATABASE_URL` to it:

```bash
pg_restore --no-owner --no-acl --file=restore.sql database.dump
sed --in-place '/^SET transaction_timeout = 0;$/d' restore.sql
psql -X -v ON_ERROR_STOP=1 --single-transaction --file=restore.sql --dbname=…
```

`pg_restore` 17 and newer always writes the setting that `sed` removes. A server before version 17 does not know it
and would refuse the restore. Delete the directory when you have finished.

The application files are only needed if the host has lost them. Download and decrypt the `loud-weekend-files-…` file
of the same run in the same way. It contains the directory `shared` and next to it `production.env`. Before the first
deployment on a new host, copy them as root from the directory with the decrypted files:

```bash
install -d -o root -g root -m 0755 /opt/festival-radar/shared
cp -a shared/. /opt/festival-radar/shared/
chown -R www-data:www-data /opt/festival-radar/shared
chown root:root /opt/festival-radar/shared
install -o root -g root -m 0600 production.env /opt/festival-radar/shared/production.env
```

The next deployment writes `production.env` again from the GitHub environment. The copy in the backup helps if these
settings are lost too.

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

## Browser security headers

`next.config.ts` sends the same security headers with every page, API response and static file:
HTTPS-only access (`Strict-Transport-Security`), no content-type guessing, no display inside
another site's frame, no foreign `<base>` and no plugin content. The content policy does not
restrict scripts, styles, images or connections.

A browser remembers HTTPS-only access for one day after its last visit. During that day visitors
cannot click past a certificate error. After a release has run without HTTPS problems, the
operator can raise `max-age` in steps: one week, one month, then one year. Add `includeSubDomains`
or `preload` only after every subdomain serves HTTPS; a preload entry takes months to remove.

A header in `next.config.ts` replaces the same header from a route handler. Do not add a site-wide
`Referrer-Policy` there: the sign-in callback, calendar feed and analytics routes send `no-referrer`.
Do not use `no-referrer` for a page. The browser then sends its forms with `Origin: null`, and the server refuses
them. Shared plans send `same-origin`, so other sites still do not receive the address of the plan.

## Automatic container release and migrations

Every push to `main`, including a merged PR, starts **Deploy production**.
`workflow_dispatch` is only a [recovery entry point](#manual-recovery-deployment). The GitHub
`production` environment accepts only `main`. Production deployments remain
serialized; GitHub can supersede an older _pending_ release with a newer push.
The workflow builds the app, packages the original host worker files and builds
a commit-labelled runtime image. The existing restricted SSH activation
checks the image archive checksum before loading it, then verifies its commit
label and pins the destination Docker daemon’s image ID before changing the schema.
It does not grant the SSH account direct Docker access or require a registry credential.

After the build, the workflow waits until the complete **Quality** run of the same commit
on `main` has succeeded. If that run failed, was cancelled or does not exist, the deployment
fails and uploads nothing. The newest run of the commit decides, also after a repeat of its
failed jobs. A run that stays queued or cannot be read is awaited until GitHub ends the
deployment job after six hours.

The wait ends early when `main` has moved past the commit of the run. The workflow checks
this again if the server refuses the commit because it is not the head of `main`. If `main`
has moved past it, the run uploads nothing and ends without a failure; its **Not deployed**
notice names both commits, and the run of the newest commit follows. Any other refusal fails
the run. A green run, or its entry in the GitHub environment history, therefore does not
prove that its commit went live.

The host can run two PostgreSQL versions on different ports. The variable `DATABASE_PORT` of the `production`
environment replaces the port in the secret `DATABASE_URL`. Without it, the port of the secret applies.

Use the existing migration records of Prisma in the schema `prisma`. A short-lived container from the same
image as the web service runs `scripts/migrate-database.ts` before activation; it
receives only the database URL. A statement that waits longer than ten seconds
for a lock stops it. Failure prevents the new web release from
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

A failed deployment that returns to the previous release also puts back the web
service unit, its launcher `run-web-release` and the three web server files. If a
web server file had changed, the web server reads the earlier one again.

Quality runs the actual image with a disposable PostgreSQL database and checks a
repeat migration, the Prisma adapter, Python dependencies and exact-commit
HTTP health. For rollout, check the exact main-push run and public
`/api/health/deployment/`; on the host inspect `loudweekend-web` and compare
its image revision to the deployed commit. Do not use manual workflow dispatch
to compensate for a queued automatic run.

## Manual recovery deployment

To repeat a failed deployment, or to deploy changed secrets, start **Deploy production** for
`main`. It waits for Quality like an automatic run. If Quality failed or was cancelled for a
reason outside the code, re-run its failed jobs first.

Set `skip_quality` only if production is broken and the head of `main` repairs it, or if GitHub
cannot finish a Quality run. First cancel a deployment that still waits for Quality, because only
one deployment runs at a time. The option skips nothing but this wait: the audit, type check,
data tests and build of the deployment, the server's check of `main` and the health checks remain.
Write the reason into the issue or pull request of the repair. Then complete Quality for the same
commit, and repair or revert the commit if it fails.

## Page check after a release

After each deployment, the job `public-pages` requests a few pages of each type in every language and all links of
the navigation and footer. Start the workflow **Public pages** by hand for the complete check. It requests every
sitemap address in English and up to ten pages of each type in the other languages. With 1,400 addresses it
takes about ten minutes. `node scripts/check-public-pages.mjs` does the same from a checkout and only prints the
result; `--short` selects the short check.

The check is read-only and sends at most two requests at a time. It reports a page that twice in a row answers with a
status other than 200, in the wrong language, without a title or canonical link, or in more than five seconds. It
stops after 100 failures, or when five answers in a row are missing or refused. Each entry names the cause:

- `application fault`: the application answered, but the page is wrong or slow. Look at the release and the web
  service log.
- `unavailable server`: no connection, no complete answer within 20 seconds, or HTTP 502, 503 or 504. Check the
  host, the web server and the certificate. A firewall that drops the packets of this client looks the same, so also
  open the site from another network.
- `blocked client`: HTTP 401, 403 or 429. The site refuses this client, so the entry says nothing about the page.

A failure makes the job fail, but it does not roll back the release. The workflow keeps one GitHub issue, "Public
pages fail the page check". Its body lists the failing pages; a comment names new and repaired pages. Later checks
request the listed pages again, also the short one. When no page is left, the workflow closes the issue, and it opens
the same issue again for the next failure. A page that a run did not request stays listed.

There is no scheduled run. The [indexing check](indexing.md) covers robots rules, redirects and canonical links.

## Failed and repeated deployments

A deployment that meets a running ingestion tick or manual operation waits up to
1,400 seconds, slightly longer than a tick may run, and reports this every 100
seconds. After that it stops with exit code 5 before it changes the release; start
it again. The activation wrapper never waits for its two health operations or if an
uploaded file is missing.

Both uploaded files of the commit are deleted whenever the activation ends. The
wrapper also deletes files that older commits left in the incoming directory.

If a deployment fails and the previous release is active, the installer puts back
the changed files of the web and ingestion services, `shared/production.env`, the
[former owner of `shared`](#file-ownership-on-the-host) and the playlist and artist enrichment
timers that it switched off. The ingestion timer
[waits for the next successful deployment](db-due-manual-operation.md). The line
`deployment failed; active release: …` names the restored parts and the parts that
could not be restored. The installer restarts the web service of the previous release,
but does not check its health. If the active release is uncertain, the installer leaves
these files as they are and prints where it kept the earlier service files. The earlier
environment file is then `deploy-env/<commit>.previous`.

A repeat of the active commit is built in `releases/.repeat` and replaces the active
copy after the migration. If the new copy does not become healthy, the earlier copy
returns with its container image and environment file.
