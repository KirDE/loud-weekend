import type { Prisma, User } from "@prisma/client";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { POST as confirmEmail } from "../app/api/auth/email-verification/confirm/route.ts";
import { db } from "../lib/db.ts";
import { clientPools } from "../lib/prisma-client.mjs";
import { createEmailVerification } from "../lib/email-verification.ts";
import { dispatchDue } from "../lib/notifications.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const origin = "http://localhost:3000";
process.env.APP_URL = origin;
const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000);

async function inZone(zone: string, run: (user: User) => Promise<void>) {
  // PostgreSQL connections take PGOPTIONS when they open, so drop those of the previous zone.
  process.env.PGOPTIONS = `-c TimeZone=${zone}`;
  const { pool } = clientPools.get(db)!;
  const open = await Promise.all(Array.from({ length: pool.totalCount }, () => pool.connect()));
  for (const connection of open) connection.release(true);
  const [session] = await db.$queryRaw<[{ zone: string }]>`
    SELECT current_setting('TimeZone') AS zone`;
  assert.equal(session.zone, zone);
  const user = await db.user.create({ data: { email: `zone-${randomUUID()}@example.test` } });
  try {
    await run(user);
  } finally {
    await db.notificationEvent.deleteMany({ where: { festivalId: user.id } });
    await db.user.delete({ where: { id: user.id } });
  }
}

async function confirmLink(user: User, expiresAt?: Date) {
  const created = await createEmailVerification(user);
  assert(created.status === "created");
  if (expiresAt)
    await db.emailVerificationToken.update({
      where: { id: created.record.id },
      data: { expiresAt },
    });
  const body = JSON.stringify({ token: created.token });
  const request = new Request(origin, { method: "POST", headers: { origin }, body });
  return (await confirmEmail(request)).status;
}

test.after(() => db.$disconnect());
// One zone ahead of UTC and one behind: each hides the opposite mistake.
for (const zone of ["Europe/Berlin", "America/New_York"]) {
  test(`${zone} session: an email link works for its 30 minutes only`, () =>
    inZone(zone, async (user) => {
      assert.equal(await confirmLink(user), 200, "fresh link");
      assert.equal(await confirmLink(user, minutesFromNow(-1)), 410, "expired link");
    }));

  test(`${zone} session: deliveries are claimed when they are due`, () =>
    inZone(zone, async (user) => {
      const names = new Map<string, string>();
      const queue = async (name: string, data: Partial<Prisma.NotificationDeliveryCreateInput>) => {
        const { id } = await db.notificationDelivery.create({
          data: {
            ...data,
            channel: "EMAIL",
            frequency: "IMMEDIATE",
            user: { connect: { id: user.id } },
            event: {
              create: {
                dedupeKey: randomUUID(),
                festivalId: user.id,
                type: "ARTIST_ADDED",
                title: "Synthetic",
                message: "Synthetic",
                occurredAt: new Date(),
              },
            },
          },
        });
        names.set(id, name);
      };
      await queue("due", { nextAttemptAt: minutesFromNow(-1) });
      await queue("waiting for its retry", { nextAttemptAt: minutesFromNow(1) });
      await queue("abandoned claim", { status: "CLAIMED", claimedAt: minutesFromNow(-20) });
      await queue("claim in progress", { status: "CLAIMED", claimedAt: minutesFromNow(-5) });
      // The address is not verified, so claimed deliveries are skipped without a provider request.
      const claimed = (await dispatchDue()).flatMap(({ id }) => names.get(id) ?? []);
      assert.deepEqual(claimed.toSorted(), ["abandoned claim", "due"]);
    }));
}
