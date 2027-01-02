import type { Festival } from "@/lib/domain/festival";
import { editionOnHiatus } from "./edition-lifecycle.ts";
import type { FieldChange } from "./edition-source-notes.ts";

type TicketLabel =
  | "editionHiatus"
  | "ticketsInfo"
  | "ticketsFree"
  | "officialTickets"
  | "ticketsLow"
  | "ticketsNotOnSale"
  | "ticketsSoldOut"
  | "ticketsDayOnly"
  | "ticketsSalesEnded"
  | "ticketsUnavailable"
  | "ticketsUnknown";
export type TicketPresentation = {
  status: Festival["ticketStatus"] | "hiatus";
  href?: string;
  label: TicketLabel;
};

type TicketInput = Pick<
  Festival,
  | "slug"
  | "editionYear"
  | "officialUrl"
  | "editionLifecycle"
  | "ticketStatus"
  | "ticketsUrl"
  | "ticketOffers"
>;

export function ticketPresentation(item: TicketInput): TicketPresentation {
  if (editionOnHiatus(item)) return { status: "hiatus", label: "editionHiatus" };
  // Free, unticketed admission has no purchase flow. Ancillary camping/VIP
  // ticket URLs must not become a misleading general-admission CTA.
  if (item.ticketStatus === "free")
    return { status: "free", href: item.officialUrl || undefined, label: "ticketsFree" };
  // Reviewed mixed categories are not a whole-festival stock claim. The
  // official source is information only, never an inferred resale purchase.
  if (item.ticketOffers)
    return { status: "unknown", href: item.ticketOffers.sourceUrl, label: "ticketsInfo" };
  const href = item.ticketsUrl || undefined;
  // Only the festival pass is known to be sold out, so keep a way to the other official tickets.
  const organizer = href || item.officialUrl || undefined;
  // A missing link cannot prove a sellout. Keep known negative states truthful,
  // but do not advertise an actionable offer without an official destination.
  if (item.ticketStatus === "available" && !href) {
    return { status: "unknown", label: "ticketsUnknown" };
  }
  switch (item.ticketStatus) {
    case "available":
      return { status: "available", href, label: "officialTickets" };
    case "low":
      return { status: "low", href, label: "ticketsLow" };
    case "not_on_sale":
      return { status: "not_on_sale", href, label: "ticketsNotOnSale" };
    case "sold_out":
      return { status: "sold_out", href: organizer, label: "ticketsSoldOut" };
    case "day_tickets_only":
      return { status: "day_tickets_only", href: organizer, label: "ticketsDayOnly" };
    case "sales_ended":
      return { status: "sales_ended", href, label: "ticketsSalesEnded" };
    case "unavailable":
      return { status: "unavailable", href, label: "ticketsUnavailable" };
    default:
      return { status: "unknown", href, label: "ticketsUnknown" };
  }
}

/** The ticket state in a few words for a card, without a link. A paused edition has none. */
export function ticketStateLabel(item: TicketInput) {
  const { status, label } = ticketPresentation(item);
  if (status === "hiatus") return undefined;
  if (status === "available") return "ticketsOnSale";
  if (status === "unknown") return item.ticketOffers ? "ticketsByCategory" : "ticketsNotConfirmed";
  return label;
}

export function hasAvailableTickets(item: Festival) {
  const { status, href } = ticketPresentation(item);
  return Boolean(href) && (status === "available" || status === "low");
}

/** Whether the link leads to tickets for the festival that somebody can buy now. */
export function ticketsOnSale({ status, href }: TicketPresentation) {
  return Boolean(href) && ["available", "low", "day_tickets_only"].includes(status);
}

/**
 * The newest evidence for the ticket state of an edition. A check of the whole source or the time of a
 * publication says nothing about tickets, so without such evidence the date stays unknown.
 */
export function ticketsCheckedAt(
  { ticketOffers }: Pick<Festival, "ticketOffers">,
  evidence: readonly FieldChange[],
) {
  if (ticketOffers) return ticketOffers.observedAt;
  return evidence
    .filter(({ field, publishedOnly }) => field === "ticketStatus" && !publishedOnly)
    .map(({ checkedAt }) => checkedAt)
    .sort((a, b) => Date.parse(a) - Date.parse(b))
    .at(-1);
}
