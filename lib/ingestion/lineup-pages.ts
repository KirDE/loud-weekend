import type { Prisma, PrismaClient } from "@prisma/client";
import type { RecipeBinding } from "./recipes/schema.ts";

const selectedRecipeStates = (page: NonNullable<RecipeBinding["lineupPage"]>) =>
  ({
    enabled: true,
    recipeActivation: {
      is: { draft: { is: { binding: { path: ["lineupPage"], equals: page } } } },
    },
  }) satisfies Prisma.FestivalSourceWhereInput;

/** What the selected recipes state about their line-up pages. No statement counts as unknown. */
export async function lineupPageDiagnostics(db: PrismaClient) {
  const [sources, full, excerpts] = await Promise.all([
    db.festivalSource.count({ where: { enabled: true } }),
    db.festivalSource.count({ where: selectedRecipeStates("full") }),
    db.festivalSource.findMany({
      where: selectedRecipeStates("excerpt"),
      select: { id: true, festivalSlug: true, editionYear: true, url: true },
      orderBy: [{ festivalSlug: "asc" }, { url: "asc" }],
    }),
  ]);
  return { full, unknown: sources - full - excerpts.length, excerpts };
}

export type LineupPageDiagnostics = Awaited<ReturnType<typeof lineupPageDiagnostics>>;
