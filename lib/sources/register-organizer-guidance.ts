import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { fingerprint } from "../ingestion/agent-contract.ts";
import {
  campingSources,
  campingSourceUrl,
  type CampingSlug,
} from "../ingestion/adapters/camping-guidance.ts";
import {
  arrivalSources,
  graspopRailSources,
  type ArrivalSlug,
} from "../ingestion/adapters/arrival-guidance.ts";
import { editionOrganizerSourceUrl } from "../ingestion/adapters/edition-organizer.ts";
import { overviewOrganizer } from "../ingestion/adapters/festival-overview.ts";
import { polandrockAdmissionProof } from "../ingestion/adapters/polandrock-admission.ts";
import { campingSourceHost } from "../catalog/camping-facts.ts";
import type { ParserStrategy } from "../ingestion/types.ts";
import { mapSource, validateSource } from "./repository.ts";

export const organizerRegistrationInput = z.strictObject({
  kind: z.enum(["camping", "overview", "admission", "rail-shuttle", "organizer-terms"]),
  festivalSlug: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]*$/)
    .max(160),
  editionId: z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/),
  editionYear: z.number().int().min(2000).max(2099),
  sourceUrl: z.url().max(2048),
  commit: z.string().regex(/^[a-f0-9]{40}$/),
});
type Input = z.infer<typeof organizerRegistrationInput>;

/** Identity/URL rules stay in the adapters; callers cannot invent a new source. */
export function organizerRegistrationIdentity(input: Input) {
  if (input.kind === "admission") {
    if (
      input.festivalSlug === polandrockAdmissionProof.festivalSlug &&
      input.sourceUrl === polandrockAdmissionProof.url
    )
      return polandrockAdmissionProof;
  } else if (input.kind === "overview") {
    const identity = overviewOrganizer(input.festivalSlug, input.editionYear);
    if (identity?.url === input.sourceUrl) return identity;
  } else if (input.kind === "rail-shuttle") {
    const slug = input.festivalSlug as ArrivalSlug;
    const url = graspopRailSources(slug)?.[0];
    if (url && input.sourceUrl === url) return { ...arrivalSources[slug], url };
  } else if (input.kind === "organizer-terms") {
    const url = editionOrganizerSourceUrl(input.festivalSlug);
    if (url === input.sourceUrl) {
      const organizerHost = campingSourceHost(url);
      if (organizerHost) return { organizerHost, url };
    }
  } else if (Object.hasOwn(campingSources, input.festivalSlug)) {
    const slug = input.festivalSlug as CampingSlug;
    if (campingSourceUrl(slug, input.editionYear) === input.sourceUrl)
      return { ...campingSources[slug], url: input.sourceUrl };
  }
  throw new Error("Unregistered organizer guidance source");
}

async function registrationPlan(tx: Prisma.TransactionClient, input: Input) {
  if (!process.env.DEPLOYED_COMMIT || input.commit !== process.env.DEPLOYED_COMMIT)
    throw new Error("Registration requires the exact deployed commit");
  const identity = organizerRegistrationIdentity(input);
  const edition = await tx.festivalEdition.findUniqueOrThrow({
    where: { id: input.editionId },
    include: { festival: true },
  });
  if (
    edition.recordState !== "CURRENT" ||
    edition.year !== input.editionYear ||
    edition.festival.slug !== input.festivalSlug ||
    ("city" in identity && edition.festival.city !== identity.city) ||
    ("countryCode" in identity && edition.festival.countryCode !== identity.countryCode) ||
    campingSourceHost(edition.festival.officialUrl) !== identity.organizerHost
  )
    throw new Error("Organizer guidance must match the current exact edition and location");
  const strategy = input.kind === "admission" ? "html_fallback" : "manual_review";
  const configuration = {
    festivalId: edition.festivalId,
    festivalSlug: input.festivalSlug,
    editionId: input.editionId,
    editionYear: input.editionYear,
    url: input.sourceUrl,
    strategies: [strategy] satisfies ParserStrategy[],
    parserKey: strategy,
    refreshPolicy: "weekly" as const,
    cadenceSeconds: 7 * 24 * 60 * 60,
    enabled: true,
    manualReviewReason:
      strategy === "manual_review"
        ? "Official organizer guidance requires protected importer review"
        : null,
  };
  validateSource({
    ...configuration,
    manualReviewReason: configuration.manualReviewReason ?? undefined,
  });
  const existing = await tx.festivalSource.findUnique({
    where: { festivalSlug_url: { festivalSlug: input.festivalSlug, url: input.sourceUrl } },
  });
  if (existing) {
    const busy = existing.leaseExpiresAt && existing.leaseExpiresAt > new Date();
    if (
      busy ||
      existing.deprecatedAt ||
      existing.consecutiveFailures > 0 ||
      existing.lastError ||
      !existing.configurationBackfilledAt
    )
      throw new Error("Existing source requires its own recovery workflow");
    const { manualReviewReason: _reason, ...required } = configuration;
    if (
      Object.entries(required).some(
        ([key, value]) =>
          JSON.stringify(existing[key as keyof typeof existing]) !== JSON.stringify(value),
      ) ||
      existing.fetchUrl ||
      existing.followLinkPattern ||
      existing.requestHeaders !== null
    )
      throw new Error("Existing source configuration is not replaced by registration");
  }
  // Stable across a successful create and its uncertain-response retry. Runtime
  // lease/schedule/history is intentionally never reset or included as config.
  return {
    input,
    configuration,
    fingerprint: fingerprint({ input, configuration, identity }),
    sourceId: existing?.id ?? null,
    alreadyConfigured: !!existing,
  };
}

/** Operator-only DB capability: no new public endpoint, roles or agent grants.
 * Registration schedules native collection; it does not fetch, approve or publish.
 */
export async function registerOrganizerGuidance(
  db: PrismaClient,
  value: unknown,
  expectedFingerprint?: string,
) {
  const input = organizerRegistrationInput.parse(value);
  if (expectedFingerprint !== undefined && !/^[a-f0-9]{64}$/.test(expectedFingerprint))
    throw new Error("Invalid expected registration fingerprint");
  return db.$transaction(
    async (tx) => {
      if (expectedFingerprint !== undefined)
        await tx.$queryRaw`
          SELECT e.id FROM "FestivalEdition" e JOIN "Festival" f ON f.id=e."festivalId"
          WHERE e.id=${input.editionId} FOR UPDATE OF e, f
        `;
      const plan = await registrationPlan(tx, input);
      if (expectedFingerprint === undefined) return { ...plan, applied: false };
      if (expectedFingerprint !== plan.fingerprint) throw new Error("Registration plan changed");
      if (plan.alreadyConfigured) return { ...plan, applied: false };
      const row = await tx.festivalSource.create({
        data: {
          ...plan.configuration,
          nextRunAt: new Date(),
          configurationBackfilledAt: new Date(),
        },
        include: { edition: { select: { festivalId: true, year: true } } },
      });
      mapSource(row);
      const result = { ...plan, sourceId: row.id, alreadyConfigured: true, applied: true };
      await tx.adminAuditEntry.create({
        data: {
          actorLabel: "Organizer source registration operator",
          action: "ingestion.organizer_source.registered",
          resourceKind: "FESTIVAL",
          resourceKey: input.festivalSlug,
          metadata: { ...result, published: false, providerJobs: 0 },
        },
      });
      return result;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30_000 },
  );
}
