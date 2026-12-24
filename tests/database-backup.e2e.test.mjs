// test-suite: persistence-db
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { startFtpsServer } from "./support/ftps-server.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const run = promisify(execFile);
const objectName = (time) =>
  `loud-weekend-pg-${new Date(time).toISOString().replace(/[-:]|\.\d+/g, "")}.tar.gpg`;
const daysAgo = (days) => objectName(Date.now() - days * 24 * 60 * 60 * 1000);

/** An empty storage, the files that the operator provides, and a function that runs the daily job. */
async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "backup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const [credentials, keyring, stored] = ["credentials", "keyring", "storage/daily"].map((name) =>
    path.join(directory, name),
  );
  for (const folder of [credentials, keyring, stored])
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
  const storage = await startFtpsServer(t, {
    root: path.join(directory, "storage"),
    key: await readFile(privateKey),
    cert: await readFile(certificate),
    login: "backup:storage-password",
  });
  const stateFile = path.join(directory, "state.json");
  const backup = () =>
    run("bash", ["scripts/backup/store-daily-backup.sh"], {
      env: {
        PATH: process.env.PATH,
        TMPDIR: directory,
        NODE_BINARY: process.execPath,
        // Prisma accepts these parameters, libpq does not.
        DATABASE_URL: `${process.env.DATABASE_URL}?schema=public&connection_limit=5`,
        CREDENTIALS_DIRECTORY: credentials,
        DATABASE_BACKUP_STORAGE_URL: `${storage.url}daily/`,
        DATABASE_BACKUP_STATE_FILE: stateFile,
      },
    });
  return { directory, stored, storage, stateFile, gpg, backup };
}

test("the daily job stores an encrypted backup that passes the disposable restore", async (t) => {
  const { directory, stored, stateFile, gpg, backup } = await fixture(t);
  const kept = [daysAgo(29), `rehearsal-${daysAgo(90)}`, "notes.txt"];
  for (const name of [...kept, daysAgo(31), daysAgo(90)])
    await writeFile(path.join(stored, name), "");
  const started = Math.floor(Date.now() / 1000) * 1000;

  const { stdout } = await backup();

  const { takenAt } = JSON.parse(await readFile(stateFile, "utf8"));
  assert.ok(Date.parse(takenAt) >= started && Date.parse(takenAt) <= Date.now());
  const name = objectName(takenAt);
  assert.deepEqual((await readdir(stored)).sort(), [...kept, name].sort());
  assert.match(stdout, new RegExp(`stored and verified ${name}: \\d+ bytes, SHA-256 [0-9a-f]{64}`));
  assert.ok(!(await readdir(directory)).some((entry) => entry.startsWith("tmp.")));

  const archive = path.join(directory, "backup.tar");
  await run("gpg", [...gpg, "--output", archive, "--decrypt", path.join(stored, name)]);
  await run("tar", ["--extract", "--file", archive, "--directory", directory]);
  const [dump, manifest] = ["database.dump", "expected-counts.json"].map((file) =>
    path.join(directory, file),
  );
  assert.ok(JSON.parse(await readFile(manifest, "utf8")).counts.SyncDocument >= 0);
  const restored = await run("scripts/backup/verify-disposable-restore.sh", [dump, manifest]);
  assert.match(restored.stdout, /disposable restore succeeded/);
  assert.match(restored.stdout, /recipe recovery fingerprints matched, version 7/);
});

test("a backup that is not stored correctly removes no older one and is not reported as done", async (t) => {
  const { directory, stored, storage, stateFile, backup } = await fixture(t);
  const old = daysAgo(31);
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
