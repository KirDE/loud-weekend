import { isDeepStrictEqual } from "node:util";
import type { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import { artistAliasIndex } from "../catalog/artist-aliases.ts";
import { artistOrthographyKey } from "../catalog/artist-orthography.ts";
import {
  dateOnly,
  day,
  lockLineupDayEdition,
  writeLineupDays,
} from "../catalog/lineup-days-import.ts";
import { isOnOfficialSite } from "../official-site.ts";
import { publicPage } from "../public-page.ts";
import { candidateFactsShape } from "./candidate-facts.ts";
import { candidateRosterLimit } from "./import-event-transport.mjs";
import { PROGRAM_TRANSACTION_MS } from "./program-budgets.ts";
import { isRecipeProgramSource, type RecipeProgramInput } from "./recipe-program/protocol.ts";
import { runnerForBinding } from "./recipe-program/runner.ts";
import { RecipeSelectionConflictError } from "./recipes/activation.ts";
import { readProgramCaptureEvidence, RECIPE_WORKER_LABEL } from "./recipes/capture-store.ts";
import { sha256Text } from "./recipes/capture.ts";
import {
  loadStoredRecipeDraft,
  RecipeNotApplicableError,
  requireRecipeAdministrator,
} from "./recipes/drafts.ts";
import { programCaptureInput } from "./recipes/program-captures.ts";
import { lockRecipeReviewAdministrator } from "./recipes/review-preflight.ts";
import type { RecipeBinding } from "./recipes/schema.ts";
import { databaseOf } from "../database.ts";

/** What both programs return. The page is one of the captured documents. */
const programResult = z.strictObject({
  editionYear: z.int(),
  sourceUrl: z.string().max(2048),
  acts: z
    .array(
      z.strictObject({
        artist: candidateFactsShape.city.unwrap(),
        dates: z.array(day).min(1).max(31),
      }),
    )
    .max(candidateRosterLimit),
});
type Act = z.infer<typeof programResult>["acts"][number];
type Code = { program: string; verification: string };
type Reading = { sourceUrl: string; observedAt: Date; acts: Act[] };
type Unread = { status: "failed" | "held"; reason: string; act?: string };
type Edition = Awaited<ReturnType<typeof lockLineupDayEdition>>;

const sourceId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const code = z.string().refine(isRecipeProgramSource);
export const inspectLineupDaysInput = z.strictObject({
  operation: z.literal("inspectLineupDays"),
  sourceId: sourceId.optional(),
});
export const previewLineupDaysInput = z.strictObject({
  operation: z.literal("previewLineupDays"),
  sourceId,
  program: code,
  verification: code,
});
export const storeLineupDaysInput = z.strictObject({
  operation: z.literal("storeLineupDays"),
  sourceId,
  /** The newest stored revision, or 0. */
  expectedRevision: z.int().min(0),
  /** Null switches the reading off. */
  code: z.strictObject({ program: code, verification: code }).nullable(),
  reason: z.string().trim().min(8).max(500),
});

/** One entry per act in the order of the names. An act may stand on the page once for each of its days. */
function actsByName(acts: readonly Act[]) {
  const merged = new Map<string, Act>();
  for (const { artist, dates } of acts) {
    const key = artistOrthographyKey(artist.normalize("NFC"));
    const earlier = merged.get(key);
    const all = new Set([...(earlier?.dates ?? []), ...dates]);
    merged.set(key, { artist: earlier?.artist ?? artist, dates: [...all].sort() });
  }
  return [...merged].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, act]) => act);
}

