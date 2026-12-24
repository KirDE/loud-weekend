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
export const MAX_DOCUMENT_BYTES = 512 * 1024;
export const MAX_DECLARED_DOCUMENT_BYTES = 1024 * 1024;
const MAX_DECLARED_EMBEDDED_ARCHIVE_BYTES = 768 * 1024;
export const MAX_FIELD_VALUES = 150;
const MAX_ORIGIN_LENGTH = 255;
export const MAX_DOCUMENT_PATH_LENGTH = 200;
export const MAX_DOCUMENT_URL_LENGTH = MAX_ORIGIN_LENGTH + MAX_DOCUMENT_PATH_LENGTH;

// v1 deliberately has no pseudo-selectors, wildcards, regular expressions or script evaluation.
const simple = "[a-z][a-z0-9-]*|[.#][a-zA-Z_][a-zA-Z0-9_-]*";
const selector = z
  .string()
  .max(120)
  .regex(new RegExp(`^(?:${simple})(?: > (?:${simple})){0,3}$`));
const jsonProperty = z.string().regex(/^[A-Za-z@][A-Za-z0-9_@-]{0,63}$/);
const jsonPath = z.array(z.union([jsonProperty, z.number().int().min(0).max(149)])).max(8);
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

const yearAffix = z
  .string()
  .max(80)
  .regex(/^[^\p{N}\p{C}]*$/u);
const yearAffixes = z
  .strictObject({ before: yearAffix, after: yearAffix })
  .refine(({ before, after }) => Boolean((before + after).trim()));
const dataAttribute = z.string().regex(/^data-[a-z][a-z0-9-]{0,40}$/);
const htmlReader = z.strictObject({
  kind: z.literal("html"),
  selector,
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
  cardProof: z
    .strictObject({
      container: selector,
      label: selector,
      link: selector,
      labelAttribute: dataAttribute,
      hrefPrefix: path.refine((value) => value.endsWith("/")),
      minCards: z.number().int().min(1).max(MAX_FIELD_VALUES),
      maxCards: z.number().int().min(1).max(MAX_FIELD_VALUES),
    })
    .refine(({ minCards, maxCards }) => minCards <= maxCards)
    .optional(),
  datedTitle: z
    .strictObject({
      before: yearAffix.min(1).refine((value) => Boolean(value.trim())),
      dayCount: z.number().int().min(2).max(7),
    })
    .optional(),
  // Match a whole, normalized heading using literal affixes, never arbitrary regex.
  yearAffixes: yearAffixes.optional(),
  dateRange: z.literal("englishMonthDayRange").optional(),
});
const valueReader = z.discriminatedUnion("kind", [
  htmlReader,
  z.strictObject({ kind: z.literal("json"), path: jsonPath }),
  z.strictObject({ kind: z.literal("jsonLd"), path: jsonPath }),
]);
const access = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("entry"),
    maxBytes: z.literal(MAX_DECLARED_DOCUMENT_BYTES).optional(),
  }),
  z.strictObject({
    kind: z.literal("link"),
    from: id,
    selector,
    targetPath: path,
    matchCount: z.int().min(2).max(4).optional(),
  }),
  z.strictObject({
    kind: z.literal("declared"),
    from: id,
    targetPath: path,
    maxBytes: z.literal(MAX_DECLARED_DOCUMENT_BYTES).optional(),
  }),
]);
const proofText = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\p{Cc}]+$/u);
const literalOrdinaryAdmission = z.strictObject({
  productSelector: selector,
  productLabel: proofText,
  stockSelector: selector,
  availableText: proofText,
  soldOutText: proofText,
});
const pricedOrdinaryAdmission = z
  .strictObject({
    kind: z.literal("pricedProducts"),
    cardSection: selector.optional(),
    cardSelector: selector,
    productSelector: selector,
    productLabels: z.array(proofText).min(1).max(4),
    productDateSelector: selector,
    stockSelector: selector,
    soldOutText: proofText,
    offerSelector: selector,
    priceSelector: selector,
    fullPriceLabels: z.array(proofText).min(1).max(4),
    buySelector: selector,
    buyText: proofText,
    currency: z.literal("GBP"),
    sellerOrigin: origin,
    sellerPathPrefix: path.refine((value) => value !== "/" && value.endsWith("/")),
    hiddenClasses: z
      .array(z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,49}$/))
      .max(4)
      .optional(),
  })
  .refine(
    ({ productLabels }) =>
      new Set(productLabels.map((label) => label.toLowerCase())).size === productLabels.length,
  );
