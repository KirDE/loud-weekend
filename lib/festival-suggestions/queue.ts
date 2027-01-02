import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { Database, DatabaseReader } from "../database.ts";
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

type Submission = { status: string; publicReference: string };
const submissionState = ({ status, publicReference }: Submission) => ({
  state: status === "REJECTED" ? ("rejected" as const) : ("waiting" as const),
  match: publicReference,
});

/**
 * All festivals of the catalogue, then the submissions without an edition, whatever their year. A rejected
 * submission comes last, so the first entry that is the same festival gives its state.
 */
export async function readKnownFestivals(tx: DatabaseReader): Promise<KnownFestival[]> {
  const catalogue = await readCatalogueFestivals(tx);
  const submissions = await tx.orm.public.FestivalSubmission.where((submission) =>
    submission.audit.none({ action: submissionEditionLinked }),
  )
    .include("audit", (audit) =>
      audit.orderBy([(entry) => entry.createdAt.asc(), (entry) => entry.id.asc()]),
    )
    .orderBy([
      (submission) => submission.status.asc(),
      (submission) => submission.submittedAt.asc(),
    ])
    .all();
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

export async function countWaitingSuggestions(database: DatabaseReader) {
  const { waiting } = await database.orm.public.FestivalSubmission.where({
    status: "PENDING",
    submitterHash: suggestionSource,
  }).aggregate((submissions) => ({ waiting: submissions.count() }));
  return waiting;
}

/**
 * Put a suggestion into the submission queue, unless somebody has added the festival in the meantime. Only the
 * run that holds the lease may do it: a run counts the waiting suggestions only at its start.
 */
export function storeFestivalSuggestion(
  database: Database,
  lease: { key: string; owner: string },
  suggestion: FestivalSuggestion,
) {
  const { festival, editionYear } = suggestion;
  const { name, aliases = [], officialUrl } = festival;
  const fingerprint = submissionFingerprint(name, editionYear, officialUrl);
  return database.transaction(async (tx) => {
    const held = await tx.query(
      tx.raw.sql`
      SELECT key FROM "OperationalState" WHERE key = ${lease.key} AND "leaseOwner" = ${lease.owner}
      AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') FOR UPDATE`
        .returnsRow({ key: "pg/text@1" })
        .build(),
    );
    if (held.length !== 1) throw new Error("Operational state lease lost");
    await lockNewFestivals(tx);
    const known = await readKnownFestivals(tx);
    const found = known.find(sameFestival([name, ...aliases], officialUrl));
    if (found) return { state: found.state, match: found.match };
    const publicReference = randomBytes(18).toString("base64url");
    const { FestivalSubmission, FestivalSubmissionAudit } = tx.orm.public;
    const [submission] = await FestivalSubmission.select("id").createAll(
      [
        {
          publicReference,
          fingerprint,
          name,
          editionYear,
          officialUrl,
          submitterHash: suggestionSource,
        },
      ],
      { onConflict: "skip" },
    );
    // The public form does not take the lock, and it accepts an address that the search cannot compare.
    if (!submission)
      return submissionState(await FestivalSubmission.where({ fingerprint }).firstOrThrow());
    const detail = { ...suggestion, source: suggestionSource };
    await FestivalSubmissionAudit.create({
      submissionId: submission.id,
      action: festivalSuggested,
      detail,
    });
    return { state: "new" as const, match: publicReference };
  });
}
