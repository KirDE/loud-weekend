import type { Prisma } from "@prisma/client";
import { databaseOf } from "../lib/database.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { waitingLocks } from "./support/waiting-locks.ts";
import { runProviderWorker } from "../lib/catalog/playlist-provider-worker.ts";
import {
  assertPlaylistRefreshLease,
  PlaylistLeaseLostError,
  stagePlaylistPlan,
} from "../lib/catalog/playlist-queue.ts";
import { getPlaylistRefreshFailures } from "../lib/catalog/playlist-refresh-readback.ts";
requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
async function fixture(
  run: (value: { id: string; slug: string }) => Promise<void>,
  providers = ["spotify", "youtube_music"],
) {
  const slug = "provider-" + randomUUID();
  const f = await db.festival.create({
    data: {
      slug,
      name: "Synthetic",
      country: "Test",
      countryCode: "DE",
      genres: [],
      officialUrl: "https://example.test/",
      editions: {
        create: {
          year: 2027,
          status: "PARTIAL",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "PARTIAL",
          sourceUpdatedAt: new Date(),
        },
      },
    },
  });
  const p = await db.catalogPublication.create({
    data: {
      source: "ADMIN",
      sourceId: slug,
      festivalSlug: slug,
      editionYear: 2027,
      actorLabel: "test",
      fields: ["lineup"],
      lineupChanged: true,
      evidence: { providers },
    },
  });
  const j = await db.catalogPlaylistRefresh.create({
    data: { publicationId: p.id, festivalSlug: slug, requestedAt: new Date("1900-01-01") },
  });
  try {
    await run({ id: j.id, slug });
  } finally {
    await db.catalogPlaylistRefresh.updateMany({
      where: { festivalSlug: slug },
      data: { status: "SUCCEEDED", leaseOwner: null, leaseExpiresAt: null },
    });
    await db.festival.delete({ where: { id: f.id } });
  }
}
// A two-provider job whose Spotify song report exists, so that YouTube may start.
const stagedFixture = (run: Parameters<typeof fixture>[0]) =>
  fixture(async (value) => {
    await db.catalogPlaylistRefresh.update({
      where: { id: value.id },
      data: { desiredPlan: { edition_year: 2027 } },
    });
    await run(value);
  });
test.after(async () => db.$disconnect());
test("Spotify completes despite YouTube existing backoff, preserving its plan, intent and schedule", () =>
  fixture(async ({ id }) => {
    const retryAt = new Date(Date.now() + 86400000),
      youtubeState = {
        pendingInsert: {
          playlistId: "PLsynthetic001",
          expectedIds: ["00000000001"],
          beforeIds: ["00000000001"].slice(0, -1),
          position: ["00000000001"].length - 1,
        },
      };
    await db.catalogPlaylistRefresh.update({
      where: { id },
      data: { status: "FAILED", retryAt, youtubeState },
    });
    let spotify = 0,
      youtube = 0;
    const result = await runProviderWorker(databaseOf(db), "spotify", async (claim, guard) => {
      spotify++;
      assert.equal(claim.id, id);
      await guard();
    });
    assert.equal(result.status, "SUCCEEDED");
    assert.equal(spotify, 1);
    assert.equal(
      (
        await runProviderWorker(databaseOf(db), "youtube_music", async () => {
          youtube++;
        })
      ).status,
      "IDLE",
    );
    assert.equal(youtube, 0);
    const after = await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id } });
    assert.equal(after.status, "FAILED");
    assert.deepEqual(after.retryAt, retryAt);
    assert.deepEqual(after.youtubeState, youtubeState);
    assert.equal(
      (
        await runProviderWorker(databaseOf(db), "spotify", async () => {
          throw Error("already complete");
        })
      ).status,
      "IDLE",
    );
  }));
test("one provider failure neither marks other succeeded nor carries its backoff into the other provider", () =>
  stagedFixture(async ({ id }) => {
    assert.equal(
      (
        await runProviderWorker(databaseOf(db), "youtube_music", async () => {
          throw Error("synthetic refusal");
        })
      ).status,
      "FAILED",
    );
    let count = 0;
    assert.equal(
      (
        await runProviderWorker(databaseOf(db), "spotify", async () => {
          count++;
        })
      ).status,
      "SUCCEEDED",
    );
    assert.equal(count, 1);
    assert.notEqual(
      (await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id } })).status,
      "SUCCEEDED",
    );
    assert.equal(
      (
        await runProviderWorker(databaseOf(db), "youtube_music", async () => {
          throw Error("backoff ignored");
        })
      ).status,
      "IDLE",
    );
  }));
test("parent completes only after both requested providers; provider-only publications invoke only that provider", () =>
  stagedFixture(async ({ id }) => {
    assert.equal(
      (await runProviderWorker(databaseOf(db), "spotify", async () => {})).status,
      "SUCCEEDED",
    );
    assert.equal(
      (await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id } })).status,
      "PENDING",
    );
    assert.equal(
      (await runProviderWorker(databaseOf(db), "youtube_music", async () => {})).status,
      "SUCCEEDED",
    );
    const after = await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id } });
    assert.equal(after.status, "SUCCEEDED");
    assert.equal(after.leaseOwner, null);
  }));
