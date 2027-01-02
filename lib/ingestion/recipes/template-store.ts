import { Prisma, type PrismaClient } from "@prisma/client";
import type { z } from "zod";
import {
  assertBoundSource,
  RecipeNotApplicableError,
  registeredSource,
  registerRecipeDraft,
  requireRecipeAdministrator,
} from "./drafts.ts";
import { jsonDigest, type JsonValue } from "./json-digest.ts";
import { RecipeTargetError } from "./schema.ts";
import { recipeSourceAuthorityKey } from "./source-authority.ts";
import {
  expandTemplate,
  readTemplateDefinition,
  resolveTemplateParameters,
  type templateUse,
} from "./template.ts";
import { within } from "../../transaction-bridge.ts";
import { databaseOf } from "../../database.ts";

type TemplateKey = { templateId: string; revision: number };
type TemplateDraft = {
  sourceId: string;
  editionId: string;
  draftRevision?: number;
  template: z.infer<typeof templateUse>;
};

async function findTemplate(
  db: Pick<Prisma.TransactionClient, "importerRecipeTemplate">,
  { templateId, revision }: TemplateKey,
) {
  const stored = await db.importerRecipeTemplate.findUnique({
    where: { templateId_revision: { templateId, revision } },
  });
  return stored && { ...stored, sha256: jsonDigest(stored.definition as JsonValue) };
}

async function readTemplate(db: Pick<PrismaClient, "importerRecipeTemplate">, key: TemplateKey) {
  const stored = await findTemplate(db, key);
  if (!stored) throw new RecipeNotApplicableError("Template revision is missing");
  return stored;
}

/** Append one immutable revision. The same content again returns the stored revision. */
export async function registerRecipeTemplate(
  db: PrismaClient,
  { templateId, revision, ...input }: TemplateKey & { definition: unknown; reason: string },
  actorId: string,
) {
  const key = { templateId, revision };
  return db.$transaction(
    async (tx) => {
      await requireRecipeAdministrator(await within(tx), actorId);
      const definition = readTemplateDefinition(input.definition);
      const sha256 = jsonDigest(definition);
      const stored = await findTemplate(tx, key);
      if (stored && stored.sha256 !== sha256)
        throw new RecipeNotApplicableError("Template revision already has different content");
      if (stored) return { ...key, sha256, createdAt: stored.createdAt };
      const { createdAt } = await tx.importerRecipeTemplate.create({
        data: { ...key, definition },
        select: { createdAt: true },
      });
      await tx.adminAuditEntry.create({
        data: {
          actorId,
          actorLabel: "importer-recipe-operator",
          action: "importer.recipe.template.registered",
          resourceKey: templateId,
          afterValue: { revision, sha256 },
          metadata: { reason: input.reason },
        },
      });
      return { ...key, sha256, createdAt };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

async function expand(
  db: PrismaClient,
  { sourceId, editionId, draftRevision, template }: TemplateDraft,
  actorId: string,
) {
  await requireRecipeAdministrator(databaseOf(db), actorId);
  if (!draftRevision) throw new RecipeTargetError("A template needs an explicit draft revision");
  const { templateId, revision } = template;
  const stored = await readTemplate(db, template);
  const source = await registeredSource(databaseOf(db), sourceId);
  if (!source) throw new RecipeNotApplicableError("Source is missing");
  const definition = readTemplateDefinition(stored.definition);
  const parameters = resolveTemplateParameters(definition, template.parameters);
  const draft = expandTemplate(templateId, definition, parameters, source, draftRevision);
  assertBoundSource(source, draft.binding, editionId);
  return {
    source,
    draft,
    provenance: { templateId, revision, sha256: stored.sha256, parameters },
  };
}

/** Show the complete draft and the digests that its later review needs. This stores nothing. */
export async function expandRecipeTemplate(
  db: PrismaClient,
  command: TemplateDraft,
  actorId: string,
) {
  const { source, draft, provenance } = await expand(db, command, actorId);
  return {
    ...draft,
    ...recipeSourceAuthorityKey(source, draft.revision, draft),
    template: provenance,
  };
}

/** Register the expanded pair as an ordinary draft. That step checks the source again. */
export async function registerTemplateDraft(
  db: PrismaClient,
  command: TemplateDraft,
  actorId: string,
) {
  const { draft, provenance } = await expand(db, command, actorId);
  const { sourceId, editionId, draftRevision } = command;
  return registerRecipeDraft(
    databaseOf(db),
    { sourceId, editionId, actorId, draftRevision, fromTemplate: provenance },
    draft.binding,
    draft.recipe,
  );
}

/** Read one revision and every draft that was registered from it. */
export async function inspectRecipeTemplate(db: PrismaClient, key: TemplateKey, actorId: string) {
  await requireRecipeAdministrator(databaseOf(db), actorId);
  const template = await readTemplate(db, key);
  const audits = await db.adminAuditEntry.findMany({
    where: {
      action: "importer.recipe.draft.registered",
      AND: [
        { metadata: { path: ["template", "templateId"], equals: key.templateId } },
        { metadata: { path: ["template", "revision"], equals: key.revision } },
      ],
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, resourceKey: true, afterValue: true, metadata: true, createdAt: true },
  });
  const drafts = audits.map(({ id, resourceKey, afterValue, metadata, createdAt }) => ({
    sourceId: resourceKey,
    auditId: id,
    createdAt,
    ...(afterValue as { revision: number; editionId: string; programSha256: string }),
    parameters: (metadata as { template: { parameters: Prisma.JsonObject } }).template.parameters,
  }));
  return { ...template, drafts };
}
