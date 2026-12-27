// test-suite: persistence-db
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { startFtpsServer } from "./support/ftps-server.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const run = promisify(execFile);
const objectNames = (time) =>
  ["pg", "files"].map(
    (part) =>
      `loud-weekend-${part}-${new Date(time).toISOString().replace(/[-:]|\.\d+/g, "")}.tar.gpg`,
  );
const daysAgo = (days) => objectNames(Date.now() - days * 24 * 60 * 60 * 1000);

/** An empty storage, the files that the operator provides, and a function that runs the daily job. */
async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "backup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const [credentials, keyring, stored, files] = [
    "credentials",
    "keyring",
    "storage/daily",
    "app/shared",
  ].map((name) => path.join(directory, name));
  for (const folder of [credentials, keyring, stored, `${files}/ingestion/.db-due.1`])
    await mkdir(folder, { recursive: true, mode: 0o700 });
  const certificate = path.join(directory, "cert.pem");
  const privateKey = path.join(directory, "key.pem");
  const request =
    "req -x509 -nodes -days 2 -newkey rsa:2048 -subj /CN=storage -addext subjectAltName=IP:127.0.0.1";
  await run("openssl", [...request.split(" "), "-keyout", privateKey, "-out", certificate]);
  const gpg = ["--homedir", keyring, "--batch", "--passphrase", ""];
  await run("gpg", [...gpg, "--quick-generate-key", "backup-test", "default", "default", "1d"]);
  t.after(() => run("gpgconf", ["--homedir", keyring, "--kill", "all"]));
  await run("gpg", [...gpg, "--armor", "--output", `${credentials}/public-key.asc`, "--export"]);
  await writeFile(
    `${credentials}/storage.curl`,
    `user = "backup:storage-password"\ncacert = "${certificate}"\n`,
  );
  // The host file differs from the credential here to show which one the backup contains.
  for (const [file, content] of [
    [`${credentials}/production.env`, "AUTH_SECRET=from-credential\n"],
    [`${files}/production.env`, "AUTH_SECRET=from-directory\n"],
    [`${files}/ingestion/audit.json`, "{}\n"],
    [`${files}/ingestion/.db-due.1/worker.stderr`, ""],
  ])
    await writeFile(file, content);
  const storage = await startFtpsServer(t, {
    root: path.join(directory, "storage"),
    key: await readFile(privateKey),
    cert: await readFile(certificate),
    login: "backup:storage-password",
  });
  const stateFile = path.join(directory, "state.json");
  const backup = (commands = "") =>
    run("bash", ["scripts/backup/store-daily-backup.sh"], {
      env: {
        PATH: `${commands}${process.env.PATH}`,
        TMPDIR: directory,
        NODE_BINARY: process.execPath,
        // Prisma accepts these parameters, libpq does not.
        DATABASE_URL: `${process.env.DATABASE_URL}?schema=public&connection_limit=5`,
        CREDENTIALS_DIRECTORY: credentials,
        DATABASE_BACKUP_STORAGE_URL: `${storage.url}daily/`,
        DATABASE_BACKUP_STATE_FILE: stateFile,
        DATABASE_BACKUP_FILES_DIRECTORY: files,
      },
    });
  return { directory, stored, storage, stateFile, files, gpg, backup };
}

