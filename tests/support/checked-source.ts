import type { PrismaClient } from "@prisma/client";

/** A source of a current edition without a recipe. */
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
    strategies: ["manual_review"],
    parserKey: "manual_review",
    refreshPolicy: "daily",
    cadenceSeconds: 86400,
    enabled: true,
    configurationBackfilledAt: new Date(),
    nextRunAt: new Date(0),
  };
  const { id: sourceId } = await db.festivalSource.create({ data: source });
  /** Points to a stored revision and writes the audit entry of a selection, but no approval of a program. */
  const select = async (generation: number, from: number | null, revision: number) => {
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
      },
    });
  };
  return { source, sourceId, editionId, actorId, origin, select };
}
