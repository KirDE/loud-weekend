import { Prisma } from "@prisma/client";
import { and, or } from "@prisma/orm-postgres/orm-client";
import type { DatabaseReader, Fields } from "../database.ts";

/**
 * The evidence field of a new edition that waits for its first observation. Public pages show a tracking
 * edition only with "edition" evidence, so this edition stays hidden while the importer can already use it.
 */
export const hiddenEditionField = "onboarding";

export const hiddenEditionWhere = {
  recordState: "TRACKING",
  provenance: { some: { field: hiddenEditionField } },
} satisfies Prisma.FestivalEditionWhereInput;

/** The same rule for Prisma 8. */
export const isHiddenEdition = (edition: Fields<"FestivalEdition">) =>
  and(edition.recordState.eq("TRACKING"), edition.provenance.some({ field: hiddenEditionField }));

/**
 * The editions that a selected recipe may read and publish: the current ones and hidden new ones.
 * The database guards of large and declared pages repeat this rule (migration importer_hidden_edition_pages).
 */
export const importedEditionWhere = {
  OR: [{ recordState: "CURRENT" }, hiddenEditionWhere],
} satisfies Prisma.FestivalEditionWhereInput;

/** The same rule for Prisma 8. */
export const isImportedEdition = (edition: Fields<"FestivalEdition">) =>
  or(edition.recordState.eq("CURRENT"), isHiddenEdition(edition));

/** The same rule for raw queries. The argument is the alias of "FestivalEdition". */
export const importedEditionText = (edition: string) =>
  `(${edition}."recordState" = 'CURRENT' OR ${edition}."recordState" = 'TRACKING'
    AND EXISTS (SELECT 1 FROM "EditionProvenance" evidence
      WHERE evidence."editionId" = ${edition}.id AND evidence.field = '${hiddenEditionField}'))`;
export const importedEditionSql = (alias: string) => Prisma.raw(importedEditionText(alias));

/** The first published observation makes a hidden edition the current one, together with its facts. */
export async function openHiddenEdition(tx: DatabaseReader, id: string) {
  const { EditionProvenance, FestivalEdition } = tx.orm.public;
  const evidence = await EditionProvenance.where({ editionId: id, field: hiddenEditionField })
    .select("id")
    .first();
  if (!evidence) return;
  await FestivalEdition.where({ id }).updateAll({ recordState: "CURRENT" });
  await EditionProvenance.where({ id: evidence.id }).updateAll({ field: "edition" });
}