/** Two independent programs have to find the same days on the same captured pages. */
async function readDays(
  { program, verification }: Code,
  binding: RecipeBinding,
  input: RecipeProgramInput,
): Promise<Reading | Unread> {
  const readings = [];
  for (const [role, source] of [
    ["program", program],
    ["verification", verification],
  ] as const) {
    const run = await runnerForBinding(binding)(source, input);
    if (run.status === "failed")
      return { status: "failed", reason: `${role} failed: ${run.reason}` };
    const { data } = programResult.safeParse(run.value);
    if (!data) return { status: "failed", reason: `${role} returned another format` };
    if (data.editionYear !== input.editionYear)
      return { status: "failed", reason: `${role} read another edition` };
    readings.push({ sourceUrl: data.sourceUrl, acts: actsByName(data.acts) });
  }
  const [found, verified] = readings;
  const keyed = ({ acts }: typeof found) =>
    acts.map(({ artist, dates }) => [artistOrthographyKey(artist.normalize("NFC")), dates]);
  if (found.sourceUrl !== verified.sourceUrl || !isDeepStrictEqual(keyed(found), keyed(verified)))
    return { status: "failed", reason: "the two programs disagree" };
  const document = input.documents.find(({ url }) => url === found.sourceUrl);
  if (!document) return { status: "failed", reason: "the named page was not captured" };
  return { ...found, observedAt: new Date(document.observedAt) };
}

/** Compares the reading with the published line-up. An act that is not published yet gets its days later. */
function planDays(edition: Edition, { acts, sourceUrl }: Reading, registeredUrl: string) {
  const held = (reason: string, act?: string): Unread => ({
    status: "held",
    reason,
    ...(act && { act }),
  });
  if (edition.recordState === "ARCHIVED") return held("the edition is archived");
  if (!edition.startDate || !edition.endDate) return held("the edition has no dates");
  const page = publicPage(sourceUrl) ?? publicPage(registeredUrl);
  if (!page || !isOnOfficialSite(page, edition.festival.officialUrl))
    return held("the page is not on the official site");
  const [startDate, endDate] = [dateOnly(edition.startDate), dateOnly(edition.endDate)];
  const announced = edition.lineup.filter(({ status }) => status === "ANNOUNCED");
  const lookup = artistAliasIndex(
    announced.map(({ artist }) => artist),
    { orthography: true },
  );
  const cancelled = new Set(
    edition.lineupDays.filter(({ status }) => status === "CANCELLED").map((row) => row.artist.slug),
  );
  const days = new Map<string, Set<string>>();
  const unknown: string[] = [];
  for (const { artist, dates } of acts) {
    if (dates.some((date) => date < startDate || date > endDate))
      return held("a day is outside the edition", artist);
    const owners = lookup(artist);
    if (owners.length !== 1) unknown.push(artist);
    else if (!cancelled.has(owners[0].slug))
      days.set(owners[0].slug, new Set([...(days.get(owners[0].slug) ?? []), ...dates]));
  }
  const slugs = new Set(announced.map(({ artist }) => artist.slug));
  const dated = edition.lineupDays.filter(
    ({ artist, dates, status }) =>
      status === "ANNOUNCED" && dates.length > 0 && slugs.has(artist.slug),
  );
  // Only the page that named a day can withdraw it.
  const earlier = dated.filter((row) => row.sourceUrl === page);
  // The catalogue hides a day that was read for other edition dates.
  const elsewhere = new Set(
    dated
      .filter(
        (row) =>
          row.sourceUrl !== page &&
          dateOnly(row.startDate) === startDate &&
          dateOnly(row.endDate) === endDate,
      )
      .map(({ artist }) => artist.slug),
  );
  // A redesigned page must not take the days away from the whole line-up.
  const kept = earlier.filter(({ artist }) => days.has(artist.slug)).length;
  if (kept < earlier.length / 2) return held("the page names days for far fewer acts");
  for (const { artist } of earlier) if (!days.has(artist.slug)) days.set(artist.slug, new Set());
  return {
    status: "ready" as const,
    page,
    startDate,
    endDate,
    entries: [...days].map(([artistSlug, dates]) => ({
      artistSlug,
      dates: [...dates].sort(),
      status: "announced" as const,
    })),
    unknown,
    withoutDay: announced
      .filter(({ artist: { slug } }) => !days.get(slug)?.size && !elsewhere.has(slug))
      .map(({ artist }) => artist.name),
  };
}

