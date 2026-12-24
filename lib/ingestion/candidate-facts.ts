import { z } from "zod";
import { isCalendarDate } from "../domain/edition-dates.ts";
import { candidateRosterLimit } from "./import-event-transport.mjs";

const date = z
  .string()
  .regex(/^20\d{2}-\d{2}-\d{2}$/)
  .refine(isCalendarDate);
const name = z.string().trim().min(1).max(160);

export const candidateFactsShape = {
  startDate: date.optional(),
  endDate: date.optional(),
  city: name.optional(),
  status: z.enum(["confirmed", "partial", "tba"]).optional(),
  ticketStatus: z
    .enum([
      "available",
      "low",
      "not_on_sale",
      "sold_out",
      "day_tickets_only",
      "sales_ended",
      "free",
      "unavailable",
      "unknown",
    ])
    .optional(),
  ticketsUrl: z.string().url().max(2048).optional(),
  headliners: z.array(name).max(candidateRosterLimit).optional(),
  lineup: z.array(name).max(candidateRosterLimit).optional(),
};
