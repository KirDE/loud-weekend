import { isDeepStrictEqual } from "node:util";
import type { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import { hiddenEditionField } from "./catalog/new-edition.ts";
import { countryList, ownCountryNames, shortCountryNames } from "./country-names.ts";
import { isOnOfficialSite } from "./official-site.ts";
import { normalizeEvidenceWords, officialEvidenceUrl } from "./submission-follow-on-edition.ts";
import {
  readSubmissionEditionLink,
  sameOfficialSite,
  submissionEditionLinked,
} from "./submission-edition-link.ts";

const stagedAction = "NEW_FESTIVAL_STAGED";
const festivalName = z
  .string()
  .trim()
  .min(2)
  .max(100)
  .refine((value) => normalizeEvidenceWords(value).length >= 2);
export const newFestivalEvidence = z
  .object({
    slug: z
      .string()
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      .max(100),
    name: festivalName,
    /** Other names of the festival. They only serve the search for duplicates. */
    aliases: z.array(festivalName).max(10).optional(),
    countryCode: z.string().regex(/^[A-Z]{2}$/),
    /** The reviewer confirms a country without a festival. Otherwise its code counts as mistyped. */
    firstOfCountry: z.literal(true).optional(),
    city: festivalName.optional(),
    officialUrl: officialEvidenceUrl,
    evidenceUrl: officialEvidenceUrl,
    excerpt: z.string().trim().min(8).max(500),
  })
  .strict();
export const newFestivalAction = z.discriminatedUnion("action", [
  newFestivalEvidence.extend({ action: z.literal("stage") }),
  z.object({ action: z.literal("publish"), draftId: z.string().min(1).max(60) }).strict(),
]);

export function readNewFestivalDraft(
  audit: { action: string; detail: unknown; id: string; createdAt: Date }[],
) {
  const latest = audit.findLast((item) => item.action === stagedAction);
  const evidence = newFestivalEvidence.safeParse(latest?.detail);
  return latest && evidence.success
    ? { id: latest.id, checkedAt: latest.createdAt.toISOString(), ...evidence.data }
    : null;
}

const regionLabels = ["en", "de", "ru"].map(
  (locale) => new Intl.DisplayNames(locale, { type: "region", fallback: "none" }),
);
const includesWords = (excerpt: string, phrase: string) =>
  ` ${excerpt} `.includes(` ${normalizeEvidenceWords(phrase)} `);
/** A code counts only as the country of quoted schema.org data. In a sentence IT or AT is also a word. */
const hasShortCountry = (excerpt: string, code: string) => {
  const words = ` ${excerpt.normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, " ")} `;
  return (
    shortCountryNames(code).some((name) => words.includes(` ${name} `)) ||
    new RegExp(`"addressCountry"\\s*:\\s*(?:\\{[^{}]*"name"\\s*:\\s*)?"${code}"`).test(excerpt)
  );
};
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
  const keys = new Set(names.map(nameKey));
  const sameAddress = wholeDomain ? domainsOverlap : sitesOverlap;
  return (known: { names: string[]; officialUrl: string }) =>
    sameAddress(officialUrl, known.officialUrl) ||
    known.names.some((name) => keys.has(nameKey(name)));
}

/**
 * Serialize duplicate detection and creation across independent submissions,
 * including different proposed slugs for the same name or website.
 */