const ordinaryAdmission = z.union([literalOrdinaryAdmission, pricedOrdinaryAdmission]);
const structuredArchiveWatch = z.strictObject({
  heroFormat: z.enum(["englishMonthFirst", "germanDayFirst"]).array().min(1).max(2),
  adjacentVenueSelector: selector,
  venueText: proofText,
  embeddedId: z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/),
  embeddedPath: jsonPath.min(1),
  embeddedMaxBytes: z.literal(MAX_DECLARED_EMBEDDED_ARCHIVE_BYTES).optional(),
  embeddedFields: z
    .strictObject({
      published: jsonProperty,
      name: jsonProperty,
      startDate: jsonProperty,
      endDate: jsonProperty,
    })
    .refine((fields) => new Set(Object.values(fields)).size === 4, {
      message: "Archive embedded field keys must be distinct",
    }),
  embeddedName: proofText,
  eventName: proofText,
  eventType: z.enum(["Festival", "Event", "MusicEvent"]),
  recoverMissingEventBrace: z.literal(true).optional(),
});
const mediaArchiveWatch = z
  .strictObject({
    kind: z.literal("mediaCohort"),
    mediaScope: selector,
    mediaLink: selector,
    newsScope: selector,
    mediaPathPrefix: path.refine((value) => value !== "/" && value.endsWith("/")),
    filenamePrefix: z.string().regex(/^[A-Za-z][A-Za-z_-]{0,31}$/),
    extension: z.enum(["jpg", "jpeg", "png", "webp"]),
    terminalBrand: z
      .strictObject({
        filenamePrefix: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,47}-$/),
        label: proofText.refine((value) => Boolean(value.trim())),
      })
      .optional(),
  })
  .refine(({ filenamePrefix, terminalBrand }) => {
    const poster = filenamePrefix.toLowerCase();
    const brand = terminalBrand?.filenamePrefix.toLowerCase();
    return !brand?.startsWith(poster) || !/^\d{2}-/.test(brand.slice(poster.length));
  }, "Brand and edition poster paths must have distinct filename patterns");
