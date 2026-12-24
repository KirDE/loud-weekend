import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { isOnOfficialSite } from "./official-site.ts";
import {
  readSubmissionEditionLink,
  sameOfficialSite,
  submissionEditionLinked,
} from "./submission-edition-link.ts";
import { normalizeEvidenceWords } from "./submission-follow-on-edition.ts";

export const newFestivalStaged = "NEW_FESTIVAL_STAGED";
const stagedAliases = z.object({ aliases: z.array(z.string()) });
const submissionOrigin = z.object({ source: z.string() });

const sitesOverlap = (left: string, right: string) =>
  sameOfficialSite(left, right) || sameOfficialSite(right, left);
/** Whatever the path. One host may also be a direct subdomain of the other one. */
const domainsOverlap = (left: string, right: string) => {
  const options = { httpPage: true, httpOfficial: true, reviewedSubdomain: true };
  return isOnOfficialSite(left, right, options) || isOnOfficialSite(right, left, options);
};
/** Accents, spacing, a year and the word "festival" do not make another festival. */
const nameKey = (value: string) => {
  const words = normalizeEvidenceWords(value.normalize("NFKD").replace(/\p{M}/gu, "")).split(" ");
  return (
    words.filter((word) => !/^(?:festival|(?:19|20)\d\d)$/.test(word)).join("") || words.join("")
  );
};

/** Another entry with one of these names or on this site is the same festival. */
export function sameFestival(names: string[], officialUrl: string, { wholeDomain = true } = {}) {
  const keys = names.map(nameKey);
  const sameAddress = wholeDomain ? domainsOverlap : sitesOverlap;
  return (known: { officialUrl: string; keys: Set<string> }) =>
    sameAddress(officialUrl, known.officialUrl) || keys.some((key) => known.keys.has(key));
}

const linked = { audit: { some: { action: submissionEditionLinked } } };
const submittedNames = {
  name: true,
  audit: {
    select: { action: true, detail: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  },
} satisfies Prisma.FestivalSubmissionSelect;
type Submitted = Prisma.FestivalSubmissionGetPayload<{ select: typeof submittedNames }>;

function readNames({ name, audit }: Submitted) {
  const staged = audit.findLast(({ action }) => action === newFestivalStaged);
  return [name, ...(stagedAliases.safeParse(staged?.detail).data?.aliases ?? [])];
}

/** The submissions of the festivals in the catalogue, by slug. */
async function readLinkedSubmissions(tx: Prisma.TransactionClient) {
  const submissions = await tx.festivalSubmission.findMany({
    where: linked,
    select: submittedNames,
  });
  return Map.groupBy(submissions, ({ audit }) => readSubmissionEditionLink(audit)?.slug);
}

/** The catalogue with the keys of all names, also those under which a festival was submitted. */
export async function readCatalogueFestivals(tx: Prisma.TransactionClient) {
  const catalogue = await tx.festival.findMany({
    select: { id: true, slug: true, name: true, countryCode: true, officialUrl: true },
  });
  const names = await readLinkedSubmissions(tx);
  return catalogue.map((festival) => {
    const submitted = names.get(festival.slug)?.flatMap(readNames) ?? [];
    return {
      ...festival,
      keys: new Set([festival.slug, festival.name, ...submitted].map(nameKey)),
    };
  });
}

/** Visitors can enter any name in the public form, so their submissions count only by address. */
function trustedNames(submission: Submitted) {
  const origin = submissionOrigin.safeParse(submission.audit[0]?.detail).data?.source;
  return origin && origin !== "public-form" ? readNames(submission) : [];
}

/**
 * Read the catalogue and the submissions once. `find` then tells in memory whether a festival is known,
 * waits for a review or was rejected, whatever the edition year.
 */
export async function readKnownFestivals(tx: Prisma.TransactionClient) {
  const unlinked = await tx.festivalSubmission.findMany({
    where: { NOT: linked },
    select: { ...submittedNames, publicReference: true, status: true, officialUrl: true },
    // REJECTED is the last status, so a waiting submission is found first.
    orderBy: [{ status: "asc" }, { submittedAt: "asc" }],
  });
  const submissions = unlinked.map((submission) => ({
    ...submission,
    keys: new Set(trustedNames(submission).map(nameKey)),
  }));
  const catalogue = await readCatalogueFestivals(tx);
  return {
    find(candidate: { name: string; aliases?: string[]; officialUrl: string }) {
      const { name, aliases = [], officialUrl } = candidate;
      const isSame = sameFestival([name, ...aliases], officialUrl);
      const festival = catalogue.find(isSame);
      if (festival) return { state: "known" as const, slug: festival.slug };
      const submission = submissions.find(isSame);
      if (!submission) return { state: "new" as const };
      return {
        state: submission.status === "REJECTED" ? ("rejected" as const) : ("waiting" as const),
        reference: submission.publicReference,
      };
    },
  };
}
