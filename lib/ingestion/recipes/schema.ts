import { publicOrigin, publicPagePin, publicLogoPin } from "../public-page-route.mjs";
import { PROGRAM_DECLARATIONS } from "../program-budgets.ts";
import { z } from "zod";
import { registeredFollowRoute } from "../registered-follow-route.mjs";
import { inventoryPage } from "./inventory-document.ts";
import {
  EXTENDED_PROGRAM_CPU_MS,
  isRecipeProgramSource,
  MAX_SEQUENCE_PAGES,
  RECIPE_PROGRAM_ENGINE,
} from "../recipe-program/protocol.ts";

export const recipeRevision = z.int().positive().max(2147483647);

export const MAX_DOCUMENTS = 4;
export const MAX_FIELD_VALUES = 150;
const MAX_ORIGIN_LENGTH = 255;
export const MAX_DOCUMENT_PATH_LENGTH = 200;
export const MAX_DOCUMENT_URL_LENGTH = MAX_ORIGIN_LENGTH + MAX_DOCUMENT_PATH_LENGTH;

// Binding selectors deliberately exclude pseudo-selectors and wildcards.
const simple = "[a-z][a-z0-9-]*|[.#][a-zA-Z_][a-zA-Z0-9_-]*";
const selector = z
  .string()
  .max(120)
  .regex(new RegExp(`^(?:${simple})(?: > (?:${simple})){0,3}$`));
const id = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const path = z
  .string()
  .max(MAX_DOCUMENT_PATH_LENGTH)
  .regex(/^\/(?:[A-Za-z0-9_~-][A-Za-z0-9._~-]*(?:\/|$))*$/);
const origin = z.string().max(MAX_ORIGIN_LENGTH).refine(publicOrigin);

const editionPathPrefix = z
  .string()
  .max(120)
  .regex(/^(?:\/[a-z0-9][a-z0-9-]*)*\/(?:[a-z0-9][a-z0-9-]*)?\{year\}-$/u)
  .refine((value) => value !== "/{year}-");
const programHtmlRole = id.refine((value) => value !== "entry");
// Only exact public GET documents. A reviewed numeric product/category query is part of the URL.
const ticketRoute = z
  .string()
  .max(MAX_DOCUMENT_URL_LENGTH)
  .refine((value) => {
    const url = URL.parse(value);
    return (
      !!url &&
      origin.safeParse(url.origin).success &&
      path.safeParse(url.pathname).success &&
      (!url.search || /^\?[a-zA-Z][a-zA-Z0-9_-]{0,31}=\d{1,32}$/u.test(url.search)) &&
      value === url.origin + url.pathname + url.search
    );
  });
const ticketSupplement = z.strictObject({
  role: programHtmlRole,
  url: ticketRoute,
  format: z.enum(["html", "json"]),
  purchaseUrl: ticketRoute,
  primary: z.strictObject({ role: programHtmlRole, targetPath: path }).optional(),
});
const programHtmlChild = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("pinnedLink"),
    role: programHtmlRole,
    selector,
    scope: selector.optional(),
    targetPath: path.refine((value) => value !== "/"),
  }),
  z.strictObject({
    kind: z.literal("firstEditionLink"),
    role: programHtmlRole,
    selector,
    scope: z.strictObject({
      selector,
      heading: selector,
      text: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .regex(/^[^\p{Cc}<>]+$/u),
    }),
    pathPrefixes: z
      .array(editionPathPrefix)
      .min(1)
      .max(2)
      .refine((prefixes) => new Set(prefixes).size === prefixes.length),
  }),
]);
// A declaration is part of the immutable binding, including the original 1 MiB value.
export const programByteDeclaration = z.literal(PROGRAM_DECLARATIONS);
export const requiredHtmlSchema = z.strictObject({
  kind: z.literal("requiredDocument"),
  role: programHtmlRole,
  targetPath: path.refine((value) => value !== "/"),
  maxBytes: programByteDeclaration.optional(),
});
const followLink = z.strictObject({
  kind: z.literal("followLink"),
  role: programHtmlRole,
  followLinkPattern: z.string(),
});
const selectedLink = z.strictObject({
  kind: z.literal("selectedLink"),
  role: programHtmlRole,
  selector,
  scope: selector.optional(),
  pathPrefix: path.refine((value) => value !== "/" && value.endsWith("/")),
  discovery: z.string().refine(isRecipeProgramSource),
});
const programHtmlChain = z.strictObject({
  first: programHtmlChild.options[0],
  second: z.strictObject({
    role: programHtmlRole,
    selector,
    scope: selector.optional(),
    pathPrefix: path.refine((value) => value !== "/" && value.endsWith("/")),
    discovery: z.string().refine(isRecipeProgramSource),
  }),
});
const programHtmlChildren = z.union([
  z
    .tuple([programHtmlChild, programHtmlChild])
    .refine(([first, second]) => first.kind !== second.kind && first.role !== second.role),
  z.tuple([requiredHtmlSchema]),
  z.tuple([followLink]),
  z.tuple([
    programHtmlChild.options[0]
      .extend({ acceptSlashlessLink: z.literal(true).optional() })
      .refine(
        ({ targetPath, acceptSlashlessLink }) => !acceptSlashlessLink || targetPath.endsWith("/"),
      ),
  ]),
  z.tuple([selectedLink]),
]);