/**
 * Reads the days from one capture. With the revision of the stored code it publishes them, without one it only
 * compares them.
 */
async function checkDays(
  db: PrismaClient,
  key: { sourceId: string; captureId: string },
  code: Code,
  revision: number | null,
) {
  const captured = await db.$transaction(
    (tx) =>
      readProgramCaptureEvidence(
        tx,
        { id: key.captureId, sourceId: key.sourceId },
        new Date().toISOString(),
      ),
    { timeout: PROGRAM_TRANSACTION_MS },
  );
  if (captured.status !== "verified")
    return { status: "failed" as const, reason: "the captured pages are not available" };
  const { binding } = await loadStoredRecipeDraft(databaseOf(db), {
    sourceId: key.sourceId,
    revision: captured.attempt.revision,
  });
  const input = programCaptureInput(binding, captured.captures, captured.chainProof);
  const reading = await readDays(code, binding, input);
  if ("status" in reading) return reading;
  return db.$transaction(
    async (tx) => {
      if (revision !== null) {
        // It has to be the first statement: only LOCK TABLE waits before the transaction gets its view of the data.
        await tx.$executeRaw`LOCK TABLE "LineupDayRecipe" IN SHARE MODE`;
        if ((await newest(tx, key.sourceId))?.revision !== revision)
          return { status: "held" as const, reason: "another revision is stored now" };
      }
      const edition = await lockLineupDayEdition(tx, { id: captured.attempt.editionId });
      const plan = planDays(edition, reading, binding.origin + binding.entryPath);
      if (plan.status !== "ready") return plan;
      const { page, startDate, endDate, entries, unknown, withoutDay } = plan;
      const changed = await writeLineupDays(
        tx,
        {
          edition,
          startDate,
          endDate,
          sourceUrl: page,
          observedAt: reading.observedAt,
          entries,
          actorLabel: RECIPE_WORKER_LABEL,
          sameObservation: true,
          evidence: {
            captureId: key.captureId,
            programSha256: sha256Text(code.program),
            verificationSha256: sha256Text(code.verification),
          },
        },
        revision === null,
      );
      const byDay: Record<string, number> = {};
      for (const date of entries.flatMap(({ dates }) => dates).sort())
        byDay[date] = (byDay[date] ?? 0) + 1;
      return {
        status: changed ? ("changed" as const) : ("unchanged" as const),
        page,
        changed,
        byDay,
        /** Names on the page that the published line-up does not have. */
        unknown: unknown.slice(0, 100),
        withoutDay: withoutDay.slice(0, 100),
        entries,
      };
    },
    { isolationLevel: "Serializable", timeout: 30_000 },
  );
}
type Check = Awaited<ReturnType<typeof checkDays>>;

const recordCheck = (
  db: Pick<Prisma.TransactionClient, "lineupDayRecipe">,
  key: { sourceId: string; revision: number },
  captureId: string,
  check: Check | Unread,
) => {
  const { status: outcome, ...detail } = check;
  if ("entries" in detail) delete (detail as { entries?: unknown }).entries;
  return db.lineupDayRecipe.update({
    where: { sourceId_revision: key },
    data: { checkedAt: new Date(), captureId, outcome, detail },
  });
};

const newest = (db: Pick<Prisma.TransactionClient, "lineupDayRecipe">, id: string) =>
  db.lineupDayRecipe.findFirst({ where: { sourceId: id }, orderBy: { revision: "desc" } });

/** After a source check: read the days from the pages of that check. It never fails the check itself. */
export async function refreshLineupDays(
  db: PrismaClient,
  { sourceId, attemptId }: { sourceId: string; attemptId: string },
) {
  const recipe = await newest(db, sourceId);
  if (!recipe?.program || !recipe.verification) return;
  const { program, verification, revision } = recipe;
  const capture = await db.importerRecipeCaptureRun.findUnique({
    where: { pinId: attemptId, sourceId },
    select: { id: true },
  });
  if (!capture) return;
  const check = await checkDays(
    db,
    { sourceId, captureId: capture.id },
    { program, verification },
    revision,
  ).catch((error: unknown): Unread => {
    console.error("lineup_days_failed", error instanceof Error ? error.name : "unknown");
    return { status: "failed", reason: "the check ended with an error" };
  });
  await recordCheck(db, { sourceId, revision }, capture.id, check);
}

