import { createHash } from "node:crypto";
import { z } from "zod";
import { publicLogoPin } from "../public-page-route.mjs";
import {
  DECLARED_PROGRAM_BYTES,
  MAX_SEQUENCE_PAGES,
  PROGRAM_PAGE_BYTES,
  programPageLimit,
  SEQUENCE_BODY_BYTES,
} from "../program-budgets.ts";
import {
  MAX_DECLARED_DOCUMENT_BYTES,
  MAX_DOCUMENT_BYTES,
  MAX_DOCUMENT_URL_LENGTH,
} from "./schema.ts";

export const MAX_RECIPE_CAPTURE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_VERIFIED_PROGRAM_CAPTURE_RETENTION_MS = 8 * 24 * 60 * 60 * 1000;

export const captureTimestamp = z
  .string()
  .length(24)
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
export const captureIdentity = z.strictObject({
  url: z.string().max(MAX_DOCUMENT_URL_LENGTH),
  format: z.enum(["html", "json"]),
  observedAt: captureTimestamp,
});
function captureAtLimit(maxBytes: number) {
  return captureIdentity.extend({
    body: z
      .string()
      .refine(
        (body) =>
          body.length <= maxBytes && body.isWellFormed() && Buffer.byteLength(body) <= maxBytes,
      ),
  });
}

export const captureInput = captureAtLimit(MAX_DOCUMENT_BYTES);
export const programPage = captureAtLimit(PROGRAM_PAGE_BYTES);
export const pageSequenceCaptures = z
  .array(programPage)
  .min(1)
  .max(MAX_SEQUENCE_PAGES)
  .refine(
    (pages) =>
      pages.reduce((sum, page) => sum + Buffer.byteLength(page.body), 0) <= SEQUENCE_BODY_BYTES,
  );
export const htmlCapture = programPage.extend({ format: z.literal("html") });
export const chainedHtmlCaptures = z.tuple([htmlCapture, htmlCapture, htmlCapture]);
export const programCaptureFormat = z.enum(["html", "json", "text"]);
export const programCaptureInputSchema = programPage.extend({ format: programCaptureFormat });
const declaredCaptureInput = captureAtLimit(MAX_DECLARED_DOCUMENT_BYTES);
export const declaredProgramHtml = captureAtLimit(DECLARED_PROGRAM_BYTES).extend({
  format: z.literal("html"),
});

export function programCaptureInputFor(declaration: number | undefined) {
  return programPageLimit(declaration) === DECLARED_PROGRAM_BYTES
    ? declaredProgramHtml
    : programCaptureInputSchema;
}

export function captureInputFor(maxBytes: number | undefined) {
  return maxBytes === MAX_DECLARED_DOCUMENT_BYTES ? declaredCaptureInput : captureInput;
}

// Live transport only permits a complete direct response. Do not retain raw header values.
const mediaType = z
  .string()
  .max(127)
  .regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/);
export const MAX_LOGO_BYTES = 256_000;
export const captureAcquisition = z
  .strictObject({
    requestedUrl: captureIdentity.shape.url,
    finalUrl: captureIdentity.shape.url,
    redirects: z.tuple([]),
    status: z.literal(200),
    contentType: mediaType.nullable(),
    logo: z
      .strictObject({
        bytes: z.int().min(8).max(MAX_LOGO_BYTES),
        sha256: z.string().regex(/^[0-9a-f]{64}$/u),
      })
      .optional(),
  })
  .refine(({ logo, contentType }) => !logo || contentType === "image/png");

export type CaptureAcquisition = z.infer<typeof captureAcquisition>;

export function supportsCaptureFormat(contentType: string, format: Capture["format"]) {
  if (format === "text")
    return contentType === "text/javascript" || contentType === "application/javascript";
  return format === "html"
    ? contentType === "text/html" || contentType === "application/xhtml+xml"
    : contentType === "application/json" ||
        (contentType.startsWith("application/") && contentType.endsWith("+json"));
}

/** Guest JSON can also be a parsed .js feed or the digest projection of a reviewed PNG. */
export function supportsPageFormat(
  contentType: string,
  format: Capture["format"],
  url: string,
  logo?: { sha256: string },
) {
  if (logo) return format === "json" && publicLogoPin(url) && contentType === "image/png";
  return (
    supportsCaptureFormat(contentType, format) ||
    (format === "json" && url.endsWith(".js") && supportsCaptureFormat(contentType, "text"))
  );
}

const acquisitionFailure = z.discriminatedUnion("reason", [
  z.strictObject({
    reason: z.enum([
      "originBusy",
      "destinationChanged",
      "bodyTooLarge",
      "invalidEncoding",
      "emptyBody",
      "linkEvidence",
      "unexpectedContentType",
      "transport",
      "deadline",
    ]),
  }),
  z.strictObject({ reason: z.literal("originPaused"), retryAt: z.number().int().nonnegative() }),
  z.strictObject({
    reason: z.literal("http"),
    status: z
      .number()
      .int()
      .min(200)
      .max(599)
      .refine((value) => value !== 200),
  }),
]);
export type AcquisitionFailure = z.infer<typeof acquisitionFailure>;

const stepId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
export const captureFailure = z.discriminatedUnion("reason", [
  acquisitionFailure.options[0].extend({ stepId }),
  acquisitionFailure.options[1].extend({ stepId }),
  acquisitionFailure.options[2].extend({ stepId }),
]);
export type CaptureFailure = z.infer<typeof captureFailure>;

export function findSharedOriginDenial(failures: readonly CaptureFailure[]) {
  // A published shared pause takes precedence over the generic busy retry.
  return (
    failures.find(({ reason }) => reason === "originPaused") ??
    failures.find(({ reason }) => reason === "originBusy")
  );
}

export function captureContentType(header: string | null) {
  const end = header?.indexOf(";") ?? -1;
  const token = (end < 0 ? header : header?.slice(0, end))?.trim().toLowerCase();
  const parsed = mediaType.safeParse(token);
  return parsed.success ? parsed.data : null;
}

export type Capture = z.infer<typeof programCaptureInputSchema>;

export function sha256Text(text: string) {
  return createHash("sha256").update(text).digest("hex");
}
