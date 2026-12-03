import { isIP } from "node:net";
import { z } from "zod";
import { novarockLineupUrl, novarockTicketsUrl } from "../adapters/novarock.ts";

export const MAX_DOCUMENTS = 4;
export const MAX_DOCUMENT_BYTES = 512 * 1024;
export const MAX_FIELD_VALUES = 150;
const MAX_ORIGIN_LENGTH = 255;
const MAX_PATH_LENGTH = 200;
export const MAX_DOCUMENT_URL_LENGTH = MAX_ORIGIN_LENGTH + MAX_PATH_LENGTH;

// v1 deliberately has no pseudo-selectors, wildcards, regular expressions or script evaluation.
const simple = "[a-z][a-z0-9-]*|[.#][a-zA-Z_][a-zA-Z0-9_-]*";
const selector = z
  .string()
  .max(120)
  .regex(new RegExp(`^(?:${simple})(?: > (?:${simple})){0,3}$`));
// Scoped diagnostic readers need to walk real card trees without descendant selectors.
const scopedDiagnosticSelector = z
  .string()
  .max(120)
  .regex(new RegExp(`^(?:${simple})(?: > (?:${simple})){0,6}$`));
const jsonPath = z
  .array(
    z.union([
      z.string().regex(/^[A-Za-z@][A-Za-z0-9_@-]{0,63}$/),
      z.number().int().min(0).max(149),
    ]),
  )
  .max(8);
const id = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const path = z
  .string()
  .max(MAX_PATH_LENGTH)
  .regex(/^\/(?:[A-Za-z0-9_~-][A-Za-z0-9._~-]*(?:\/|$))*$/);
const origin = z
  .string()
  .max(MAX_ORIGIN_LENGTH)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        url.protocol === "https:" &&
        value === url.origin &&
        !url.port &&
        !isIP(url.hostname.replace(/^\[|\]$/g, "")) &&
        /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname) &&
        !/\.(?:local|localhost|internal|onion|lan|home|invalid)$/.test(url.hostname)
      );
    } catch {
      return false;
    }
  });

export const recipeBinding = z
  .strictObject({
    version: z.literal(1),
    bindingId: id,
    revision: z.number().int().positive().max(2147483647),
    editionYear: z.number().int().min(2000).max(2100),
    origin,
    entryPath: path,
    documentPaths: z.array(path).min(1).max(MAX_DOCUMENTS),
  })
  .refine(
    (binding) =>
      new Set(binding.documentPaths).size === binding.documentPaths.length &&
      binding.documentPaths.includes(binding.entryPath),
  );

const yearAffix = z
  .string()
  .max(80)
  .regex(/^[^\p{N}\p{C}]*$/u);
const htmlReader = z.strictObject({
  kind: z.literal("html"),
  selector: scopedDiagnosticSelector,
  attribute: z.literal("title").optional(),
  assetPins: z
    .array(z.strictObject({ caption: z.string().min(1).max(200), hrefPath: path, imagePath: path }))
    .min(1)
    .max(MAX_FIELD_VALUES)
    .refine((pins) => {
      const paths = pins.flatMap(({ hrefPath, imagePath }) => [hrefPath, imagePath]);
      return (
        new Set(pins.map(({ caption }) => caption)).size === pins.length &&
        new Set(paths).size === paths.length
      );
    })
    .optional(),
  // Match a whole, normalized heading using literal affixes, never arbitrary regex.
  yearAffixes: z
    .strictObject({
      before: yearAffix,
      after: yearAffix,
      // Allow selecting one explicitly named product among other product heading texts.
      selectUniqueMatch: z.literal(true).optional(),
    })
    .refine(({ before, after }) => Boolean((before + after).trim()))
    .optional(),
});
const valueReader = z.discriminatedUnion("kind", [
  htmlReader,
  z.strictObject({ kind: z.literal("json"), path: jsonPath }),
  z.strictObject({ kind: z.literal("jsonLd"), path: jsonPath }),
]);
const access = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("entry") }),
  z.strictObject({ kind: z.literal("link"), from: id, selector, targetPath: path }),
]);
const step = z.strictObject({
  id,
  access,
  format: z.enum(["html", "json"]),
  required: z.boolean().optional(),
  section: selector.optional(),
  edition: z.union([valueReader, z.strictObject({ kind: z.literal("novarock-edition-v1") })]),
  fields: z.strictObject({ lineup: valueReader.optional(), organizerName: valueReader.optional() }),
});

