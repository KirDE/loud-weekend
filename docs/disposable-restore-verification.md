# Disposable PostgreSQL restore verification

This is a **non-production rehearsal**, not proof that a production backup was restored. Plesk nightly backups and existing timers remain unchanged. Do not remove the file fallback based on this script or a synthetic test.

Run: bash scripts/backup/verify-disposable-restore.sh /absolute/trusted.dump /absolute/expected-counts.json

The trusted PostgreSQL **custom-format** archive is restored in a newly created PostgreSQL 17 Docker container with no network, published ports, host mounts, supplied database target or production credential path. The script never reads DATABASE_URL; its private database is destroyed at exit. It reads archive format 1.16 and older. Do not pass an untrusted archive: a dump contains executable SQL. Run only on a trusted isolated host with free disk for a second archive copy and the restored database; do not run on a space-constrained production host.

The [daily database backup](production-deployment.md#daily-database-backup) already contains its manifest with
`recipeRecovery`. For a dump that you create by hand, capture the manifest **independently at backup time**. Run
[`table-counts.sql`](../scripts/backup/table-counts.sql) with a read-only session on the source, in the same snapshot
as the dump (see the snapshot steps below). It returns the row count of every table in the public schema, including
user documents and line-ups, and fails when the role may not read one of them. Save that object unchanged under
counts and the SHA-256 digest of the trusted archive after decryption under sha256. Shortened example (the real
object lists every table):

    {"sha256":"<64 lowercase hex digits>","counts":{"Artist":0,"Festival":0,"LineupEntry":0,"SyncDocument":0}}

The restored database must have exactly the listed tables with exactly these counts. The verifier names every table
that differs. Older manifests list only Festival, FestivalEdition, Artist, FestivalSource, FestivalPlaylist, AssetBlob
and FestivalLogo. They still work, but the verifier compares only these seven tables and warns about the others.
Do not accept a new backup with such a manifest.

Handle decrypted archives/manifest under existing backup access controls; do not commit either. The verifier rejects a mismatched checksum before starting a container. A matching digest, transactional restore and row-count comparisons prove only this archive's basic structural/count parity, not full content, point-in-time consistency, external services, asset bytes, encryption, nightly Plesk backup quality, production permissions or recovery time. Archive provenance and full restore/rollout acceptance still need operator review and a separately authorized production-backup rehearsal before #210's fallback-removal gate is considered passed.

## Recipe recovery coverage (#882)

For a rehearsal that includes recipe recovery, add the object returned by
[`recipe-recovery-fingerprints.sql`](../scripts/backup/recipe-recovery-fingerprints.sql)
as the top-level `recipeRecovery` field in the same manifest. Keep the existing
`sha256` and `counts`. All versions require every scope, including scopes with
zero rows. Each scope contains `rows` and a lowercase SHA-256 digest. Use the
default version 7 for new snapshots. The restore verifier selects the recorded
version for historical manifests.

Obtain the fingerprints independently, before the restore, using an already
authorized read-only PostgreSQL session against the **same snapshot** as the
custom dump. For concurrent activity, use the backup process's exported
snapshot and `pg_dump --snapshot`. Run the SQL from the same verifier revision
with `psql -X -qAt -v ON_ERROR_STOP=1` and `\i` inside the read-only snapshot
transaction. The SQL emits one JSON object. Preserve that object alongside the
original dump digest and independently measured counts. A fingerprint produced
only from the restored copy cannot establish parity with the source.

The fingerprints include the recipe-bound sources and leases, the shared origin
budget with its current owner, lease expiry and native retry time, immutable
binding and recipe revisions, active and deactivated generations, attempt pins,
capture manifests with expiry, the exact retained body bytes, linked ingestion
history, protected recipe audits, recipe catalogue publications, and their
playlist refresh and notification outbox records. Publication lineage includes
the standard review key, and the keys of the removed direct ticket-status and
headliner/combined-roster approvals, because older rows may exist.
Version 2 also follows automatic ingestion publications
through their candidate to the sealed recipe attempt. This connects their
playlist, notification and provider checkpoints while version 1 retains its
original publication scope. Version 3 includes queued native diagnostic holds,
version 4 adds versioned native admission-warning holds, and version 5 adds
reviewed roster-candidate state. Version 6 covers the second candidate queue
used by camping approvals and complete candidate holds. Version 7 adds the
page-sequence roster review queue. Historical manifests retain their original
queue scope. The playlist refresh rows retain plans and write intents.
The operational state scope includes each linked job's Spotify and YouTube
provider checkpoints, Spotify discovery progress, recipe-specific state and
the shared import dispatch acknowledgements. Dispatch
acknowledgements store the delivery ID in their key and have no source or
profile classifier, so the shared key space is compared as a whole.

The query hashes canonical row representations under explicit PostgreSQL
settings, hashes capture payloads directly as bytes and aggregates fixed-width
digests in prefix buckets before producing one digest per scope. The verifier
prints match status and the compared table counts. Keep fingerprints under
the backup manifest's access controls.

An expired capture stays expired after restoration. Fingerprint parity
preserves the recorded expiry and distinguishes a retained body from one
already purged at backup time. It does not extend retention, execute replay,
prove delivery to providers or replace authorization to use an actual backup.
A manifest without `recipeRecovery` remains supported for the basic rehearsal. Run
`bash tests/disposable-restore.sh` on an isolated Linux Docker host for the
synthetic custom-archive rehearsal. It detects a missing table, missing rows in
any table, and a changed capture payload, origin
pause, linked provider checkpoint, automatic publication, diagnostic hold,
admission-warning hold, roster review or camping review record with unchanged counts.
