import { formatPrice } from "../lib/domain/currency";
import type { PublicTicketOffers } from "../lib/domain/ticket-offer-proposal";

const copy = {
  en: {
    title: "Ticket categories",
    full_pass: "Full pass",
    standard_pass: "Standard pass",
    day_pass: "One-day pass",
    camping: "Camping",
    vip: "VIP ticket",
    available: "Available",
    sold_out: "Sold out",
    not_on_sale: "Not on sale yet",
    unknown: "Availability not confirmed",
    noPrice: "Price not announced",
    fees: {
      unknown: "Fees: unknown — not a checkout total",
      included: "Ticket fees included",
    },
    sale: "Sale announcement (year/time zone not specified)",
    source: "Official source",
    checked: "Checked",
    resale: "Official resale information",
    resaleUnknown: "Resale availability not verified",
  },
  de: {
    title: "Ticketkategorien",
    full_pass: "Festivalpass",
    standard_pass: "Standardpass",
    day_pass: "Tagesticket",
    camping: "Camping",
    vip: "VIP-Ticket",
    available: "Verfügbar",
    sold_out: "Ausverkauft",
    not_on_sale: "Noch nicht im Verkauf",
    unknown: "Verfügbarkeit nicht bestätigt",
    noPrice: "Preis noch nicht angekündigt",
    fees: {
      unknown: "Gebühren: unbekannt — kein Gesamtpreis",
      included: "Inklusive Ticketgebühren",
    },
    sale: "Verkaufsankündigung (Jahr/Zeitzone nicht angegeben)",
    source: "Offizielle Quelle",
    checked: "Geprüft",
    resale: "Offizielle Informationen zum Weiterverkauf",
    resaleUnknown: "Verfügbarkeit beim Weiterverkauf nicht bestätigt",
  },
  ru: {
    title: "Категории билетов",
    full_pass: "Полный абонемент",
    standard_pass: "Стандартный абонемент",
    day_pass: "Однодневный билет",
    camping: "Кемпинг",
    vip: "VIP-билет",
    available: "В продаже",
    sold_out: "Распродано",
    not_on_sale: "Продажи ещё не открыты",
    unknown: "Наличие не подтверждено",
    noPrice: "Цена не объявлена",
    fees: {
      unknown: "Комиссии неизвестны — не итоговая стоимость",
      included: "Включая билетные сборы",
    },
    sale: "Анонс продажи (год и часовой пояс не указаны)",
    source: "Официальный источник",
    checked: "Проверено",
    resale: "Официальная информация о перепродаже",
    resaleUnknown: "Наличие билетов на перепродаже не подтверждено",
  },
} as const;

/** Receives only the catalog's approved public projection, never review rows. */
export function FestivalTicketOffers({
  value,
  locale,
}: {
  value: PublicTicketOffers;
  locale: keyof typeof copy;
}) {
  const t = copy[locale];
  const dayCount = new Intl.NumberFormat(locale, {
    style: "unit",
    unit: "day",
    unitDisplay: "long",
  });
  const heading = ({ kind, days, label }: PublicTicketOffers["offers"][number]) => {
    // The source's own name is only needed to tell categories of the same kind apart.
    const shared = value.offers.filter((offer) => offer.kind === kind).length > 1;
    return [t[kind], days && dayCount.format(days), shared && label].filter(Boolean).join(" · ");
  };
  return (
    <section className="ticketOfferSection" aria-label={`${t.title} ${value.editionYear}`}>
      <h2>
        {t.title} · {value.editionYear}
      </h2>
      <div className="ticketOfferGrid">
        {value.offers.map((offer) => (
          <article key={offer.key} data-tier-kind={offer.kind}>
            <h3>{heading(offer)}</h3>
            <p>
              <strong>{t[offer.status]}</strong>
            </p>
            <p>{offer.price ? formatPrice(offer.price, locale) : t.noPrice}</p>
            {offer.price && <p>{t.fees[offer.price.fees]}</p>}
            {offer.saleDateText && (
              <p>
                {t.sale}: <span>{offer.saleDateText}</span>
              </p>
            )}
          </article>
        ))}
      </div>
      {value.resale && (
        <p>
          <a href={value.resale.url} target="_blank" rel="noreferrer">
            {t.resale}
          </a>
          {" · "}
          {t.resaleUnknown}
        </p>
      )}
      <p>
        <a href={value.sourceUrl} target="_blank" rel="noreferrer">
          {t.source}
        </a>{" "}
        · {t.checked}:{" "}
        <time dateTime={value.observedAt}>
          {new Intl.DateTimeFormat(locale, {
            dateStyle: "medium",
            timeStyle: "short",
            timeZone: "UTC",
          }).format(new Date(value.observedAt))}{" "}
          UTC
        </time>
      </p>
    </section>
  );
}