const reviewedRecapWatch = z
  .strictObject({
    kind: z.literal("reviewedRecap"),
    badgeSelector: selector,
    badgePrefix: z.string().regex(/^#[A-Za-z][A-Za-z0-9_-]{0,39}$/),
    bannerText: proofText,
    artworkScope: selector,
    slideSelector: selector,
    artworkPaths: z
      .array(path.refine((value) => /\.(?:avif|jpe?g|png|webp)$/i.test(value)))
      .min(1)
      .max(8),
    newsScope: selector,
    newsHeading: selector,
    newsDate: selector,
    newsCards: z
      .array(
        z.strictObject({
          path: path.refine((value) => value !== "/" && !value.endsWith("/")),
          title: proofText,
          date: z.string().regex(/^20\d{2}-\d{2}-\d{2}$/),
        }),
      )
      .min(2)
      .max(12),
  })
  .refine(({ artworkPaths }) => new Set(artworkPaths).size === artworkPaths.length, {
    message: "Reviewed recap artwork paths must be distinct",
  })
  .refine(
    ({ newsCards }) => new Set(newsCards.map((card) => card.path)).size === newsCards.length,
    {
      message: "Reviewed recap news paths must be distinct",
    },
  );
const archiveWatch = z.union([structuredArchiveWatch, mediaArchiveWatch, reviewedRecapWatch]);
const organizerInterval = z.strictObject({
  selector,
  dayCount: z.number().int().min(2).max(7),
  nameDefinition: z.strictObject({
    prefix: proofText.max(80).refine((text) => text.trim() === text),
    separator: z.enum(["-", "–"]),
    containerAttribute: dataAttribute,
    mainHeading: proofText.max(80),
    sectionHeading: z.strictObject({
      tag: z.enum(["h2", "h3", "h4", "h5", "h6"]),
      text: proofText.max(80),
    }),
  }),
});
const lineupCardInterval = z.strictObject({
  titleAffixes: yearAffixes,
  groupSelector: selector,
  cardSelector: z
    .string()
    .max(120)
    .regex(new RegExp(`^(?:${simple})$`)),
  labelSelector: selector,
  dateSelector: selector,
  daySeparator: z.enum(["●", "-"]),
  dayCount: z.number().int().min(2).max(7),
  reviewPolicy: z.literal("additive").optional(),
});
const lineupLinkInterval = z.strictObject({
  dateSelector: selector,
  dateLabel: z.strictObject({
    daySeparator: proofText.max(12),
    monthPrefix: proofText.max(12),
    monthName: z
      .string()
      .max(40)
      .regex(/^\p{L}+$/u),
    monthNumber: z.number().int().min(1).max(12),
    afterYear: proofText.max(120).optional(),
  }),
  linkContainer: selector,
  artistPathPrefix: path.refine((value) => value !== "/" && value.endsWith("/")),
  continuationSelector: selector,
  continuationText: proofText,
});
const linkedLineup = z
  .strictObject({
    scope: selector,
    headingSelector: selector,
    calendarSelector: selector,
    headingBeforeDates: proofText,
    headingAfterDates: proofText,
    month: z.strictObject({
      name: z
        .string()
        .max(40)
        .regex(/^\p{L}+$/u),
      number: z.number().int().min(1).max(12),
    }),
    artistPathPrefix: path.refine((value) => value !== "/" && value.endsWith("/")),
    ticketsPath: path.refine((value) => value !== "/"),
  })
  .refine(({ ticketsPath, artistPathPrefix }) => !ticketsPath.startsWith(artistPathPrefix));
const groupedLineup = z.strictObject({
  date: z.strictObject({
    order: z.enum(["dayFirst", "monthFirst"]),
    before: yearAffix,
    after: yearAffix,
    month: z.strictObject({
      name: z
        .string()
        .max(40)
        .regex(/^\p{L}+$/u),
      number: z.int().min(1).max(12),
    }),
    daySeparator: z
      .string()
      .max(5)
      .regex(/^ *[-–—] *$/u),
  }),
  daySelector: selector,
  dayHeadingSelector: selector,
  weekdays: z
    .array(
      z
        .string()
        .max(32)
        .regex(/^\p{L}+$/u),
    )
    .length(7)
    .refine((labels) => new Set(labels).size === labels.length),
  anchorSelector: selector,
  labelSelector: selector,
  artistPathPrefix: path.refine((value) => value !== "/" && value.endsWith("/")),
  logo: z
    .strictObject({
      selector,
      altPrefix: proofText.max(40).refine((value) => /\S $/u.test(value)),
    })
    .optional(),
  billingLabels: z
    .strictObject({
      headliners: z.array(proofText.max(64)).min(1).max(8),
      lineup: z.array(proofText.max(64)).min(1).max(8),
    })
    .refine(({ headliners, lineup }) => {
      const labels = [...headliners, ...lineup].map((label) =>
        label.normalize("NFC").trim().replace(/\s+/gu, " "),
      );
      return labels.every(Boolean) && new Set(labels).size === labels.length;
    }),
});
const step = z.strictObject({
  id,
  access,
  format: z.enum(["html", "json"]),
  required: z.boolean().optional(),
  section: selector.optional(),
  edition: valueReader,
  organizerInterval: organizerInterval.optional(),
  lineupCardInterval: lineupCardInterval.optional(),
  lineupLinkInterval: lineupLinkInterval.optional(),
  linkedLineup: linkedLineup.optional(),
  archiveWatch: archiveWatch.optional(),
  groupedLineup: groupedLineup.optional(),
  fields: z.strictObject({
    lineup: valueReader.optional(),
    headliners: z.strictObject({ kind: z.literal("html"), selector }).optional(),
    organizerName: valueReader.optional(),
    ordinaryAdmission: ordinaryAdmission.optional(),
  }),
});

export const importerRecipe = z
  .strictObject({
    version: z.literal(1),
    recipeId: id,
    revision: recipeRevision,
    linkedAdmission: z.literal(true).optional(),
    steps: z.array(step).min(1).max(MAX_DOCUMENTS),
  })
  .superRefine(({ linkedAdmission, steps }, ctx) => {
    if (linkedAdmission) {
      const [entry, child] = steps;
      const admission = child?.fields.ordinaryAdmission;
      if (
        steps.length !== 2 ||
        child.access.kind !== "link" ||
        child.access.from !== entry.id ||
        Object.keys(entry.fields).length !== 0 ||
        Object.keys(child.fields).length !== 1 ||
        !admission ||
        !("kind" in admission) ||
        steps.some(
          ({ required, format, section, edition }) =>
            required === false ||
            format !== "html" ||
            !section ||
            edition.kind !== "html" ||
            edition.attribute !== undefined ||
            !edition.dateRange,
        )
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["linkedAdmission"],
          message:
            "Linked admission requires a dated HTML entry and one dated priced-admission child",
        });
      }
    }
    const prior = new Map<string, "html" | "json">();
    const fields = new Set<string>();
    for (const [index, item] of steps.entries()) {
      const validAccess =
        item.access.kind === "entry" ? index === 0 : prior.get(item.access.from) === "html";
      if (!validAccess || prior.has(item.id) || (index === 0 && item.required === false)) {
        ctx.addIssue({ code: "custom", path: ["steps", index], message: "Invalid document graph" });
      }
      if (item.access.kind === "link" && item.access.matchCount !== undefined && !linkedAdmission) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index, "access", "matchCount"],
          message: "Multiple matching anchors require the protected linked admission profile",
        });
      }
      if (
        item.access.kind === "declared" &&
        (steps.length !== 2 || index !== 1 || item.required === false || item.format !== "html")
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index, "access"],
          message: "A declared document requires a single required HTML child of the entry",
        });
      }
      prior.set(item.id, item.format);
      if (item.access.kind === "entry" && item.access.maxBytes && !item.archiveWatch) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index, "access", "maxBytes"],
          message: "An extended entry requires an archive observation",
        });
      }
      if (
        item.archiveWatch &&
        "embeddedMaxBytes" in item.archiveWatch &&
        item.archiveWatch.embeddedMaxBytes &&
        (item.access.kind !== "entry" || !item.access.maxBytes)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index, "archiveWatch", "embeddedMaxBytes"],
          message: "An extended archive marker requires a matching entry bound",
        });
      }
      if (item.groupedLineup) {
        if (
          steps.length !== 1 ||
          item.access.kind !== "entry" ||
          item.format !== "html" ||
          !item.section ||
          item.edition.kind !== "html" ||
          item.edition.selector !== "head > title" ||
          Object.keys(item.edition).length !== 2 ||
          Object.keys(item.fields).length ||
          item.archiveWatch ||
          item.organizerInterval ||
          item.lineupCardInterval ||
          item.lineupLinkInterval ||
          item.linkedLineup
        )
          ctx.addIssue({
            code: "custom",
            path: ["steps", index, "groupedLineup"],
            message:
              "Grouped lineup requires one scoped HTML entry with a document title and no other fields",
          });
        fields.add("headliners");
        fields.add("lineup");
      }
      if (
        item.archiveWatch &&
        (steps.length !== 1 ||
          item.access.kind !== "entry" ||
          item.required === false ||
          item.format !== "html" ||
          !item.section ||
          item.edition.kind !== "html" ||
          Object.keys(item.edition).length !== 2 ||
          Object.keys(item.fields).length !== 0 ||
          item.organizerInterval ||
          item.lineupCardInterval ||
          item.linkedLineup)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index, "archiveWatch"],
          message:
            "Archive observation requires one scoped HTML homepage without catalogue readers",
        });
      }
      if (
        item.organizerInterval &&
        (steps.length !== 1 ||
          item.access.kind !== "entry" ||
          item.required === false ||
          item.format !== "html" ||
          item.edition.kind !== "html" ||
          item.edition.datedTitle ||
          item.fields.organizerName?.kind !== "html" ||
          Object.keys(item.fields).length !== 1)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index, "organizerInterval"],
          message:
            "Organizer interval requires a single direct HTML step with organizer-only output",
        });
      }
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
      for (const [field, label] of [
        ["ordinaryAdmission", "Ordinary-admission"],
        ["headliners", "Headliner"],
      ] as const) {
        if (
          item.fields[field] &&
          (item.format !== "html" ||
            item.edition.kind !== "html" ||
            !item.section ||
            item.required === false)
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["steps", index, "fields", field],
            message: `${label} evidence requires a required HTML step with a unique section`,
          });
        }
      }
      if (
        (item.edition.kind === "html" &&
          item.edition.datedTitle &&
          (item.edition.selector !== "head > title" ||
            item.edition.yearAffixes ||
            item.format !== "html" ||
            item.section ||
            item.required === false)) ||
        (item.fields.lineup?.kind === "html" && item.fields.lineup.datedTitle) ||
        (item.fields.organizerName?.kind === "html" && item.fields.organizerName.datedTitle)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index],
          message:
            "Date-bearing title proof requires a required HTML document title as edition evidence",
        });
      }
      const cardReader = item.fields.lineup?.kind === "html" ? item.fields.lineup : undefined;
      const admission = item.fields.ordinaryAdmission;
      const htmlEdition = item.edition.kind === "html" ? item.edition : undefined;
      if (
        item.linkedLineup &&
        (steps.length !== 1 ||
          item.access.kind !== "entry" ||
          item.format !== "html" ||
          item.section ||
          item.organizerInterval ||
          item.lineupCardInterval ||
          item.lineupLinkInterval ||
          htmlEdition?.selector !== "head > title" ||
          !htmlEdition.yearAffixes ||
          htmlEdition.attribute ||
          htmlEdition.datedTitle ||
          cardReader?.selector !== "a" ||
          Object.keys(cardReader).length !== 2 ||
          Object.keys(item.fields).length !== 1)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index, "linkedLineup"],
          message:
            "Linked lineup requires a single direct HTML step with title and anchor evidence",
        });
      }
      const hasRange = htmlEdition?.dateRange;
      const pricedAdmission = admission && "kind" in admission;
      const stockOnly =
        steps.length <= 2 &&
        steps.every(({ fields }) =>
          Object.keys(fields).every((field) => field === "ordinaryAdmission"),
        );
      if (
        (hasRange && (!stockOnly || htmlEdition.yearAffixes || htmlEdition.datedTitle)) ||
        (pricedAdmission && !hasRange) ||
        cardReader?.dateRange ||
        (item.fields.organizerName?.kind === "html" && item.fields.organizerName.dateRange)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index],
          message: "Named date ranges require a bounded admission-only recipe",
        });
      }
      if (
        item.lineupLinkInterval &&
        (steps.length !== 1 ||
          item.access.kind !== "entry" ||
          item.format !== "html" ||
          !item.section ||
          !htmlEdition?.yearAffixes ||
          Object.keys(htmlEdition).length !== 3 ||
          item.organizerInterval ||
          item.lineupCardInterval ||
          item.linkedLineup ||
          cardReader?.selector !== "a" ||
          Object.keys(cardReader).length !== 2 ||
          Object.keys(item.fields).length !== 1)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index, "lineupLinkInterval"],
          message: "Additive links require one scoped direct HTML document and an edition heading",
        });
      }
      if (
        item.lineupCardInterval &&
        (steps.length !== 1 ||
          item.access.kind !== "entry" ||
          item.required === false ||
          item.format !== "html" ||
          !item.section ||
          item.edition.kind !== "html" ||
          !item.edition.yearAffixes ||
          item.edition.datedTitle ||
          item.organizerInterval ||
          !cardReader ||
          cardReader.attribute ||
          cardReader.assetPins ||
          cardReader.cardProof ||
          Object.keys(item.fields).length !== 1)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index, "lineupCardInterval"],
          message:
            "Lineup card interval requires one scoped entry HTML step with lineup-only output",
        });
      }
      if (
        (item.edition.kind === "html" && item.edition.cardProof) ||
        (item.fields.organizerName?.kind === "html" && item.fields.organizerName.cardProof) ||
        (cardReader?.cardProof &&
          (item.format !== "html" ||
            item.required === false ||
            item.section ||
            cardReader.attribute ||
            cardReader.assetPins ||
            cardReader.yearAffixes))
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index, "fields", "lineup"],
          message: "Card proof requires a standalone lineup reader on a required HTML document",
        });
      }
      const readers = [item.edition, item.fields.lineup, item.fields.organizerName];
      const titleReader = (reader: z.infer<typeof valueReader> | undefined) =>
        reader?.kind === "html" && reader.attribute === "title";
      const headingReader = (reader: z.infer<typeof valueReader> | undefined) =>
        reader?.kind === "html" && Boolean(reader.yearAffixes);
      const scopedDocumentTitle =
        (item.organizerInterval || item.linkedLineup) &&
        item.edition.kind === "html" &&
        item.edition.selector === "head > title";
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
        (!item.section &&
          (titleReader(item.fields.lineup) ||
            (headingReader(item.edition) && !scopedDocumentTitle)))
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
    if (!fields.size && !steps[0].archiveWatch)
      ctx.addIssue({ code: "custom", path: ["steps"], message: "No output fields" });
  });