async function newestCapture(db: PrismaClient, id: string) {
  const capture = await db.importerRecipeCaptureRun.findFirst({
    where: {
      sourceId: id,
      recordedBy: RECIPE_WORKER_LABEL,
      expiresAt: { gt: new Date() },
      bodies: { some: {} },
    },
    orderBy: { recordedAt: "desc" },
    select: { id: true },
  });
  if (!capture) throw new RecipeNotApplicableError("The source has no captured pages. Recheck it");
  return capture.id;
}

/** The state of one source with its code, or a list of all sources without it. */
export async function inspectLineupDays(
  db: PrismaClient,
  { sourceId }: z.infer<typeof inspectLineupDaysInput>,
  actorId: string,
) {
  await requireRecipeAdministrator(databaseOf(db), actorId);
  if (sourceId) return { recipe: await newest(db, sourceId) };
  const recipes = await db.lineupDayRecipe.findMany({
    distinct: ["sourceId"],
    orderBy: [{ sourceId: "asc" }, { revision: "desc" }],
    omit: { verification: true, captureId: true },
    include: { source: { select: { festivalSlug: true, editionYear: true } } },
  });
  return {
    recipes: recipes.map(({ program, ...recipe }) => ({ ...recipe, enabled: program !== null })),
  };
}

/** Runs new code on the newest captured pages. It changes nothing. */
export async function previewLineupDays(
  db: PrismaClient,
  { sourceId, program, verification }: z.infer<typeof previewLineupDaysInput>,
  actorId: string,
) {
  await requireRecipeAdministrator(databaseOf(db), actorId);
  const captureId = await newestCapture(db, sourceId);
  return checkDays(db, { sourceId, captureId }, { program, verification }, null);
}

/** Stores new code after it has read the newest captured pages, and publishes what it found. */
export async function storeLineupDays(
  db: PrismaClient,
  { sourceId, expectedRevision, code, reason }: z.infer<typeof storeLineupDaysInput>,
  actorId: string,
) {
  await requireRecipeAdministrator(databaseOf(db), actorId);
  const captureId = code && (await newestCapture(db, sourceId));
  const key = captureId ? { sourceId, captureId } : null;
  if (code && key) {
    const preview = await checkDays(db, key, code, null);
    if (preview.status === "failed" || preview.status === "held") return preview;
  }
  const revision = expectedRevision + 1;
  await db.$transaction(async (tx) => {
    await lockRecipeReviewAdministrator(tx, actorId);
    await tx.$queryRaw`SELECT id FROM "FestivalSource" WHERE id = ${sourceId} FOR UPDATE`;
    if (!(await tx.festivalSource.count({ where: { id: sourceId } })))
      throw new RecipeNotApplicableError("No source has this ID");
    if (((await newest(tx, sourceId))?.revision ?? 0) !== expectedRevision)
      throw new RecipeSelectionConflictError("Another revision is stored now");
    await tx.lineupDayRecipe.create({
      data: { sourceId, revision, ...code, reason, createdById: actorId },
    });
    await tx.adminAuditEntry.create({
      data: {
        actorId,
        actorLabel: "administrator",
        action: "importer.lineup-days.stored",
        resourceKey: sourceId,
        metadata: {
          revision,
          reason,
          ...(code && {
            programSha256: sha256Text(code.program),
            verificationSha256: sha256Text(code.verification),
          }),
        },
      },
    });
  });
  if (!code || !key) return { status: "off" as const, revision };
  const check = await checkDays(db, key, code, revision);
  await recordCheck(db, { sourceId, revision }, key.captureId, check);
  return { ...check, revision };
}
