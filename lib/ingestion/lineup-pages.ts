import type { Database } from "../database.ts";
import type { RecipeBinding } from "./recipes/schema.ts";

/** What the selected recipes state about their line-up pages. No statement counts as unknown. */
export async function lineupPageDiagnostics({ orm, raw }: Database) {
  const enabled = orm.public.FestivalSource.where({ enabled: true });
  const stating = (page: NonNullable<RecipeBinding["lineupPage"]>) =>
    enabled.where((source) =>
      source.recipeActivation.some((selection) =>
        selection.draft.some(({ binding }) =>
          raw.sql`${binding}->>'lineupPage' = ${page}`.returns("pg/bool@1"),
        ),
      ),
    );
  const [sources, full, excerpts] = await Promise.all([
    enabled.aggregate((rows) => ({ count: rows.count() })),
    stating("full").aggregate((rows) => ({ count: rows.count() })),
    stating("excerpt")
      .orderBy([(source) => source.festivalSlug.asc(), (source) => source.url.asc()])
      .select("id", "festivalSlug", "editionYear", "url")
      .all(),
  ]);
  return { full: full.count, unknown: sources.count - full.count - excerpts.length, excerpts };
}

export type LineupPageDiagnostics = Awaited<ReturnType<typeof lineupPageDiagnostics>>;