test("YouTube-only publication never invokes Spotify executor", () =>
  fixture(async () => {
    assert.equal(
      (
        await runProviderWorker(databaseOf(db), "spotify", async () => {
          throw Error("wrong provider");
        })
      ).status,
      "IDLE",
    );
    assert.equal(
      (await runProviderWorker(databaseOf(db), "youtube_music", async () => {})).status,
      "SUCCEEDED",
    );
  }, ["youtube_music"]));
test("YouTube waits for the song report without an attempt, a retry delay or a public failure", () =>
  fixture(async ({ id, slug }) => {
    const key = (provider: string) => `playlist-provider:v1:${provider}:${id}`;
    const assertWaiting = async () => {
      const result = await runProviderWorker(databaseOf(db), "youtube_music", async () => {
        throw Error("started without a song report");
      });
      assert.equal(result.status, "IDLE");
      assert.equal(await db.operationalState.count({ where: { key: key("youtube_music") } }), 0);
      assert.deepEqual(await getPlaylistRefreshFailures(slug, 2027, databaseOf(db)), {});
    };
    await assertWaiting();
    await runProviderWorker(databaseOf(db), "spotify", async () => {
      throw Object.assign(Error("progress"), { code: "SPOTIFY_DISCOVERY_CHECKPOINT" });
    });
    await assertWaiting();
    await db.operationalState.delete({ where: { key: key("spotify") } });
    await runProviderWorker(databaseOf(db), "spotify", async (claim) => {
      await stagePlaylistPlan(databaseOf(db), claim, { edition_year: 2027 });
      throw Error("Spotify write failed after the report was staged");
    });
    const started = await runProviderWorker(databaseOf(db), "youtube_music", async (claim) =>
      assert.equal(claim.id, id),
    );
    assert.equal(started.status, "SUCCEEDED");
  }));
test("null-retry existing hold remains held for both providers", () =>
  fixture(async ({ id }) => {
    await db.catalogPlaylistRefresh.update({
      where: { id },
      data: { status: "FAILED", retryAt: null },
    });
    for (const provider of ["spotify", "youtube_music"] as const)
      assert.equal(
        (
          await runProviderWorker(databaseOf(db), provider, async () => {
            throw Error("held job resumed");
          })
        ).status,
        "IDLE",
      );
  }));
test("active same-festival lease blocks the other provider; different festivals proceed concurrently", () =>
  stagedFixture(async ({ id }) =>
    stagedFixture(async ({ id: other }) => {
      await db.catalogPlaylistRefresh.update({
        where: { id },
        data: { requestedAt: new Date("1800-01-01") },
      });
      let release!: () => void, ready!: () => void;
      const gate = new Promise<void>((r) => (release = r)),
        entered = new Promise<void>((r) => (ready = r));
      const one = runProviderWorker(databaseOf(db), "spotify", async (claim) => {
        assert.equal(claim.id, id);
        ready();
        await gate;
      });
      await entered;
      const two = await runProviderWorker(databaseOf(db), "youtube_music", async (claim) =>
        assert.equal(claim.id, other),
      );
      assert.equal(two.status, "SUCCEEDED");
      release();
      assert.equal((await one).status, "SUCCEEDED");
    }),
  ));
test("expired own bridge lease is recovered from durable before-image, with pending intent intact", () =>
  fixture(async ({ id, slug }) => {
    const owner = randomUUID(),
      originalRetry = new Date(Date.now() + 86400000),
      pending = {
        pendingInsert: {
          playlistId: "PLsynthetic001",
          expectedIds: ["00000000001"],
          beforeIds: ["00000000001"].slice(0, -1),
          position: ["00000000001"].length - 1,
        },
      };
    await db.catalogPlaylistRefresh.update({
      where: { id },
      data: {
        status: "RUNNING",
        attempts: 1,
        leaseOwner: owner,
        startedAt: new Date(),
        leaseExpiresAt: new Date(Date.now() - 1000),
        retryAt: originalRetry,
        youtubeState: pending,
      },
    });
    const key = `playlist-provider:v1:spotify:${id}`;
    await db.operationalState.create({
      data: {
        key,
        payload: {
          version: 1,
          provider: "spotify",
          jobId: id,
          status: "RUNNING",
          attempts: 1,
          retryAt: null,
          leaseOwner: owner,
          parent: {
            status: "FAILED",
            retryAt: originalRetry.toISOString(),
            startedAt: null,
            completedAt: null,
            lastError: null,
          },
        },
      },
    });
    assert.equal(
      (
        await runProviderWorker(databaseOf(db), "spotify", async (claim) => {
          await assertPlaylistRefreshLease(databaseOf(db), claim);
          assert.equal(claim.festivalSlug, slug);
        })
      ).status,
      "SUCCEEDED",
    );
    const after = await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id } });
    assert.deepEqual(after.youtubeState, pending);
    assert.equal(after.status, "FAILED");
    assert.deepEqual(after.retryAt, originalRetry);
    assert.equal(after.leaseOwner, null);
  }));
