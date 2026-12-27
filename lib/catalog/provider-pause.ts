import type { Prisma, PrismaClient } from "@prisma/client";
import type { PlaylistProvider } from "./playlist-provider-scope.ts";

const longestPauseMs = 24 * 60 * 60_000;
const pauseKey = (provider: PlaylistProvider) => `playlist-provider-quota:${provider}:v1`;

/** While this is true, no job may send a request to the provider. */
export async function isProviderPaused(db: PrismaClient, provider: PlaylistProvider) {
  const pause = await db.operationalState.findUnique({ where: { key: pauseKey(provider) } });
  const resetAt = (pause?.payload as { resetAt?: string } | undefined)?.resetAt;
  return resetAt !== undefined && new Date(resetAt) > new Date();
}

/** Stores the wait that a provider asked for. It never shortens a pause that another job stored. */
export async function pauseProvider(db: PrismaClient, provider: PlaylistProvider, waitMs: number) {
  const now = Date.now();
  const payload = JSON.stringify({
    provider,
    reason: "retryAfter",
    reportedAt: new Date(now).toISOString(),
    resetAt: new Date(now + Math.min(waitMs, longestPauseMs)).toISOString(),
  });
  await db.$executeRaw`
    INSERT INTO "OperationalState" (key, payload, "updatedAt")
    VALUES (${pauseKey(provider)}, ${payload}::jsonb, clock_timestamp() AT TIME ZONE 'UTC')
    ON CONFLICT (key) DO UPDATE SET payload = EXCLUDED.payload, "updatedAt" = EXCLUDED."updatedAt"
    WHERE "OperationalState".payload->>'resetAt' < EXCLUDED.payload->>'resetAt'`;
}

/** Stops all YouTube requests until the daily quota starts again, at midnight in Los Angeles. */
export async function pauseUntilQuotaReset(db: Prisma.TransactionClient, jobId?: string) {
  // Convert to UTC in SQL: the Prisma adapter drops the offset of a timestamptz value.
  const [{ resetAt }] = await db.$queryRaw<
    { resetAt: Date }[]
  >`SELECT ((CURRENT_TIMESTAMP AT TIME ZONE 'America/Los_Angeles')::date +
1)::timestamp AT TIME ZONE 'America/Los_Angeles' AT TIME ZONE 'UTC' AS "resetAt"`;
  const key = pauseKey("youtube_music");
  const payload = {
    provider: "youtube_music",
    reason: "quotaExceeded",
    status: 403,
    reportedAt: new Date().toISOString(),
    resetAt: resetAt.toISOString(),
    ...(jobId && { jobId }),
  };
  await db.operationalState.upsert({
    where: { key },
    create: { key, payload },
    update: { payload },
  });
  return payload.resetAt;
}
