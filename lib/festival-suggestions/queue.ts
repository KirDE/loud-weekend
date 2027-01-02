import { randomBytes } from "node:crypto";
import type { FestivalSubmission, Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import { submissionEditionLinked } from "../submission-edition-link.ts";
import { submissionFingerprint } from "../submission-fingerprint.ts";
import {
  lockNewFestivals,
  readCatalogueFestivals,
  readNewFestivalDraft,
  sameFestival,
} from "../submission-new-festival.ts";
import {
  type FestivalSuggestion,
  festivalSuggested,
  readFestivalSuggestion,
} from "./suggestion.ts";

const suggestionSource = "festival-suggestions";
const submissionOrigin = z.object({ source: z.string() });

/** `match` is the slug of the festival in the catalogue or the reference of the submission. */
export type KnownFestival = {
  state: "known" | "waiting" | "rejected";
  match: string;
  names: string[];
  officialUrl: string;
};

const submissionState = ({ status, publicReference }: FestivalSubmission) => ({
  state: status === "REJECTED" ? ("rejected" as const) : ("waiting" as const),
  match: publicReference,
});

/**
 * All festivals of the catalogue, then the submissions without an edition, whatever their year. A rejected
 * submission comes last, so the first entry that is the same festival gives its state.
 */
export async function readKnownFestivals(tx: Prisma.TransactionClient): Promise<KnownFestival[]> {
  const catalogue = await readCatalogueFestivals(tx);
  const submissions = await tx.festivalSubmission.findMany({
    where: { NOT: { audit: { some: { action: submissionEditionLinked } } } },
    include: { audit: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } },
    orderBy: [{ status: "asc" }, { submittedAt: "asc" }],
  });
  return [
    ...catalogue.map(({ slug, names, officialUrl }) => ({
      state: "known" as const,
      match: slug,
      names,
      officialUrl,
    })),
    ...submissions.map((submission) => {
      const { audit, name, officialUrl } = submission;
      const origin = submissionOrigin.safeParse(audit[0]?.detail).data?.source;
      const { aliases = [] } =
        readNewFestivalDraft(audit) ?? readFestivalSuggestion(audit)?.festival ?? {};
      // Visitors can enter any name in the public form, so their submissions count only by address.
      const names = origin && origin !== "public-form" ? [name, ...aliases] : [];
      return { ...submissionState(submission), names, officialUrl };
    }),
  ];
}

export const countWaitingSuggestions = (db: PrismaClient) =>
  db.festivalSubmission.count({ where: { status: "PENDING", submitterHash: suggestionSource } });

/**
 * Put a suggestion into the submission queue, unless somebody has added the festival in the meantime. Only the
 * run that holds the lease may do it: a run counts the waiting suggestions only at its start.
 */
export function storeFestivalSuggestion(
  db: PrismaClient,
  lease: { key: string; owner: string },
  suggestion: FestivalSuggestion,
) {
  const { festival, editionYear } = suggestion;
  const { name, aliases = [], officialUrl } = festival;
  const fingerprint = submissionFingerprint(name, editionYear, officialUrl);
  return db.$transaction(async (tx) => {
    const held = await tx.$queryRaw<{ key: string }[]>`
      SELECT key FROM "OperationalState" WHERE key = ${lease.key} AND "leaseOwner" = ${lease.owner}
      AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') FOR UPDATE`;
    if (held.length !== 1) throw new Error("Operational state lease lost");
    await lockNewFestivals(tx);
    const known = await readKnownFestivals(tx);
    const found = known.find(sameFestival([name, ...aliases], officialUrl));
    if (found) return { state: found.state, match: found.match };
    const publicReference = randomBytes(18).toString("base64url");
    const [submission] = await tx.festivalSubmission.createManyAndReturn({
      data: {
        publicReference,
        fingerprint,
        name,
        editionYear,
        officialUrl,
        submitterHash: suggestionSource,
      },
      skipDuplicates: true,
      select: { id: true },
    });
    // The public form does not take the lock, and it accepts an address that the search cannot compare.
    if (!submission)
      return submissionState(
        await tx.festivalSubmission.findUniqueOrThrow({ where: { fingerprint } }),
      );
    const detail = { ...suggestion, source: suggestionSource };
    await tx.festivalSubmissionAudit.create({
      data: { submissionId: submission.id, action: festivalSuggested, detail },
    });
    return { state: "new" as const, match: publicReference };
  });
}