test("newest publication is selected even when old generations have eligible retries", () =>
  fixture(async ({ id, slug }) => {
    const publication = await db.catalogPublication.create({
      data: {
        source: "ADMIN",
        sourceId: slug + "-new",
        festivalSlug: slug,
        editionYear: 2027,
        actorLabel: "test",
        fields: ["lineup"],
        lineupChanged: true,
        evidence: { providers: ["spotify"] },
      },
    });
    const newest = await db.catalogPlaylistRefresh.create({
      data: { publicationId: publication.id, festivalSlug: slug },
    });
    assert.equal(
      (
        await runProviderWorker(databaseOf(db), "spotify", async (claim) =>
          assert.equal(claim.id, newest.id),
        )
      ).status,
      "SUCCEEDED",
    );
    assert.equal(
      (await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id } })).attempts,
      0,
    );
  }));
async function publishNewer(slug: string, providers?: string[]) {
  const publication = await db.catalogPublication.create({
    data: {
      source: "ADMIN",
      sourceId: slug + "-newer",
      festivalSlug: slug,
      editionYear: 2027,
      actorLabel: "test",
      fields: ["lineup"],
      lineupChanged: true,
      evidence: providers && { providers },
    },
  });
  return db.catalogPlaylistRefresh.create({
    data: {
      publicationId: publication.id,
      festivalSlug: slug,
      requestedAt: new Date("1900-01-02"),
      // The Spotify song report exists, so that either provider may start.
      desiredPlan: { edition_year: 2027 },
    },
  });
}
for (const [holder, other] of [
  ["spotify", "youtube_music"],
  ["youtube_music", "spotify"],
] as const)
  test(`crashed ${holder} job does not block a newer publication of the same festival`, () =>
    fixture(async ({ id, slug }) => {
      const youtubeState = { sent: true, playlistId: null, marker: "reserved-creation" };
      await db.catalogPlaylistRefresh.update({
        where: { id },
        data: { youtubeState, desiredPlan: { edition_year: 2027 } },
      });
      // An expired lease keeps the worker from finishing, so the job stays RUNNING as after a kill.
      await assert.rejects(
        runProviderWorker(databaseOf(db), holder, async (claim) => {
          assert.equal(claim.id, id);
          await db.catalogPlaylistRefresh.update({
            where: { id },
            data: { leaseExpiresAt: new Date(Date.now() - 1000) },
          });
        }),
        /Provider lease lost/,
      );
      assert.equal(
        (await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id } })).status,
        "RUNNING",
      );
      const newer = await publishNewer(slug);
      // The other provider goes first: recovery must not wait for the crashed one.
      for (const provider of [other, holder])
        assert.deepEqual(await runProviderWorker(databaseOf(db), provider, async () => {}), {
          status: "SUCCEEDED",
          provider,
          jobId: newer.id,
        });
      const after = await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id } });
      assert.equal(after.status, "PENDING");
      assert.equal(after.leaseOwner, null);
      assert.deepEqual(after.youtubeState, youtubeState);
      const state = await db.operationalState.findUniqueOrThrow({
        where: { key: `playlist-provider:v1:${holder}:${id}` },
      });
      assert.equal((state.payload as any).status, "FAILED");
      assert.equal((state.payload as any).diagnostic, "provider_lease_expired");
    }));
test("live lease of an older job still holds a newer publication back", () =>
  fixture(async ({ id, slug }) => {
    const older = await runProviderWorker(databaseOf(db), "spotify", async (claim, guard) => {
      assert.equal(claim.id, id);
      await publishNewer(slug);
      for (const provider of ["spotify", "youtube_music"] as const)
        assert.equal(
          (
            await runProviderWorker(databaseOf(db), provider, async () => {
              throw Error("live lease ignored");
            })
          ).status,
          "IDLE",
        );
      await guard();
    });
    assert.equal(older.status, "SUCCEEDED");
  }));
const mustNotRun = async () => {
  throw Error("a job that must wait was started");
};
async function databaseTime(client: Pick<typeof db, "$queryRaw"> = db) {
  const [{ now }] = await client.$queryRaw<{ now: Date }[]>`
    SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  return now;
}
/** Starts workers while the festival lock is held, and runs `change` once all of them wait for it. */
async function startWhileLocked<T extends Promise<unknown>[]>(
  slug: string,
  start: () => T,
  change: (tx: Prisma.TransactionClient) => Promise<unknown> = async () => {},
) {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(210, hashtext(${slug}))`;
    const workers = start();
    const waiting = async () =>
      (await waitingLocks(tx)).filter(({ locktype }) => locktype === "advisory").length;
    while ((await waiting()) < workers.length);
    await change(tx);
    return workers;
  });
}
for (const other of ["spotify", "youtube_music"] as const)
  test(`spotify and ${other} workers that start together never run one festival at the same time`, () =>
    stagedFixture(async ({ slug }) => {
      // Both Spotify workers want this newer job. YouTube still wants the older one.
      await publishNewer(slug, ["spotify"]);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let running = 0;
      const execute = async () => {
        if (++running > 1) release();
        await gate;
      };
      try {
        const workers = await startWhileLocked(slug, () =>
          (["spotify", other] as const).map((name) =>
            runProviderWorker(databaseOf(db), name, execute),
          ),
        );
        assert.equal((await Promise.race(workers)).status, "IDLE");
        release();
        const results = await Promise.all(workers);
        assert.deepEqual(results.map(({ status }) => status).sort(), ["IDLE", "SUCCEEDED"]);
        assert.equal(running, 1);
      } finally {
        release();
      }
    }));