export const importerRecipe = z
  .strictObject({
    version: z.literal(1),
    recipeId: id,
    revision: z.number().int().positive().max(2147483647),
    steps: z.array(step).min(1).max(MAX_DOCUMENTS),
  })
  .superRefine(({ steps }, ctx) => {
    const prior = new Map<string, "html" | "json">();
    const fields = new Set<string>();
    for (const [index, item] of steps.entries()) {
      const validAccess =
        item.access.kind === "entry" ? index === 0 : prior.get(item.access.from) === "html";
      if (!validAccess || prior.has(item.id) || (index === 0 && item.required === false)) {
        ctx.addIssue({ code: "custom", path: ["steps", index], message: "Invalid document graph" });
      }
      prior.set(item.id, item.format);
      for (const [field, reader] of Object.entries(item.fields)) {
        if (!reader) continue;
        if (fields.has(field)) {
          ctx.addIssue({
            code: "custom",
            path: ["steps", index, "fields", field],
            message: "Duplicate field",
          });
        }
        fields.add(field);
      }
      const readers = [item.edition, ...Object.values(item.fields)];
      const titleReader = (reader: typeof item.edition | undefined) =>
        reader?.kind === "html" && reader.attribute === "title";
      const headingReader = (reader: typeof item.edition | undefined) =>
        reader?.kind === "html" && Boolean(reader.yearAffixes);
      if (
        readers.some(
          (reader) => reader?.kind === "html" && !selector.safeParse(reader.selector).success,
        ) &&
        !(item.section && headingReader(item.edition))
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index],
          message: "Long child chains require scoped offline heading evidence",
        });
      }
      if (
        readers.some((reader) => reader?.kind === "html" && reader.assetPins && !reader.attribute)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index],
          message: "Asset pins require a scoped lineup title reader",
        });
      }
      if (
        titleReader(item.edition) ||
        titleReader(item.fields.organizerName) ||
        headingReader(item.fields.lineup) ||
        headingReader(item.fields.organizerName) ||
        (!item.section && (titleReader(item.fields.lineup) || headingReader(item.edition)))
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index],
          message: "Extended evidence requires HTML section scope; title is lineup-only",
        });
      }
      if (
        item.section &&
        (item.format !== "html" || readers.some((reader) => reader && reader.kind !== "html"))
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index, "section"],
          message: "An edition section requires HTML readers",
        });
      }
      for (const reader of readers) {
        if (reader && (reader.kind === "json") !== (item.format === "json")) {
          ctx.addIssue({
            code: "custom",
            path: ["steps", index],
            message: "Reader and document format differ",
          });
        }
      }
    }
    if (!fields.size)
      ctx.addIssue({ code: "custom", path: ["steps"], message: "No output fields" });
  });

export type RecipeBinding = z.infer<typeof recipeBinding>;
export type ImporterRecipe = z.infer<typeof importerRecipe>;
export type RecipeStep = ImporterRecipe["steps"][number];

export class RecipeTargetError extends Error {}

export function validateRecipePair(bindingInput: unknown, recipeInput: unknown) {
  const binding = recipeBinding.parse(bindingInput);
  const recipe = importerRecipe.parse(recipeInput);
  const paths = new Set([binding.entryPath]);
  for (const { access } of recipe.steps) {
    if (access.kind !== "link") continue;
    if (!binding.documentPaths.includes(access.targetPath) || paths.has(access.targetPath)) {
      throw new RecipeTargetError("Recipe target is not a distinct authorized document");
    }
    paths.add(access.targetPath);
  }
  if (usesNovarockEditionReader(recipe)) {
    const [entry, ticket] = recipe.steps;
    if (
      binding.origin + binding.entryPath !== novarockLineupUrl ||
      binding.documentPaths.length !== 2 ||
      recipe.steps.length !== 2 ||
      entry.edition.kind !== "novarock-edition-v1" ||
      !entry.fields.lineup ||
      entry.fields.organizerName ||
      ticket.edition.kind !== "novarock-edition-v1" ||
      Object.values(ticket.fields).some(Boolean) ||
      ticket.required === false ||
      ticket.access.kind !== "link" ||
      ticket.access.from !== entry.id ||
      binding.origin + ticket.access.targetPath !== novarockTicketsUrl
    )
      throw new RecipeTargetError(
        "Fixed Nova Rock edition proof requires the official two-document lineup graph",
      );
  }
  return { binding, recipe };
}

export function usesNovarockEditionReader(recipe: ImporterRecipe) {
  return recipe.steps.some(({ edition }) => edition.kind === "novarock-edition-v1");
}
