import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { beginGoogleAttempt, consumeGoogleAttempt } from "../lib/google-attempt";
import { databaseOf } from "../lib/database";
import { requireLocalDisposableDatabase } from "./support/disposable-db";

test("Google callback attempts are single-use, browser-bound, and tied to the original live link session", async () => {
  requireLocalDisposableDatabase(process.env.DATABASE_URL);
  const db = createPrismaClient();
  const email = `google-attempt-${randomUUID()}@example.test`;
  try {
    const user = await db.user.create({ data: { email }, select: { id: true } });
    const session = await db.session.create({
      data: {
        userId: user.id,
        tokenHash: randomUUID(),
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });
    const link = await beginGoogleAttempt(databaseOf(db), session.id);
    const login = await beginGoogleAttempt(databaseOf(db), null);
    const stored = await db.googleOAuthAttempt.findFirstOrThrow({
      where: { sessionId: session.id },
    });
    assert.notEqual(stored.stateHash, link.challenge.state);
    assert.notEqual(stored.browserHash, link.browserToken);
    assert.notEqual(stored.encryptedVerifier, link.challenge.verifier);

    assert.equal(
      await consumeGoogleAttempt(
        databaseOf(db),
        link.challenge.state,
        login.browserToken,
        session.id,
      ),
      null,
    );
    assert.equal(
      await consumeGoogleAttempt(databaseOf(db), link.challenge.state, link.browserToken, null),
      null,
    );
    assert.equal(
      await consumeGoogleAttempt(
        databaseOf(db),
        login.challenge.state,
        login.browserToken,
        session.id,
      ),
      null,
    );
    const matched = () =>
      consumeGoogleAttempt(databaseOf(db), link.challenge.state, link.browserToken, session.id);
    const claims = (await Promise.all([matched(), matched()])).filter((value) => value !== null);
    assert.deepEqual(claims, [{ nonce: link.challenge.nonce, verifier: link.challenge.verifier }]);

    const expired = await beginGoogleAttempt(databaseOf(db), session.id);
    await db.googleOAuthAttempt.updateMany({
      where: { sessionId: session.id },
      data: { expiresAt: new Date(0) },
    });
    assert.equal(
      await consumeGoogleAttempt(
        databaseOf(db),
        expired.challenge.state,
        expired.browserToken,
        session.id,
      ),
      null,
    );

    assert.equal(await db.googleOAuthAttempt.count({ where: { sessionId: session.id } }), 1);
    const signedOut = await beginGoogleAttempt(databaseOf(db), session.id);
    assert.equal(await db.googleOAuthAttempt.count({ where: { sessionId: session.id } }), 1);
    await db.session.update({ where: { id: session.id }, data: { expiresAt: new Date(0) } });
    assert.equal(
      await consumeGoogleAttempt(
        databaseOf(db),
        signedOut.challenge.state,
        signedOut.browserToken,
        session.id,
      ),
      null,
    );
    await db.session.delete({ where: { id: session.id } });
    assert.equal(
      await consumeGoogleAttempt(
        databaseOf(db),
        signedOut.challenge.state,
        signedOut.browserToken,
        session.id,
      ),
      null,
    );
    assert.equal(
      await consumeGoogleAttempt(
        databaseOf(db),
        signedOut.challenge.state,
        signedOut.browserToken,
        null,
      ),
      null,
    );
    assert.deepEqual(
      await consumeGoogleAttempt(databaseOf(db), login.challenge.state, login.browserToken, null),
      {
        nonce: login.challenge.nonce,
        verifier: login.challenge.verifier,
      },
    );
  } finally {
    await db.user.deleteMany({ where: { email } });
    await db.$disconnect();
  }
});

test("one sign-in removes at most 100 expired attempts, also when PostgreSQL expects a single row", async () => {
  requireLocalDisposableDatabase(process.env.DATABASE_URL);
  const db = createPrismaClient();
  try {
    // After ANALYZE with one row, PostgreSQL plans for one row as long as the table does not grow beyond one page.
    await db.googleOAuthAttempt.deleteMany();
    await db.$executeRaw`VACUUM "GoogleOAuthAttempt"`;
    await beginGoogleAttempt(databaseOf(db), null);
    await db.$executeRaw`ANALYZE "GoogleOAuthAttempt"`;
    const expiresAt = new Date(Date.now() - 60_000);
    await db.googleOAuthAttempt.createMany({
      data: Array.from({ length: 101 }, (_, index) => ({
        stateHash: `expired-${index}`,
        browserHash: "",
        nonce: "",
        encryptedVerifier: "",
        expiresAt,
      })),
    });
    await beginGoogleAttempt(databaseOf(db), null);
    assert.equal(await db.googleOAuthAttempt.count({ where: { expiresAt } }), 1);
  } finally {
    await db.googleOAuthAttempt.deleteMany();
    await db.$disconnect();
  }
});