export const lockNewFestivals = (tx: Prisma.TransactionClient) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(428, 427)`;

/** The festivals of the catalogue with all their names, also those under which they were submitted. */
export async function readCatalogueFestivals(tx: Prisma.TransactionClient) {
  const catalogue = await tx.festival.findMany({
    select: { id: true, slug: true, name: true, countryCode: true, officialUrl: true },
  });
  const submitted = await submittedNames(tx);
  return catalogue.map((festival) => ({
    ...festival,
    names: [festival.slug, festival.name, ...(submitted.get(festival.slug) ?? [])],
  }));
}

/** Names under which festivals of the catalogue were submitted, by slug. */
async function submittedNames(tx: Prisma.TransactionClient) {
  const names = new Map<string, string[]>();
  const submissions = await tx.festivalSubmission.findMany({
    where: { audit: { some: { action: submissionEditionLinked } } },
    select: { name: true, audit: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } },
  });
  for (const { name, audit } of submissions) {
    const slug = readSubmissionEditionLink(audit)?.slug;
    if (slug)
      names.set(slug, [
        ...(names.get(slug) ?? []),
        name,
        ...(readNewFestivalDraft(audit)?.aliases ?? []),
      ]);
  }
  return names;
}

/**
 * Check the evidence of a new festival and find the catalogue entries that already describe it. Nobody
 * compares a hidden festival with the catalogue before it becomes public, so there the whole domain counts.
 */
export async function checkNewFestival(
  tx: Prisma.TransactionClient,
  submission: { officialUrl: string; editionYear: number },
  evidence: z.infer<typeof newFestivalEvidence>,
  { hidden = false } = {},
) {
  const { slug, name, aliases = [], countryCode, city, officialUrl, evidenceUrl } = evidence;
  const excerpt = normalizeEvidenceWords(evidence.excerpt);
  if (
    !sameOfficialSite(submission.officialUrl, officialUrl) ||
    !sameOfficialSite(evidenceUrl, officialUrl)
  )
    return { refused: "evidenceSite" as const };
  if (!includesWords(excerpt, name)) return { refused: "evidenceName" as const };
  if (!includesWords(excerpt, String(submission.editionYear)))
    return { refused: "evidenceEdition" as const };
  if (city && !includesWords(excerpt, city)) return { refused: "evidenceCity" as const };

  await lockNewFestivals(tx);
  const catalogue = await readCatalogueFestivals(tx);
  const country = regionLabels[0].of(countryCode);
  const known =
    catalogue.some((festival) => festival.countryCode === countryCode) ||
    (evidence.firstOfCountry && countryList("en").some(({ code }) => code === countryCode));
  if (!country || !known) return { refused: "unknownCountry" as const };
  if (
    !regionLabels.some((labels) => {
      const label = labels.of(countryCode);
      return label && includesWords(excerpt, label);
    }) &&
    !ownCountryNames(countryCode).some((name) => includesWords(excerpt, name)) &&
    !hasShortCountry(evidence.excerpt, countryCode)
  )
    return { refused: "evidenceCountry" as const };

  const isSame = sameFestival([slug, name, ...aliases], officialUrl, { wholeDomain: hidden });
  return { country, candidates: catalogue.filter(isSame) };
}

export async function reviewNewFestival(
  db: PrismaClient,
  reference: string,
  input: z.infer<typeof newFestivalAction>,
  actorId: string,
  { hidden = false } = {},
) {
  return db.$transaction(async (tx) => {
    const [locked] = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "FestivalSubmission" WHERE "publicReference" = ${reference} FOR UPDATE
    `;
    if (!locked) return null;
    const submission = await tx.festivalSubmission.findUniqueOrThrow({
      where: { id: locked.id },
      include: { audit: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } },
    });
    if (submission.status !== "APPROVED") return null;
    const linked = readSubmissionEditionLink(submission.audit);
    if (linked) {
      const detail = submission.audit.find(
        (item) => item.action === submissionEditionLinked,
      )?.detail;
      return input.action === "publish" &&
        detail &&
        typeof detail === "object" &&
        "newFestivalDraftId" in detail &&
        detail.newFestivalDraftId === input.draftId
        ? { state: "linked" as const, link: linked }
        : null;
    }

    const draft = readNewFestivalDraft(submission.audit);
    if (input.action === "publish" && draft?.id !== input.draftId) return null;
    const evidence = input.action === "stage" ? input : draft;
    if (!evidence) return null;
    const checked = await checkNewFestival(tx, submission, evidence, { hidden });
    if (checked.refused) return null;
    const { country, candidates } = checked;
    if (input.action === "stage") {
      if (candidates.length) return null;
      const { action: _action, ...detail } = input;
      const { id: _id, checkedAt: _checkedAt, ...stored } = draft ?? {};
      if (draft && isDeepStrictEqual(stored, detail)) return { state: "staged" as const, draft };
      const entry = await tx.festivalSubmissionAudit.create({
        data: { submissionId: submission.id, actorId, action: stagedAction, detail },
        select: { id: true, createdAt: true },
      });
      return {
        state: "staged" as const,
        draft: { id: entry.id, checkedAt: entry.createdAt.toISOString(), ...detail },
      };
    }

    if (!draft) return null;
    const { slug, name, countryCode, city, officialUrl, evidenceUrl } = draft;
    let editionId: string;
    if (candidates.length) {
      // A concurrent reviewed publication can be reused only when its entire
      // canonical identity and exact edition already match this draft.
      const [existing] = candidates;
      if (
        candidates.length !== 1 ||
        existing.slug !== slug ||
        existing.name !== name ||
        existing.countryCode !== countryCode ||
        existing.officialUrl !== officialUrl
      )
        return null;
      const edition = await tx.festivalEdition.findUnique({
        where: { festivalId_year: { festivalId: existing.id, year: submission.editionYear } },
        select: { id: true },
      });
      if (!edition) return null;
      editionId = edition.id;
    } else {
      const checkedAt = new Date(draft.checkedAt);
      const festival = await tx.festival.create({
        data: {
          slug,
          name,
          country,
          countryCode,
          city,
          officialUrl,
          genres: [],
          editions: {
            create: {
              year: submission.editionYear,
              recordState: "TRACKING",
              status: "TBA",
              ticketStatus: "UNKNOWN",
              completeness: "TBA",
              sourceUpdatedAt: checkedAt,
              provenance: {
                create: {
                  field: hidden ? hiddenEditionField : "edition",
                  url: evidenceUrl,
                  checkedAt,
                  note: "Official festival and edition announcement reviewed.",
                },
              },
            },
          },
        },
        select: { editions: { select: { id: true } } },
      });
      editionId = festival.editions[0].id;
    }

    const link = { editionId, slug, year: submission.editionYear };
    await tx.festivalSubmissionAudit.create({
      data: {
        submissionId: submission.id,
        actorId,
        action: submissionEditionLinked,
        detail: { ...link, newFestivalDraftId: draft.id, createdFestival: !candidates.length },
      },
    });
    return { state: "linked" as const, link };
  });
}
