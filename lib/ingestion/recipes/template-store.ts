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
import type { Database, DatabaseReader } from "../../database.ts";

type TemplateKey = { templateId: string; revision: number };
type TemplateDraft = {
  sourceId: string;
  editionId: string;
  draftRevision?: number;
  template: z.infer<typeof templateUse>;
};

async function findTemplate({ orm }: DatabaseReader, { templateId, revision }: TemplateKey) {
  const stored = await orm.public.ImporterRecipeTemplate.where({ templateId, revision }).first();
  return stored && { ...stored, sha256: jsonDigest(stored.definition as JsonValue) };
}

async function readTemplate(reader: DatabaseReader, key: TemplateKey) {
  const stored = await findTemplate(reader, key);
  if (!stored) throw new RecipeNotApplicableError("Template revision is missing");
  return stored;
}

/** Append one immutable revision. The same content again returns the stored revision. */
export async function registerRecipeTemplate(
  database: Database,
  { templateId, revision, ...input }: TemplateKey & { definition: unknown; reason: string },
  actorId: string,
) {
  const key = { templateId, revision };
  return database.transaction(
    async (tx) => {
      await requireRecipeAdministrator(tx, actorId);
      const definition = readTemplateDefinition(input.definition);
      const sha256 = jsonDigest(definition);
      const stored = await findTemplate(tx, key);
      if (stored && stored.sha256 !== sha256)
        throw new RecipeNotApplicableError("Template revision already has different content");
      if (stored) return { ...key, sha256, createdAt: stored.createdAt };
      const { AdminAuditEntry, ImporterRecipeTemplate } = tx.orm.public;
      const { createdAt } = await ImporterRecipeTemplate.select("createdAt").create({
        ...key,
        definition,
      });
      await AdminAuditEntry.create({
        actorId,
        actorLabel: "importer-recipe-operator",
        action: "importer.recipe.template.registered",
        resourceKey: templateId,
        afterValue: { revision, sha256 },
        metadata: { reason: input.reason },
      });
      return { ...key, sha256, createdAt };
    },
    { isolationLevel: "Serializable" },
  );
}

async function expand(
  database: Database,
  { sourceId, editionId, draftRevision, template }: TemplateDraft,
  actorId: string,
) {
  await requireRecipeAdministrator(database, actorId);
  if (!draftRevision) throw new RecipeTargetError("A template needs an explicit draft revision");
  const { templateId, revision } = template;
  const stored = await readTemplate(database, template);
  const source = await registeredSource(database, sourceId);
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
  database: Database,
  command: TemplateDraft,
  actorId: string,
) {
  const { source, draft, provenance } = await expand(database, command, actorId);
  return {
    ...draft,
    ...recipeSourceAuthorityKey(source, draft.revision, draft),
    template: provenance,
  };
}

/** Register the expanded pair as an ordinary draft. That step checks the source again. */
export async function registerTemplateDraft(
  database: Database,
  command: TemplateDraft,
  actorId: string,
) {
  const { draft, provenance } = await expand(database, command, actorId);
  const { sourceId, editionId, draftRevision } = command;
  return registerRecipeDraft(
    database,
    { sourceId, editionId, actorId, draftRevision, fromTemplate: provenance },
    draft.binding,
    draft.recipe,
  );
}

/** Read one revision and every draft that was registered from it. */
export async function inspectRecipeTemplate(database: Database, key: TemplateKey, actorId: string) {
  await requireRecipeAdministrator(database, actorId);
  const template = await readTemplate(database, key);
  const registrations = database.raw.sql`
    SELECT id FROM "AdminAuditEntry"
    WHERE action = 'importer.recipe.draft.registered'
      AND metadata #>> '{template,templateId}' = ${key.templateId}::text
      AND metadata #> '{template,revision}' = to_jsonb(${key.revision}::int)
  `;
  const ids = await database.query(registrations.returnsRow({ id: "pg/text@1" }).build());
  const audits = await database.orm.public.AdminAuditEntry.where((audit) =>
    audit.id.in(ids.map(({ id }) => id)),
  )
    .orderBy([(audit) => audit.createdAt.asc(), (audit) => audit.id.asc()])
    .select("id", "resourceKey", "afterValue", "metadata", "createdAt")
    .all();
  const drafts = audits.map(({ id, resourceKey, afterValue, metadata, createdAt }) => ({
    sourceId: resourceKey,
    auditId: id,
    createdAt,
    ...(afterValue as { revision: number; editionId: string; programSha256: string }),
    parameters: (metadata as { template: { parameters: { [key: string]: JsonValue } } }).template
      .parameters,
  }));
  return { ...template, drafts };
}
