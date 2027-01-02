import type { PrismaClient } from "@prisma/client";
import { RECIPE_PROGRAM_ENGINE } from "../../lib/ingestion/recipe-program/runner.ts";
import {
  recordRecipeSourceAuthority,
  validateStoredRecipeDraft,
} from "../../lib/ingestion/recipes/drafts.ts";
import { recipeSourceAuthorityKey } from "../../lib/ingestion/recipes/source-authority.ts";
import { registerOnce, selectProgram } from "./program-selection.ts";
import { databaseOf } from "../../lib/database.ts";

/** A page that the program below recognises as last year's edition. */
export const quietArchivePage = "<html><head></head><body><h1>Review 2026</h1></body></html>";

/** Select a program that only watches the registered page and may never publish a fact. */
export async function selectArchiveProgram(
  db: PrismaClient,
  scope: { sourceId: string; editionId: string; actorId: string },
  revision = 1,
) {
  const source = await db.festivalSource.findUniqueOrThrow({ where: { id: scope.sourceId } });
  const { origin, pathname } = new URL(source.url);
  const draft = validateStoredRecipeDraft(
    {
      version: 1,
      bindingId: "archive-fixture",
      revision: 1,
      editionYear: source.editionYear,
      origin,
      entryPath: pathname,
      documentPaths: [pathname],
    },
    {
      version: 2,
      recipeId: "archive-fixture",
      revision,
      engine: RECIPE_PROGRAM_ENGINE,
      source: `function parse({ documents: [doc] }) {
        return { candidate: {
          schemaVersion: 1, festivalSlug: ${JSON.stringify(source.festivalSlug)}, sourceUrl: doc.url,
          fetchedAt: doc.observedAt, evidence: [], observedEditionYears: [], warnings: [],
        } };
      }`,
    },
    revision,
  );
  await registerOnce(db, scope, draft);
  const { sourceSha256, pairSha256 } = recipeSourceAuthorityKey(source, revision, draft);
  const { id: authorityAuditId } = await recordRecipeSourceAuthority(databaseOf(db), {
    ...scope,
    revision,
    review: {
      version: 1,
      sourceSha256,
      pairSha256,
      legacyCommitSha: "0".repeat(40),
      inventoryEvidenceSha256: "0".repeat(64),
      transport: "directEntry",
      fields: [],
      effects: ["manualReview"],
    },
  });
  return selectProgram(db, scope, draft, quietArchivePage, {
    profile: "candidate",
    allowedFields: [],
    evidenceAuthority: { archiveOnly: true },
    authorityAuditId,
  });
}
