import type { PrismaClient } from "@prisma/client";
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