export type RecipeBinding = z.infer<typeof recipeBinding>;
export type ImporterRecipe = z.infer<typeof importerRecipe>;
export type RecipeStep = ImporterRecipe["steps"][number];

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

export function recipeStepPath(binding: RecipeBinding, { access }: RecipeStep) {
  return access.kind === "entry" ? binding.entryPath : access.targetPath;
}

export function recipeStepByteLimit({ access }: RecipeStep) {
  return access.kind === "link" ? MAX_DOCUMENT_BYTES : (access.maxBytes ?? MAX_DOCUMENT_BYTES);
}

export function scopedLineupProfile(step: RecipeStep) {
  return step.lineupLinkInterval
    ? {
        reviewPolicy: "additive" as const,
        coverage: "partial" as const,
        dateSelector: step.lineupLinkInterval.dateSelector,
      }
    : step.lineupCardInterval;
}

export class RecipeTargetError extends Error {}

export function validateRecipePair(bindingInput: unknown, recipeInput: unknown) {
  const binding = recipeBinding.parse(bindingInput);
  const recipe = importerRecipe.parse(recipeInput);
  if (binding.programCpuMs)
    throw new RecipeTargetError("A CPU allowance requires a verified executable recipe");
  if (binding.registeredFetchUrl)
    throw new RecipeTargetError("Registered fetch overrides require an executable recipe");
  if (binding.ticketSupplement)
    throw new RecipeTargetError("Ticket supplements require a verified executable recipe");
  if (
    binding.entryFetchPath !== undefined &&
    (recipe.steps.length !== 1 ||
      !recipe.steps[0].archiveWatch ||
      recipeStepByteLimit(recipe.steps[0]) !== MAX_DECLARED_DOCUMENT_BYTES)
  )
    throw new RecipeTargetError(
      "An explicit entry fetch path requires an executable recipe or one bounded archive document",
    );
  if (binding.entryMaxBytes !== undefined)
    throw new RecipeTargetError("A bound entry size is exclusive to executable recipes");
  if (binding.linkedText)
    throw new RecipeTargetError("Linked text is exclusive to executable recipes");
  if (binding.linkedHtml || binding.linkedHtmlChain || binding.pageSequence)
    throw new RecipeTargetError("Linked HTML is exclusive to executable recipes");
  if (recipe.steps[0].organizerInterval && binding.documentPaths.length !== 1)
    throw new RecipeTargetError("Organizer interval requires a single authorized entry document");
  if (recipe.steps[0].lineupCardInterval && binding.documentPaths.length !== 1)
    throw new RecipeTargetError("Lineup card interval requires a single authorized entry document");
  if (recipe.steps[0].lineupLinkInterval && binding.documentPaths.length !== 1)
    throw new RecipeTargetError("Lineup links require a single authorized entry document");
  if (recipe.steps[0].archiveWatch && binding.documentPaths.length !== 1)
    throw new RecipeTargetError("Archive observation requires a single authorized homepage");
  if (recipe.steps[0].groupedLineup && binding.documentPaths.length !== 1)
    throw new RecipeTargetError("Grouped lineup requires a single authorized entry document");
  if (recipe.linkedAdmission && binding.documentPaths.length !== 2)
    throw new RecipeTargetError("Linked admission requires exactly two authorized documents");
  if (recipe.steps[0].linkedLineup && binding.documentPaths.length !== 1)
    throw new RecipeTargetError("Linked lineup requires a single authorized entry document");
  const paths = new Set([binding.entryPath]);
  for (const { access } of recipe.steps) {
    if (access.kind === "entry") continue;
    if (!binding.documentPaths.includes(access.targetPath) || paths.has(access.targetPath)) {
      throw new RecipeTargetError("Recipe target is not a distinct authorized document");
    }
    if (access.kind === "declared" && binding.documentPaths.length !== 2) {
      throw new RecipeTargetError("A declared document requires exactly two authorized paths");
    }
    paths.add(access.targetPath);
  }
  return { binding, recipe };
}
