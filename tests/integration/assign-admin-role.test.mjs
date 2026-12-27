// test-suite: integration
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);

const assignRole = (...args) =>
  spawnSync(process.execPath, ["scripts/assign-admin-role.mjs", ...args], { encoding: "utf8" });

test("the role script identifies the account before it changes the role", async () => {
  const db = createPrismaClient();
  const email = `role-${randomUUID()}@example.test`;
  try {
    const user = await db.user.create({
      data: {
        email,
        passwordHash: "synthetic-hash",
        passkeys: {
          create: {
            id: randomUUID(),
            userHandle: "synthetic",
            publicKey: Buffer.from("synthetic"),
            transports: [],
            deviceType: "singleDevice",
          },
        },
      },
    });
    const role = async () => (await db.user.findUniqueOrThrow({ where: { email } })).role;
    const details = [
      `Account ID: ${user.id}`,
      `Created: ${user.createdAt.toISOString()}`,
      "Email confirmed: no",
      "Sign-in methods: password, passkeys (1)",
      "Role: USER, requested: EDITOR",
    ].join("\n");

    const preview = assignRole(email, "EDITOR");
    assert.equal(preview.status, 2);
    assert.ok(preview.stdout.startsWith(details), preview.stdout + preview.stderr);
    assert.doesNotMatch(preview.stdout, /synthetic-hash/);
    assert.equal(await role(), "USER");

    const emailVerifiedAt = new Date();
    await db.user.update({
      where: { email },
      data: { emailVerifiedAt, passwordHash: null, googleIdentity: { create: { subject: email } } },
    });
    const confirmed = assignRole(email, "EDITOR", "--confirm");
    assert.equal(confirmed.status, 0, confirmed.stderr);
    assert.match(confirmed.stdout, new RegExp(`Email confirmed: ${emailVerifiedAt.toISOString()}`));
    assert.match(confirmed.stdout, /Sign-in methods: passkeys \(1\), Google/);
    assert.equal(await role(), "EDITOR");

    assert.equal(assignRole(`unknown-${email}`, "EDITOR", "--confirm").status, 1);
  } finally {
    await db.user.deleteMany({ where: { email } });
    await db.$disconnect();
  }
});
