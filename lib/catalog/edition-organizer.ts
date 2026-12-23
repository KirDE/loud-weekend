import { z } from "zod";
import { editionDateProblem } from "../domain/edition-dates.ts";

/** Organizer identity proven by one official document for one edition interval. */
export const organizerObservation = z
  .strictObject({
    sourceId: z.string().min(1),
    editionId: z.string().min(1),
    festivalSlug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    editionYear: z.number().int().min(2000).max(2099),
    startDate: z.iso.date(),
    endDate: z.iso.date(),
    name: z.string().trim().min(1).max(150),
    observedAt: z.iso.datetime(),
    sourceUrl: z.url({ protocol: /^https$/ }),
    contentHash: z.string().regex(/^[a-f0-9]{64}$/),
    excerpt: z.string().trim().min(1).max(400),
  })
  .refine(
    ({ editionYear, startDate, endDate }) => !editionDateProblem(editionYear, startDate, endDate),
    "Organizer evidence must carry a valid edition date interval",
  );

export type OrganizerObservation = z.infer<typeof organizerObservation>;
