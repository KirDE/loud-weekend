import { z } from "zod";
import { isOnOfficialSite } from "./official-site.ts";

const slug = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(180);
const base = z.object({
  slug,
  sourceUrl: z.string().trim().min(1).max(1024),
  notes: z.string().trim().max(500),
  website: z.literal(""),
});
export const correctionReportInput = z.discriminatedUnion("target", [
  base
    .extend({
      target: z.literal("edition"),
      year: z.number().int().min(1900).max(2200),
      kind: z.enum(["DATE", "LINEUP", "TICKETS"]),
    })
    .strict(),
  base.extend({ target: z.literal("artist"), kind: z.literal("IDENTITY") }).strict(),
]);
export type CorrectionReportInput = z.infer<typeof correctionReportInput>;

export function officialCorrectionUrl(value: string, knownUrls: (string | null)[]) {
  const trusted = knownUrls.some(
    (known) => known && isOnOfficialSite(value, known, { httpOfficial: true, plainPage: true }),
  );
  return trusted ? new URL(value).toString() : null;
}
