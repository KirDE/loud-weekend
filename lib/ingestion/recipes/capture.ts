import { createHash } from "node:crypto";
import { z } from "zod";
import { MAX_DOCUMENT_BYTES, MAX_DOCUMENT_URL_LENGTH } from "./schema.ts";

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
export const captureInput = captureIdentity.extend({
  body: z
    .string()
    .refine(
      (body) =>
        body.length <= MAX_DOCUMENT_BYTES &&
        body.isWellFormed() &&
        Buffer.byteLength(body) <= MAX_DOCUMENT_BYTES,
    ),
});

export type Capture = z.infer<typeof captureInput>;

export function sha256Text(text: string) {
  return createHash("sha256").update(text).digest("hex");
}
