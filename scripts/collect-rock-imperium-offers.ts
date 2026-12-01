import type { PrismaClient } from "@prisma/client";
import { pathToFileURL } from "node:url";
import { ticketOfferProposalSchema } from "../lib/domain/ticket-offer-review.ts";
import {
  createRockImperiumPreviewSource,
  isRockImperiumOfferTarget,
  isRockImperiumSource,
  extractRockImperiumOffers,
} from "../lib/ingestion/adapters/rock-imperium.ts";
import { fetchSource } from "../lib/ingestion/fetch.ts";
import { stageRockImperiumOffers } from "../lib/ingestion/ticket-offer-proposal-store.ts";
import { mapSource } from "../lib/sources/repository.ts";

const usage =
  "node scripts/collect-rock-imperium-offers.ts --year=YYYY [--stage-pending --edition-id=ID]";

export async function collectRockImperiumOffers(
  args: string[],
  { db, fetchImpl }: { db?: PrismaClient; fetchImpl?: typeof fetch } = {},
) {
  const values = new Map<string, string | true>();
  for (const arg of args) {
    const [, key, value] = /^(--year|--edition-id)=(.+)$/.exec(arg) ?? [null, arg];
    if ((!value && key !== "--stage-pending") || values.has(key))
      throw new Error("Invalid arguments");
    values.set(key, value ?? true);
  }
  const year = values.get("--year");
  const editionId = values.get("--edition-id");
  const stage = values.has("--stage-pending");
  if (
    !/^(?:20\d{2}|2100)$/.test(typeof year === "string" ? year : "") ||
    stage !== Boolean(editionId) ||
    (stage && !/^[A-Za-z0-9_-]{1,128}$/.test(typeof editionId === "string" ? editionId : ""))
  )
    throw new Error("Invalid arguments");
  let source = createRockImperiumPreviewSource(Number(year));
  let sourceId: string | undefined;
  if (stage) {
    if (!db || typeof editionId !== "string") throw new Error("Explicit database required");
    const rows = await db.festivalSource.findMany({
      where: {
        editionId,
        festivalSlug: source.festivalSlug,
        editionYear: Number(year),
        enabled: true,
      },
      include: { edition: { include: { festival: true } } },
    });
    const official = rows.filter(
      (row) =>
        row.edition?.recordState === "CURRENT" &&
        isRockImperiumOfferTarget(row.festivalSlug, row.edition.festival.officialUrl) &&
        isRockImperiumOfferTarget(row.festivalSlug, row.url) &&
        row.requestHeaders === null &&
        !row.fetchUrl &&
        !row.followLinkPattern,
    );
    if (official.length !== 1) throw new Error("Registered source not unique");
    source = mapSource(official[0]);
    sourceId = official[0].id;
  }
  if (!isRockImperiumSource(source)) throw new Error("Unsupported source");
  // Use the existing official homepage -> linked seller category -> exact product transport.
  const { response } = await fetchSource(source, { maxAttempts: 1, fetchImpl });
  if (!response.ok) throw new Error("Could not retrieve linked pass evidence");
  const bundle = await response.json();
  const observedAt = new Date().toISOString();
  const proposal = ticketOfferProposalSchema.parse(
    extractRockImperiumOffers(bundle, source, observedAt),
  );
  if (!stage) return { mode: "preview", writes: false, proposal };
  if (!db || !sourceId || typeof editionId !== "string")
    throw new Error("Missing registered source");
  const row = await stageRockImperiumOffers(db, {
    editionId,
    sourceId,
    bundle,
    observedAt,
  });
  return { mode: "staged_for_review", snapshotId: row.id, contentHash: row.contentHash };
}

async function openExplicitDatabase(): Promise<PrismaClient> {
  if (!process.env.DATABASE_URL) throw new Error("Explicit database required");
  const { createPrismaClient } = await import("../lib/prisma-client.mjs");
  return createPrismaClient();
}

export async function runRockImperiumCollection(
  args: string[],
  {
    openDatabase = openExplicitDatabase,
    output = console,
  }: {
    openDatabase?: () => Promise<PrismaClient>;
    output?: Pick<Console, "log" | "error">;
  } = {},
): Promise<number> {
  let db: PrismaClient | undefined;
  let exitCode = 0;
  try {
    if (args.length === 1 && args[0] === "--help") output.log(usage);
    else {
      if (args.includes("--stage-pending")) db = await openDatabase();
      output.log(JSON.stringify(await collectRockImperiumOffers(args, { db })));
    }
  } catch {
    output.error(
      "rock_imperium_collection_failed: check exact edition, source and product; no approval performed",
    );
    exitCode = 1;
  } finally {
    try {
      await db?.$disconnect();
    } catch {
      output.error("rock_imperium_disconnect_failed: check the command result before retrying");
      exitCode = 1;
    }
  }
  return exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runRockImperiumCollection(process.argv.slice(2));
}
