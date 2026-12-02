import { createHash } from "node:crypto";
import { z } from "zod";
import { editionDateProblem } from "../domain/edition-dates.ts";
import type { ConfiguredSource } from "../sources/repository.ts";
import { parseEditionOrganizer, ROCK_WERCHTER_TERMS } from "./adapters/edition-organizer.ts";
import { INGESTION_SCHEMA_VERSION, type IngestionResult } from "./types.ts";
import { MissingOrganizerEvidence, readOrganizerPage } from "./organizer-page.ts";

export const EDITION_ORGANIZER_ADAPTER = "edition-organizer-v1";

export const organizerObservation = z
  .strictObject({
    sourceId: z.string().min(1),
    editionId: z.string().min(1),
    festivalSlug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    editionYear: z.number().int().min(2000).max(2099),
    startDate: z.iso.date(),
    endDate: z.iso.date(),
    name: z.string().trim().min(1).max(150),
    observedAt: z.iso.datetime(),
    sourceUrl: z.url({ protocol: /^https$/ }),
    contentHash: z.string().regex(/^[a-f0-9]{64}$/),
    excerpt: z.string().trim().min(1).max(400),
  })
  .refine(
    ({ editionYear, startDate, endDate }) => !editionDateProblem(editionYear, startDate, endDate),
    "Organizer evidence must carry a valid edition date interval",
  );

export type OrganizerObservation = z.infer<typeof organizerObservation>;

export function isEditionOrganizerUrl(slug: string, url: string) {
  return slug === "rock-werchter" && url === ROCK_WERCHTER_TERMS;
}

type OrganizerSourceBinding = {
  editionId: string | null;
  enabled: boolean;
  parserKey: string | null;
  strategies: readonly string[];
  fetchUrl?: string | null;
  followLinkPattern?: string | null;
  headers?: unknown;
  festivalSlug: string;
  url: string;
};

export function registeredEditionOrganizerSource(source: OrganizerSourceBinding) {
  return (
    !!source.editionId &&
    source.enabled &&
    source.parserKey === "manual_review" &&
    source.strategies.length === 1 &&
    source.strategies[0] === "manual_review" &&
    !source.fetchUrl &&
    !source.followLinkPattern &&
    !source.headers &&
    isEditionOrganizerUrl(source.festivalSlug, source.url)
  );
}

export async function collectEditionOrganizerObservation(
  source: ConfiguredSource,
  fetchImpl: typeof fetch = fetch,
): Promise<OrganizerObservation> {
  const { id, editionId, festivalSlug, editionYear, url } = source;
  if (!registeredEditionOrganizerSource(source))
    throw new Error("Unbound organizer evidence source");
  const html = await readOrganizerPage(url, fetchImpl);
  const proof = parseEditionOrganizer(html, festivalSlug, editionYear, url);
  if (!proof)
    throw new MissingOrganizerEvidence("No verified organizer definition for the edition");
  return organizerObservation.parse({
    ...proof,
    sourceId: id,
    editionId,
    festivalSlug,
    editionYear,
    sourceUrl: url,
    observedAt: new Date().toISOString(),
    contentHash: createHash("sha256").update(html).digest("hex"),
  });
}

/** This result can only stage a review, and cannot publish or change the edition dates. */
export async function collectEditionOrganizerCandidate(
  source: ConfiguredSource,
  fetchImpl: typeof fetch = fetch,
  current?: { startDate?: string; endDate?: string },
): Promise<IngestionResult> {
  const organizer = await collectEditionOrganizerObservation(source, fetchImpl);
  if (current?.startDate !== organizer.startDate || current?.endDate !== organizer.endDate)
    throw new MissingOrganizerEvidence("Organizer evidence dates do not match the current edition");

  const schemaVersion = INGESTION_SCHEMA_VERSION;
  const {
    festivalSlug,
    sourceUrl,
    observedAt: fetchedAt,
    editionYear,
    contentHash,
    excerpt,
  } = organizer;
  return {
    schemaVersion,
    festivalSlug,
    sourceUrl,
    fetchedAt,
    changes: [],
    publishable: false,
    reviewReasons: ["The edition organizer requires protected review"],
    candidate: {
      schemaVersion,
      festivalSlug,
      sourceUrl,
      fetchedAt,
      organizer,
      warnings: [],
      observedEditionYears: [editionYear],
      evidence: [
        {
          field: "organizer",
          sourceUrl,
          observedAt: fetchedAt,
          contentHash,
          excerpt,
          adapter: EDITION_ORGANIZER_ADAPTER,
        },
      ],
    },
  };
}