const pageSequence = z.strictObject({
  maxPages: z.int().min(2).max(MAX_SEQUENCE_PAGES),
  discovery: z.string().refine(isRecipeProgramSource),
  routes: z
    .array(
      z.union([
        z.strictObject({ path, format: z.enum(["html", "json"]) }),
        z.strictObject({ url: z.string().refine(publicPagePin), format: z.enum(["html", "json"]) }),
        inventoryPage,
        z.strictObject({
          url: z.string().refine(publicLogoPin),
          format: z.literal("json"),
          logo: z.strictObject({
            parentPath: path,
            selector,
            sha256: z.string().regex(/^[0-9a-f]{64}$/u),
            contentType: z.literal("image/png"),
          }),
        }),
        z.strictObject({
          prefix: path.refine((value) => value.endsWith("/")),
          selector,
          // A module script whose build renames it. Absent for ordinary linked pages.
          format: z.literal("text").optional(),
        }),
      ]),
    )
    .min(1)
    .max(16)
    .refine((routes) => routes.filter((route) => "logo" in route).length <= 1),
});

export const recipeBinding = z
  .strictObject({
    version: z.literal(1),
    bindingId: id,
    revision: recipeRevision,
    editionYear: z.number().int().min(2000).max(2100),
    origin,
    entryPath: path,
    documentPaths: z.array(path).min(1).max(MAX_DOCUMENTS),
    entryFetchPath: path.optional(),
    registeredFetchUrl: z.literal(true).optional(),
    entryMaxBytes: programByteDeclaration.optional(),
    programCpuMs: z.literal(EXTENDED_PROGRAM_CPU_MS).optional(),
    linkedText: z.strictObject({ documentPath: path, selector }).optional(),
    linkedHtml: z.strictObject({ children: programHtmlChildren }).optional(),
    linkedHtmlChain: programHtmlChain.optional(),
    ticketSupplement: ticketSupplement.optional(),
    pageSequence: pageSequence.optional(),
    // Absent means unknown: nobody has compared the pages with the official bill.
    lineupPage: z.enum(["full", "excerpt"]).optional(),
  })
  .refine(
    (binding) =>
      new Set(binding.documentPaths).size === binding.documentPaths.length &&
      binding.documentPaths.includes(binding.entryPath) &&
      (binding.entryMaxBytes === undefined || binding.documentPaths.length === 1) &&
      (!binding.registeredFetchUrl || (binding.entryFetchPath && !binding.entryMaxBytes)) &&
      (binding.entryFetchPath === undefined ||
        (binding.documentPaths.length === 1 && binding.entryFetchPath !== binding.entryPath)) &&
      (!binding.linkedText ||
        (binding.entryFetchPath === undefined &&
          binding.documentPaths.length === 2 &&
          binding.linkedText.documentPath !== binding.entryPath &&
          binding.documentPaths.includes(binding.linkedText.documentPath) &&
          /\.m?js$/.test(binding.linkedText.documentPath))),
  )
  .refine((binding) => {
    if (binding.pageSequence) {
      const { routes } = binding.pageSequence;
      const sellers = routes.filter((route) => "inventory" in route);
      if (sellers.length > 1) return false;
      const seller = sellers[0]?.inventory.source;
      if (seller && "editionYear" in seller && seller.editionYear !== binding.editionYear)
        return false;
      const fixed = routes.flatMap((route) =>
        "path" in route ? [binding.origin + route.path] : "url" in route ? [route.url] : [],
      );
      return (
        binding.documentPaths.length === 1 &&
        !binding.entryMaxBytes &&
        !binding.registeredFetchUrl &&
        !binding.linkedText &&
        !binding.linkedHtml &&
        !binding.linkedHtmlChain &&
        !binding.ticketSupplement &&
        (!binding.entryFetchPath || !fixed.includes(binding.origin + binding.entryFetchPath)) &&
        new Set([binding.origin + binding.entryPath, ...fixed]).size === fixed.length + 1
      );
    }
    if (binding.ticketSupplement) {
      const { role, url, primary } = binding.ticketSupplement;
      const paths = new Set([binding.entryPath, binding.entryFetchPath]);
      return (
        binding.documentPaths.length === 1 &&
        !binding.entryMaxBytes &&
        !binding.linkedHtml &&
        !binding.linkedHtmlChain &&
        !binding.linkedText &&
        (!primary || (primary.role !== role && !paths.has(primary.targetPath))) &&
        ![...paths, primary?.targetPath].some((item) => item && binding.origin + item === url)
      );
    }
    if (binding.linkedHtmlChain) {
      const { first, second } = binding.linkedHtmlChain;
      return (
        !binding.linkedText &&
        !binding.linkedHtml &&
        !binding.entryFetchPath &&
        !binding.entryMaxBytes &&
        first.role !== second.role &&
        binding.documentPaths.length === 2 &&
        first.targetPath !== binding.entryPath &&
        binding.documentPaths.includes(first.targetPath)
      );
    }
    if (!binding.linkedHtml) return true;
    const [child] = binding.linkedHtml.children;
    if (
      child.kind === "selectedLink" ||
      (child.kind === "pinnedLink" &&
        binding.linkedHtml.children.length === 1 &&
        binding.entryFetchPath)
    )
      return (
        !binding.linkedText &&
        !binding.registeredFetchUrl &&
        !binding.entryMaxBytes &&
        binding.documentPaths.length === 1 &&
        (child.kind === "selectedLink"
          ? !binding.entryFetchPath
          : child.targetPath !== binding.entryPath && child.targetPath !== binding.entryFetchPath)
      );
    if (child.kind === "followLink")
      return (
        !binding.linkedText &&
        !binding.entryFetchPath &&
        !binding.entryMaxBytes &&
        binding.documentPaths.length === 1 &&
        !!registeredFollowRoute(child.followLinkPattern, binding.editionYear)
      );
    const pinned = binding.linkedHtml.children.find(
      (child) => child.kind === "pinnedLink" || child.kind === "requiredDocument",
    );
    return (
      !binding.linkedText &&
      !binding.entryFetchPath &&
      pinned !== undefined &&
      binding.documentPaths.length === 2 &&
      pinned.targetPath !== binding.entryPath &&
      binding.documentPaths.includes(pinned.targetPath)
    );
  });