test("a claim uses the job state and the database time from after the wait for the festival lock", () =>
  fixture(async ({ id, slug }) => {
    const [held] = await startWhileLocked(
      slug,
      () => [runProviderWorker(databaseOf(db), "spotify", mustNotRun)],
      (tx) =>
        tx.catalogPlaylistRefresh.update({
          where: { id },
          data: { status: "FAILED", retryAt: null },
        }),
    );
    assert.equal((await held).status, "IDLE");
    await db.catalogPlaylistRefresh.update({ where: { id }, data: { status: "PENDING" } });
    let unlocked!: Date;
    const [claimed] = await startWhileLocked(
      slug,
      () => [
        runProviderWorker(databaseOf(db), "spotify", async () => {
          const job = await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id } });
          assert.ok(job.startedAt! >= unlocked);
          assert.equal(job.leaseExpiresAt!.getTime() - job.startedAt!.getTime(), 120_000);
        }),
      ],
      async (tx) => (unlocked = await databaseTime(tx)),
    );
    assert.equal((await claimed).status, "SUCCEEDED");
  }));
test("a run whose expired lease was taken over cannot finish the job of the new run", () =>
  fixture(async ({ id }) => {
    let release!: () => void, enter!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve)),
      entered = new Promise<void>((resolve) => (enter = resolve));
    let current!: ReturnType<typeof runProviderWorker>;
    const old = runProviderWorker(databaseOf(db), "spotify", async (oldClaim, oldGuard) => {
      await db.catalogPlaylistRefresh.update({
        where: { id },
        data: { leaseExpiresAt: new Date(Date.now() - 1000) },
      });
      current = runProviderWorker(databaseOf(db), "spotify", async (claim, guard) => {
        assert.equal(claim.id, id);
        assert.equal(claim.attempts, oldClaim.attempts + 1);
        enter();
        await gate;
        await guard();
      });
      await Promise.race([entered, current]);
      await assert.rejects(oldGuard(), PlaylistLeaseLostError);
    });
    try {
      await assert.rejects(old, /Provider lease lost/);
      const job = await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id } });
      assert.equal(job.status, "RUNNING");
      release();
      assert.equal((await current).status, "SUCCEEDED");
    } finally {
      release();
    }
  }));
test("a RUNNING job without a complete lease is not taken over and holds back its festival", () =>
  fixture(async ({ id, slug }) => {
    await publishNewer(slug);
    for (const lease of [
      { leaseOwner: null, leaseExpiresAt: null },
      { leaseOwner: null, leaseExpiresAt: new Date(0) },
      { leaseOwner: randomUUID(), leaseExpiresAt: null },
    ]) {
      await db.catalogPlaylistRefresh.update({
        where: { id },
        data: { status: "RUNNING", startedAt: new Date(0), ...lease },
      });
      for (const provider of ["spotify", "youtube_music"] as const)
        assert.equal(
          (await runProviderWorker(databaseOf(db), provider, mustNotRun)).status,
          "IDLE",
        );
    }
  }));
test("each failure doubles the wait from the database time of the failure; a due job runs again", () =>
  fixture(async ({ id }) => {
    const key = `playlist-provider:v1:spotify:${id}`;
    for (const minutes of [1, 2, 4]) {
      const before = await databaseTime();
      const failed = await runProviderWorker(databaseOf(db), "spotify", async () => {
        throw Error("synthetic refusal");
      });
      assert.equal(failed.status, "FAILED");
      const after = await databaseTime();
      const { payload } = await db.operationalState.findUniqueOrThrow({ where: { key } });
      const failedAt = new Date((payload as any).retryAt).getTime() - minutes * 60_000;
      assert.ok(failedAt >= before.getTime() && failedAt <= after.getTime());
      assert.equal((await runProviderWorker(databaseOf(db), "spotify", mustNotRun)).status, "IDLE");
      await db.operationalState.update({
        where: { key },
        data: { payload: { ...(payload as any), retryAt: after.toISOString() } },
      });
    }
    assert.equal(
      (await runProviderWorker(databaseOf(db), "spotify", async () => {})).status,
      "SUCCEEDED",
    );
  }));