test("the daily job stores encrypted backups that restore the database and the files", async (t) => {
  const { directory, stored, stateFile, gpg, backup } = await fixture(t);
  const kept = [...daysAgo(29), `rehearsal-${daysAgo(90)[0]}`, "notes.txt"];
  for (const name of [...kept, ...daysAgo(31), ...daysAgo(90)])
    await writeFile(path.join(stored, name), "");
  const started = Math.floor(Date.now() / 1000) * 1000;

  const { stdout } = await backup();

  const { takenAt } = JSON.parse(await readFile(stateFile, "utf8"));
  assert.ok(Date.parse(takenAt) >= started && Date.parse(takenAt) <= Date.now());
  const names = objectNames(takenAt);
  assert.deepEqual((await readdir(stored)).sort(), [...kept, ...names].sort());
  for (const name of names)
    assert.match(
      stdout,
      new RegExp(`stored and verified ${name}: \\d+ bytes, SHA-256 [0-9a-f]{64}`),
    );
  assert.ok(!(await readdir(directory)).some((entry) => entry.startsWith("tmp.")));

  const target = path.join(directory, "restored");
  await mkdir(target);
  for (const name of names) {
    const archive = path.join(directory, name.replace(".gpg", ""));
    await run("gpg", [...gpg, "--output", archive, "--decrypt", path.join(stored, name)]);
    await run("tar", ["--extract", "--file", archive, "--directory", target]);
  }
  const found = await readdir(target, { recursive: true });
  assert.deepEqual(found.sort(), [
    "database.dump",
    "expected-counts.json",
    "production.env",
    "shared",
    "shared/ingestion",
    "shared/ingestion/audit.json",
  ]);
  const settings = await readFile(path.join(target, "production.env"), "utf8");
  assert.equal(settings, "AUTH_SECRET=from-credential\n");
  const [dump, manifest] = ["database.dump", "expected-counts.json"].map((file) =>
    path.join(target, file),
  );
  assert.ok(JSON.parse(await readFile(manifest, "utf8")).counts.SyncDocument >= 0);
  const restored = await run("scripts/backup/verify-disposable-restore.sh", [dump, manifest]);
  assert.match(restored.stdout, /disposable restore succeeded/);
  assert.match(restored.stdout, /recipe recovery fingerprints matched, version 7/);
});

test("a backup that is not stored correctly removes no older one and is not reported as done", async (t) => {
  const { directory, stored, storage, stateFile, backup } = await fixture(t);
  const [old] = daysAgo(31);
  await writeFile(path.join(stored, old), "");
  const assertRefused = async (message) => {
    await assert.rejects(backup(), ({ code, stderr }) => code === 1 && message.test(stderr));
    assert.deepEqual(await readdir(stored), [old]);
    await assert.rejects(readFile(stateFile), { code: "ENOENT" });
    assert.ok(!(await readdir(directory)).some((entry) => entry.startsWith("tmp.")));
  };

  storage.afterUpload = async (file) => {
    const bytes = await readFile(file);
    bytes[bytes.length - 1] ^= 1;
    await writeFile(file, bytes);
  };
  await assertRefused(/was not stored correctly/);

  storage.offersTls = false;
  storage.commands.length = 0;
  await assertRefused(/SSL/);
  assert.ok(!storage.commands.includes("USER"), "the login is not sent without TLS");
});

test("an unreadable file fails the run after the database backup, a changing file does not", async (t) => {
  const { directory, stored, stateFile, files, backup } = await fixture(t);
  const old = daysAgo(31);
  for (const name of old) await writeFile(path.join(stored, name), "");
  // tar reports status 2 for a file that it cannot read and 1 for a file that changed or disappeared.
  // A wrapper sets the status, because these tests can run as root, and root can read every file.
  const commands = path.join(directory, "bin");
  await mkdir(commands);
  const { stdout } = await run("bash", ["-c", "command -v tar"]);
  const tarStatus = async (status) => {
    await writeFile(
      `${commands}/tar`,
      `#!/bin/sh\n${stdout.trim()} "$@" || exit\ncase "$*" in *production.env*) exit ${status};; esac\n`,
    );
    await chmod(`${commands}/tar`, 0o755);
  };

  await tarStatus(2);
  await assert.rejects(backup(`${commands}:`));
  const afterFailure = await readdir(stored);
  assert.equal(afterFailure.length, 3);
  assert.ok(old.every((name) => afterFailure.includes(name)));
  assert.equal(afterFailure.filter((name) => name.startsWith("loud-weekend-pg-")).length, 2);
  await assert.rejects(readFile(stateFile), { code: "ENOENT" });

  if (process.getuid() !== 0) {
    const secret = `${files}/ingestion/secret.json`;
    await writeFile(secret, "{}", { mode: 0o000 });
    await assert.rejects(backup(), ({ stderr }) => /secret\.json: Cannot open/.test(stderr));
    await rm(secret);
  }

  await tarStatus(1);
  await backup(`${commands}:`);
  const { takenAt } = JSON.parse(await readFile(stateFile, "utf8"));
  const names = await readdir(stored);
  assert.ok(objectNames(takenAt).every((name) => names.includes(name)));
  assert.ok(!old.some((name) => names.includes(name)));
});
