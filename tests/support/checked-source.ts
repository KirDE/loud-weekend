import type { PrismaClient } from "@prisma/client";

const step = { format: "html", edition: { kind: "html", selector: "h1" }, fields: {} };
const lineup = { kind: "html", selector: ".artist" };
const access = { kind: "link", from: "page", selector: "#tickets", targetPath: "/tickets" };
/** Reads the line-up from the registered page and requires its ticket page. */
export const linkedPagesRecipe = {
  version: 1,
  recipeId: "linked-pages",
  revision: 1,
  steps: [
    { ...step, id: "page", access: { kind: "entry" }, fields: { lineup } },
    { ...step, id: "tickets", access },
  ],
};

/** A source of a current edition with this recipe as its first selection. */
export async function createCheckedSource(db: PrismaClient, slug: string) {
  const origin = `https://${slug}.example.test`;
  const url = `${origin}/`;
  const { id: actorId } = await db.user.create({
    data: { email: `${slug}@example.test`, role: "ADMIN" },
  });
  const { id: festivalId } = await db.festival.create({
    data: {
      slug,
      name: "Checked festival",
      country: "Germany",
      countryCode: "DE",
      genres: [],
      officialUrl: url,
    },
  });
  const { id: editionId } = await db.festivalEdition.create({
    data: {
      festivalId,
      year: 2027,
      status: "TBA",
      completeness: "TBA",
      recordState: "CURRENT",
      ticketStatus: "UNKNOWN",
      sourceUpdatedAt: new Date(0),
    },
  });
  const source = {
    festivalId,
    festivalSlug: slug,
    editionId,
    editionYear: 2027,
    url,
    strategies: ["official_markup"],
    parserKey: "official_markup",
    refreshPolicy: "daily",
    cadenceSeconds: 86400,
    enabled: true,
    configurationBackfilledAt: new Date(),
    nextRunAt: new Date(0),
  };
  const { id: sourceId } = await db.festivalSource.create({ data: source });
  const binding = {
    version: 1,
    bindingId: "linked-pages",
    revision: 1,
    origin,
    entryPath: "/",
    documentPaths: ["/", "/tickets"],
    editionYear: 2027,
    lineupPage: "full",
  };
  await db.importerRecipeDraft.create({
    data: { sourceId, editionId, revision: 1, binding, recipe: linkedPagesRecipe },
  });
  /** Selects a stored revision and writes the audit entry of `select`. */
  const select = async (
    generation: number,
    from: number | null,
    revision: number,
    createdAt = new Date(Date.UTC(2026, 0, generation)),
  ) => {
    const selected = { revision, generation };
    await db.importerRecipeActivation.upsert({
      where: { sourceId },
      create: { sourceId, ...selected },
      update: selected,
    });
    await db.adminAuditEntry.create({
      data: {
        action: "importer.recipe.selection.changed",
        actorId,
        actorLabel: "importer-recipe-operator",
        resourceKey: sourceId,
        beforeValue: { revision: from, generation: generation - 1 },
        afterValue: selected,
        metadata: { reason: `Fixture selection ${generation}` },
        createdAt,
      },
    });
  };
  await select(1, null, 1);
  return { source, sourceId, editionId, actorId, origin, binding, select };
}