test("exact YouTube daily quota refusal blocks only YouTube until Pacific reset", () =>
  stagedFixture(async () => {
    try {
      const result = await runProviderWorker(databaseOf(db), "youtube_music", async () => {
        throw Object.assign(new Error("rejected"), {
          code: 1,
          stderr: "youtube_provider_rejected_403_quotaExceeded\n",
        });
      });
      assert.equal(result.status, "FAILED");
      const marker = await db.operationalState.findUniqueOrThrow({
        where: { key: "playlist-provider-quota:youtube_music:v1" },
      });
      const resetAt = new Date((marker.payload as { resetAt: string }).resetAt);
      assert.ok(resetAt > new Date());
      const pacificTime = resetAt.toLocaleTimeString("en-GB", { timeZone: "America/Los_Angeles" });
      assert.equal(pacificTime, "00:00:00");
      assert.equal(
        (
          await runProviderWorker(databaseOf(db), "youtube_music", async () => {
            throw Error("quota-blocked call");
          })
        ).status,
        "IDLE",
      );
      assert.equal(
        (await runProviderWorker(databaseOf(db), "spotify", async () => {})).status,
        "SUCCEEDED",
      );
    } finally {
      await db.operationalState.deleteMany({
        where: { key: "playlist-provider-quota:youtube_music:v1" },
      });
    }
  }));
test("retained-suffix intent roundtrips PostgreSQL JSONB, with strict order and confirmation checks", () =>
  fixture(
    async ({ slug }) => {
      const { stageYoutubePlan, youtubeProviderState } =
        await import("../lib/catalog/youtube-playlist-queue.ts");
      const ids = ["00000000001", "00000000002", "00000000003"];
      assert.equal(
        (
          await runProviderWorker(databaseOf(db), "youtube_music", async (claim) => {
            const plan = {
              slug,
              editionYear: 2027,
              expectedUrl: "",
              title: "Synthetic 2027",
              description: "Synthetic",
              videoIds: ids,
              artists: 1,
              sourceTracks: 3,
            };
            await stageYoutubePlan(databaseOf(db), claim, plan);
            await youtubeProviderState(databaseOf(db), claim, "", "adopt", {
              playlistId: "PLsynthetic001",
              title: plan.title,
              description: plan.description,
            });
            const intent = {
              playlistId: "PLsynthetic001",
              expectedIds: ids,
              beforeIds: ids.slice(1),
              position: 0,
            };
            await youtubeProviderState(databaseOf(db), claim, "", "insert", intent);
            const read = await youtubeProviderState(databaseOf(db), claim, "", "read");
            assert.deepEqual(read.pendingInsert, intent);
            await youtubeProviderState(databaseOf(db), claim, "", "confirm", intent);
            assert.equal(
              (await youtubeProviderState(databaseOf(db), claim, "", "read")).pendingInsert,
              null,
            );
            await assert.rejects(
              youtubeProviderState(databaseOf(db), claim, "", "insert", {
                ...intent,
                expectedIds: [ids[0], ids[2], ids[1]],
                beforeIds: [ids[2], ids[1]],
              }),
              /retained order/,
            );
          })
        ).status,
        "SUCCEEDED",
      );
    },
    ["youtube_music"],
  ));
test("completed YouTube-only generation neither hides nor supersedes unfinished Spotify", () =>
  fixture(async ({ id, slug }) => {
    const old = await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id } });
    const next = await db.catalogPublication.create({
      data: {
        source: "ADMIN",
        sourceId: slug + "-youtube",
        festivalSlug: slug,
        editionYear: 2027,
        actorLabel: "test",
        fields: ["lineup"],
        lineupChanged: true,
        evidence: { providers: ["youtube_music"] },
        createdAt: new Date(Date.now() + 1000),
      },
    });
    await db.catalogPlaylistRefresh.create({
      data: { publicationId: next.id, festivalSlug: slug },
    });
    const { stageYoutubePlan } = await import("../lib/catalog/youtube-playlist-queue.ts");
    assert.equal(
      (
        await runProviderWorker(databaseOf(db), "youtube_music", async (claim) => {
          assert.equal(claim.publicationId, next.id);
          await stageYoutubePlan(databaseOf(db), claim, {
            slug,
            editionYear: 2027,
            expectedUrl: "",
            title: "Synthetic 2027",
            description: "Synthetic",
            videoIds: ["00000000001"],
            artists: 1,
            sourceTracks: 1,
          });
        })
      ).status,
      "SUCCEEDED",
    );
    const edition = await db.festivalEdition.findFirstOrThrow({
        where: { festival: { slug }, year: 2027 },
      }),
      url = "https://open.spotify.com/playlist/" + "a".repeat(22);
    await db.festivalPlaylist.create({ data: { editionId: edition.id, provider: "spotify", url } });
    const { stagePlaylistPlan, assertSpotifyPlanCurrent } =
      await import("../lib/catalog/playlist-queue.ts");
    const { publishSpotifyCheckpoint } =
      await import("../lib/catalog/spotify-playlist-checkpoint.ts");
    assert.equal(
      (
        await runProviderWorker(databaseOf(db), "spotify", async (claim) => {
          assert.equal(claim.publicationId, old.publicationId);
          await stagePlaylistPlan(databaseOf(db), claim, {
            edition_year: 2027,
            playlist_url: url,
            playlist_id: "a".repeat(22),
            track_uris: ["spotify:track:" + "b".repeat(22)],
            track_count: 1,
            artists_count: 1,
          });
          await assertSpotifyPlanCurrent(databaseOf(db), claim);
          await publishSpotifyCheckpoint(databaseOf(db), claim, {
            url,
            expectedUrl: url,
            artists: 1,
            tracks: 1,
          });
        })
      ).status,
      "SUCCEEDED",
    );
  }));
