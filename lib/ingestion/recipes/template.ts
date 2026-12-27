import { z } from "zod";
import { namesCalendarDay } from "../next-edition-announcement.ts";
import {
  isRecipeProgramSource,
  MAX_RECIPE_PROGRAM_BYTES,
  RECIPE_PROGRAM_ENGINE,
} from "../recipe-program/protocol.ts";
import { validateStoredRecipeDraft } from "./drafts.ts";
import {
  recipeBinding,
  recipeProgram,
  recipeRevision,
  RecipeTargetError,
  requiredHtmlSchema,
} from "./schema.ts";

// A draft uses the template ID as its binding and recipe ID.
const { bindingId: id, entryPath: path } = recipeBinding.shape;
const program = z.string().refine(isRecipeProgramSource);
// A URL, a host name such as shop.example.org or an IPv4 address.
const address = /[/\\]{2}|:[/\\]|[\p{L}\d-]\.\p{L}{2}|(?:\d+\.){3}\d/u;
// Short visible text, never an address.
const label = z
  .string()
  .max(100)
  .regex(/^[^\p{C}<>]+$/u)
  .refine((value) => value === value.trim() && !address.test(value));
const values = { path, label, labels: z.array(label).min(1).max(20) };
// A plain identifier. It can never be __proto__.
const name = z.string().regex(/^[a-z][A-Za-z0-9]{0,39}$/);
const parameter = z.strictObject({
  name,
  type: z.enum(["path", "label", "labels"]),
  description: label,
  default: z.union([z.string(), z.array(z.string())]).optional(),
});
type Parameter = z.infer<typeof parameter>;

const templateDefinition = z
  .strictObject({
    engine: z.literal(RECIPE_PROGRAM_ENGINE),
    source: program,
    verification: program,
    verificationExecution: recipeProgram.shape.verificationExecution,
    /** The registered page is always read. `path` names the parameter with the path of one more page. */
    requiredPage: requiredHtmlSchema
      .omit({ kind: true, targetPath: true })
      .extend({ path: name })
      .optional(),
    parameters: z.array(parameter).max(10),
  })
  .refine(
    ({ source, verification, parameters, requiredPage }) =>
      source !== verification &&
      new Set(parameters.map((item) => item.name)).size === parameters.length &&
      (!requiredPage ||
        parameters.some((item) => item.name === requiredPage.path && item.type === "path")),
  );
type TemplateDefinition = z.infer<typeof templateDefinition>;

export const templateKey = { templateId: id, revision: recipeRevision };
export const templateUse = z.strictObject({
  ...templateKey,
  // Not a record: its parser drops a __proto__ key without an error.
  parameters: z.custom<Record<string, unknown>>(
    (value) => typeof value === "object" && value !== null && !Array.isArray(value),
  ),
});

const namesDate = (text: string) =>
  /(?<!\d)(?:(?:19|20)\d\d(?:\d{4})?|\d{1,2}(?:\s?[./]\s?|-)\d{1,2})(?!\d)/.test(text) ||
  namesCalendarDay(text);

function readValue({ name, type }: Parameter, input: unknown) {
  const parsed = values[type].safeParse(input);
  if (!parsed.success)
    throw new RecipeTargetError(`Template parameter ${name} needs a valid ${type} value`);
  if ([parsed.data].flat().some(namesDate))
    throw new RecipeTargetError(
      `Template parameter ${name} names a year or a date, which only the page can prove`,
    );
  return parsed.data;
}

export function readTemplateDefinition(input: unknown): TemplateDefinition {
  const parsed = templateDefinition.safeParse(input);
  if (!parsed.success)
    throw new RecipeTargetError(
      `A template needs the engine ${RECIPE_PROGRAM_ENGINE}, a parser, a separate verifier and valid parameters`,
    );
  for (const item of parsed.data.parameters)
    if (item.default !== undefined) readValue(item, item.default);
  return parsed.data;
}

/** Return every declared parameter in the order of the definition. */
export function resolveTemplateParameters(
  { parameters }: TemplateDefinition,
  input: Record<string, unknown>,
) {
  const given = new Map(Object.entries(input));
  const resolved = parameters.map((item) => {
    const value = given.has(item.name) ? given.get(item.name) : item.default;
    if (value === undefined)
      throw new RecipeTargetError(`Template parameter ${item.name} is missing`);
    given.delete(item.name);
    return [item.name, readValue(item, value)] as const;
  });
  if (given.size)
    throw new RecipeTargetError("The template does not declare every given parameter");
  return Object.fromEntries(resolved);
}

/**
 * Build a self-contained draft. Both programs get the values as one constant and stay otherwise unchanged.
 * The address, the edition and the festival come from the registered source, never from the caller.
 */
export function expandTemplate(
  templateId: string,
  definition: TemplateDefinition,
  parameters: ReturnType<typeof resolveTemplateParameters>,
  source: { url: string; editionYear: number; festivalSlug: string },
  draftRevision: number,
) {
  const { origin, pathname: entryPath } = new URL(source.url);
  const { engine, requiredPage, verificationExecution } = definition;
  const constant = { origin, festivalSlug: source.festivalSlug, parameters };
  const expand = (program: string) => {
    const expanded = `const TEMPLATE = ${JSON.stringify(constant)};\n${program}`;
    if (!isRecipeProgramSource(expanded))
      throw new RecipeTargetError(
        `An expanded template program exceeds ${MAX_RECIPE_PROGRAM_BYTES} bytes`,
      );
    return expanded;
  };
  const child = requiredPage && {
    kind: "requiredDocument",
    role: requiredPage.role,
    targetPath: parameters[requiredPage.path],
    ...(requiredPage.maxBytes && { maxBytes: requiredPage.maxBytes }),
  };
  const binding = {
    version: 1,
    bindingId: templateId,
    revision: draftRevision,
    editionYear: source.editionYear,
    origin,
    entryPath,
    documentPaths: child ? [entryPath, child.targetPath] : [entryPath],
    ...(child && { linkedHtml: { children: [child] } }),
  };
  const recipe = {
    version: 2,
    recipeId: templateId,
    revision: draftRevision,
    engine,
    source: expand(definition.source),
    verification: expand(definition.verification),
    ...(verificationExecution && { verificationExecution }),
  };
  try {
    return validateStoredRecipeDraft(binding, recipe, draftRevision);
  } catch (error) {
    // For example, the required page is the registered page itself.
    if (error instanceof z.ZodError)
      throw new RecipeTargetError("The template and its parameters do not fit the registered page");
    throw error;
  }
}