/** Return the immutable HTML declaration for the exact URL. All programs share the same page budget. */
export function programDocumentMaxBytes(binding: RecipeBinding, url: unknown) {
  const child = requiredProgramHtmlChild(binding);
  if (child && url === binding.origin + child.targetPath) return child.maxBytes;
  return url === binding.origin + binding.entryPath ? binding.entryMaxBytes : undefined;
}

/** A script reader replaces the legacy follow pattern, which the source keeps for rollback. */
export function readsModuleScript({ linkedText, pageSequence }: RecipeBinding) {
  return (
    linkedText !== undefined ||
    !!pageSequence?.routes.some((route) => "prefix" in route && route.format === "text")
  );
}

export function requiredProgramHtmlChild(binding: RecipeBinding) {
  const child = binding.linkedHtml?.children[0];
  return child?.kind === "requiredDocument" ? child : undefined;
}

export const recipeProgram = z
  .strictObject({
    version: z.literal(2),
    recipeId: id,
    revision: recipeRevision,
    engine: z.literal(RECIPE_PROGRAM_ENGINE),
    source: z
      .string()
      .refine(
        isRecipeProgramSource,
        "Parser program must be nonempty UTF-8 without NUL and within the program size limit",
      ),
    verification: z.string().refine(isRecipeProgramSource).optional(),
    verificationExecution: z.literal("perDocument").optional(),
  })
  .refine(
    ({ verification, verificationExecution }) => !verificationExecution || Boolean(verification),
  );

export type RecipeBinding = z.infer<typeof recipeBinding>;

export function recipeEntryFetchUrl({ origin, entryPath, entryFetchPath }: RecipeBinding) {
  return origin + (entryFetchPath ?? entryPath);
}

export function followProgramHtmlChild(binding: RecipeBinding) {
  const child = binding.linkedHtml?.children[0];
  return child?.kind === "followLink" ? child : undefined;
}

export function optionalProgramHtml(binding: RecipeBinding) {
  const children = binding.linkedHtml?.children;
  return children && children[0].kind !== "requiredDocument" && children[0].kind !== "followLink"
    ? children
    : undefined;
}

export function selectedProgramLink(binding: RecipeBinding) {
  const child = binding.linkedHtml?.children[0];
  return child?.kind === "selectedLink" ? child : undefined;
}

export class RecipeTargetError extends Error {}