test("completed Spotify-only generation neither hides nor supersedes unfinished YouTube", () =>
  fixture(async ({ id, slug }) => {
    const old = await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id } });
    const next = await db.catalogPublication.create({
      data: {
        source: "ADMIN",
        sourceId: slug + "-spotify",
        festivalSlug: slug,
        editionYear: 2027,
        actorLabel: "test",
        fields: ["lineup"],
        lineupChanged: true,
        evidence: { providers: ["spotify"] },
        createdAt: new Date(Date.now() + 1000),
      },
    });
    await db.catalogPlaylistRefresh.create({
      data: { publicationId: next.id, festivalSlug: slug },
    });
    const { stagePlaylistPlan } = await import("../lib/catalog/playlist-queue.ts");
    assert.equal(
      (
        await runProviderWorker(databaseOf(db), "spotify", async (claim) => {
          assert.equal(claim.publicationId, next.id);
          await stagePlaylistPlan(databaseOf(db), claim, {
            edition_year: 2027,
            playlist_url: "",
            playlist_id: "",
            track_uris: ["spotify:track:" + "b".repeat(22)],
            track_count: 1,
            artists_count: 1,
          });
        })
      ).status,
      "SUCCEEDED",
    );
    const { stageYoutubePlan, youtubeProviderState } =
      await import("../lib/catalog/youtube-playlist-queue.ts");
    assert.equal(
      (
        await runProviderWorker(databaseOf(db), "youtube_music", async (claim) => {
          assert.equal(claim.publicationId, old.publicationId);
          await stageYoutubePlan(databaseOf(db), claim, {
            slug,
            editionYear: 2027,
            expectedUrl: "",
            title: "Synthetic 2027",
            description: "Synthetic",
            videoIds: ["00000000001"],
            artists: 1,
            sourceTracks: 1,
          });
          const state = await youtubeProviderState(databaseOf(db), claim, "", "read");
          assert.equal(state.sent, false);
        })
      ).status,
      "SUCCEEDED",
    );
  }));

test("unknown creation is held per provider without poisoning other festivals or changing the intent", () =>
  stagedFixture(async ({ id }) =>
    stagedFixture(async ({ id: other }) => {
      await db.catalogPlaylistRefresh.update({
        where: { id },
        data: {
          requestedAt: new Date("1800-01-01"),
          youtubeState: { sent: true, playlistId: null, marker: "reserved-creation" },
        },
      });
      const before = await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id } });
      await runProviderWorker(databaseOf(db), "youtube_music", async (claim) => {
        assert.equal(claim.id, id);
        throw Object.assign(new Error("unknown"), {
          code: 3,
          stderr: "youtube_reconciliation_required\nyoutube_create_unknown_no_resend\n",
        });
      });
      const held = await db.operationalState.findUniqueOrThrow({
        where: { key: `playlist-provider:v1:youtube_music:${id}` },
      });
      assert.equal(
        (held.payload as any).diagnostic,
        "playlist_worker_failed stage=setup reason=youtube_create_unknown_no_resend",
      );
      assert.equal((held.payload as any).status, "BLOCKED");
      assert.equal((held.payload as any).retryAt, null);
      assert.equal(
        (
          await runProviderWorker(databaseOf(db), "youtube_music", async (claim) =>
            assert.equal(claim.id, other),
          )
        ).status,
        "SUCCEEDED",
      );
      assert.equal(
        (
          await runProviderWorker(databaseOf(db), "spotify", async (claim) =>
            assert.equal(claim.id, id),
          )
        ).status,
        "SUCCEEDED",
      );
      assert.deepEqual(
        (await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id } })).youtubeState,
        before.youtubeState,
      );
    }),
  ));
test("128 older jobs that cannot start do not keep a newer job waiting", () =>
  stagedFixture(async ({ id: newer }) => {
    const provider = "youtube_music";
    const retryAt = new Date(Date.now() + 86400000).toISOString();
    // In turn: finished for this provider, waiting for a retry, on hold, without a song report.
    const states = [
      { status: "SUCCEEDED", retryAt: null },
      { status: "FAILED", retryAt },
    ];
    const prefix = "older-" + randomUUID();
    const older = Array.from({ length: 128 }, (_, index) => ({
      id: `${prefix}-${index}`,
      kind: index % 4,
    }));
    const country = { country: "Test", countryCode: "DE", genres: [] };
    await db.festival.createMany({
      data: older.map(({ id }) => ({
        id,
        slug: id,
        name: "Synthetic",
        officialUrl: "https://example.test/",
        ...country,
      })),
    });
    await db.festivalEdition.createMany({
      data: older.map(({ id }) => ({
        festivalId: id,
        year: 2027,
        status: "PARTIAL" as const,
        ticketStatus: "UNKNOWN" as const,
        recordState: "CURRENT" as const,
        completeness: "PARTIAL" as const,
        sourceUpdatedAt: new Date(),
      })),
    });
    await db.catalogPublication.createMany({
      data: older.map(({ id }) => ({
        id,
        source: "ADMIN" as const,
        sourceId: id,
        festivalSlug: id,
        editionYear: 2027,
        actorLabel: "test",
        fields: ["lineup"],
        lineupChanged: true,
        evidence: { providers: ["spotify", provider] },
      })),
    });
    await db.catalogPlaylistRefresh.createMany({
      data: older.map(({ id, kind }) => ({
        id,
        publicationId: id,
        festivalSlug: id,
        requestedAt: new Date("1800-01-01"),
        status: kind === 2 ? ("FAILED" as const) : ("PENDING" as const),
        desiredPlan: kind === 3 ? undefined : { edition_year: 2027 },
      })),
    });
    const held = older.filter(({ kind }) => states[kind]);
    await db.operationalState.createMany({
      data: held.map(({ id, kind }) => ({
        key: `playlist-provider:v1:${provider}:${id}`,
        payload: { version: 1, provider, jobId: id, attempts: 1, ...states[kind] },
      })),
    });
    try {
      assert.deepEqual(await runProviderWorker(databaseOf(db), provider, async () => {}), {
        status: "SUCCEEDED",
        provider,
        jobId: newer,
      });
      const next = await runProviderWorker(databaseOf(db), provider, async () => {
        throw Error("a job that must wait was started");
      });
      assert.equal(next.status, "IDLE");
    } finally {
      const own = { startsWith: prefix };
      await db.catalogPlaylistRefresh.updateMany({
        where: { id: own },
        data: { status: "SUCCEEDED" },
      });
      await db.operationalState.deleteMany({ where: { key: { contains: prefix } } });
      await db.festival.deleteMany({ where: { id: own } });
    }
  }));
test("bounded insert readback remains retryable rather than held", () =>
  stagedFixture(async ({ id }) => {
    await runProviderWorker(databaseOf(db), "youtube_music", async () => {
      throw Object.assign(new Error("readback"), {
        code: 3,
        stderr: "youtube_reconciliation_required\nyoutube_insert_readback_failed\n",
      });
    });
    const row = await db.operationalState.findUniqueOrThrow({
      where: { key: `playlist-provider:v1:youtube_music:${id}` },
    });
    assert.equal((row.payload as any).status, "FAILED");
    assert.ok((row.payload as any).retryAt);
  }));

test("a run that used up its time is no failure and continues after a minute", () =>
  stagedFixture(async ({ id, slug }) => {
    const provider = "youtube_music";
    const key = `playlist-provider:v1:${provider}:${id}`;
    const failed = {
      version: 1,
      provider,
      jobId: id,
      status: "FAILED",
      attempts: 11,
      retryAt: null,
    };
    await db.operationalState.create({ data: { key, payload: failed } });
    const result = await runProviderWorker(
      databaseOf(db),
      provider,
      async () => {
        throw Object.assign(new Error("time"), { code: 1, stderr: "youtube_time_bound_reached\n" });
      },
      () => "youtube_apply",
    );
    const diagnostic =
      "playlist_worker_failed stage=youtube_apply reason=youtube_time_bound_reached";
    assert.deepEqual(result, { status: "UNFINISHED", provider, jobId: id, diagnostic });
    const { payload } = await db.operationalState.findUniqueOrThrow({ where: { key } });
    assert.equal((payload as any).attempts, 11);
    assert.ok(new Date((payload as any).retryAt).getTime() - Date.now() <= 60_000);
    assert.deepEqual(await getPlaylistRefreshFailures(slug, 2027, databaseOf(db)), {});
  }));

test("malformed owned discovery backs off then retries; invalid created ID stays held with durable intent", () =>
  fixture(
    async ({ id }) => {
      const key = `playlist-provider:v1:youtube_music:${id}`;
      const diagnostic = (reason: string) =>
        Object.assign(new Error("synthetic invalid ID"), {
          code: 3,
          stderr: `youtube_reconciliation_required\n${reason}\n`,
        });
      const before = await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id } });
      const failed = await runProviderWorker(
        databaseOf(db),
        "youtube_music",
        async () => {
          throw diagnostic("youtube_invalid_owned_discovery_id");
        },
        () => "youtube_apply",
      );
      assert.equal(failed.status, "FAILED");
      let row = await db.operationalState.findUniqueOrThrow({ where: { key } });
      const retry = row.payload as any;
      assert.equal(retry.status, "FAILED");
      assert.ok(new Date(retry.retryAt) > new Date());
      assert.equal(
        retry.diagnostic,
        "playlist_worker_failed stage=youtube_apply reason=youtube_invalid_owned_discovery_id",
      );
      assert.deepEqual(
        (await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id } })).youtubeState,
        before.youtubeState,
      );
      assert.equal(
        (
          await runProviderWorker(databaseOf(db), "youtube_music", async () => {
            throw Error("backoff ignored");
          })
        ).status,
        "IDLE",
      );
      await db.operationalState.update({
        where: { key },
        data: { payload: { ...retry, retryAt: new Date(Date.now() - 1000).toISOString() } },
      });
      const intent = {
        sent: true,
        playlistId: null,
        marker: "synthetic-reserved",
        creationMetadata: { title: "Synthetic 2027", description: "Synthetic" },
      };
      let attempts = 0;
      await runProviderWorker(
        databaseOf(db),
        "youtube_music",
        async (claim) => {
          attempts++;
          assert.equal(claim.id, id);
          await db.catalogPlaylistRefresh.update({ where: { id }, data: { youtubeState: intent } });
          throw diagnostic("youtube_invalid_created_id");
        },
        () => "youtube_apply",
      );
      assert.equal(attempts, 1);
      row = await db.operationalState.findUniqueOrThrow({ where: { key } });
      assert.equal((row.payload as any).attempts, 2);
      assert.equal((row.payload as any).status, "BLOCKED");
      assert.equal((row.payload as any).retryAt, null);
      assert.equal(
        (row.payload as any).diagnostic,
        "playlist_worker_failed stage=youtube_apply reason=youtube_invalid_created_id",
      );
      assert.deepEqual(
        (await db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { id } })).youtubeState,
        intent,
      );
      assert.equal(
        (
          await runProviderWorker(databaseOf(db), "youtube_music", async () => {
            throw Error("held creation resumed");
          })
        ).status,
        "IDLE",
      );
    },
    ["youtube_music"],
  ));

for (const reason of [
  "youtube_invalid_readback",
  "youtube_incomplete_readback",
  "youtube_unbounded_readback",
  "youtube_invalid_ordered_readback",
  "youtube_ownership_readback_failed",
  "youtube_final_readback_failed",
]) {
  test(`read-only anomaly ${reason} remains retryable`, () =>
    stagedFixture(async ({ id }) => {
      await runProviderWorker(databaseOf(db), "youtube_music", async () => {
        throw Object.assign(new Error("readback"), {
          code: 3,
          stderr: `youtube_reconciliation_required\n${reason}\n`,
        });
      });
      const row = await db.operationalState.findUniqueOrThrow({
        where: { key: `playlist-provider:v1:youtube_music:${id}` },
      });
      assert.equal((row.payload as any).status, "FAILED");
      assert.ok((row.payload as any).retryAt);
    }));
}

test("a run that a newer plan overtook reports no failure and keeps its stored state", () =>
  fixture(async ({ id }) => {
    const result = await runProviderWorker(databaseOf(db), "spotify", async () => {
      throw Error("Spotify plan superseded");
    });
    assert.equal(result.status, "UNFINISHED");
    const { payload } = await db.operationalState.findUniqueOrThrow({
      where: { key: `playlist-provider:v1:spotify:${id}` },
    });
    const { status, attempts, retryAt, diagnostic } = payload as any;
    assert.deepEqual([status, attempts, diagnostic], ["FAILED", 1, result.diagnostic]);
    assert.ok(Date.parse(retryAt) > Date.now());
  }));

// Checkpoints preserve prior real-failure history but do not inflate the next failure delay.
for (const [provider, code] of [
  ["spotify", "SPOTIFY_DISCOVERY_CHECKPOINT"],
  ["youtube_music", "YOUTUBE_DISCOVERY_CHECKPOINT"],
] as const)
  test(`${provider} discovery chunks do not count toward ordinary failure backoff`, () =>
    stagedFixture(async ({ id, slug }) => {
      const key = `playlist-provider:v1:${provider}:${id}`;
      const saveProgress = async () => {
        throw Object.assign(Error("progress"), { code });
      };
      for (let i = 0; i < 4; i++) {
        const result = await runProviderWorker(databaseOf(db), provider, saveProgress);
        assert.equal(result.status, "UNFINISHED");
        const row = await db.operationalState.findUniqueOrThrow({ where: { key } });
        assert.equal((row.payload as any).attempts, 0);
        assert.ok(new Date((row.payload as any).retryAt).getTime() - Date.now() <= 60000);
        await db.operationalState.update({
          where: { key },
          data: { payload: { ...(row.payload as any), retryAt: null } },
        });
      }
      assert.deepEqual(await getPlaylistRefreshFailures(slug, 2027, databaseOf(db)), {});
      await runProviderWorker(databaseOf(db), provider, async () => {
        throw Error("first real failure");
      });
      let row = await db.operationalState.findUniqueOrThrow({ where: { key } });
      assert.equal((row.payload as any).attempts, 1);
      assert.ok(new Date((row.payload as any).retryAt).getTime() - Date.now() <= 60000);
      await db.operationalState.update({
        where: { key },
        data: { payload: { ...(row.payload as any), retryAt: null } },
      });
      await runProviderWorker(databaseOf(db), provider, saveProgress);
      row = await db.operationalState.findUniqueOrThrow({ where: { key } });
      assert.equal((row.payload as any).attempts, 1);
    }));
