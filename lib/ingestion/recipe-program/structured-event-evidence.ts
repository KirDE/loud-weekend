import type { CheerioAPI } from "cheerio";
import { z } from "zod";
import { isCalendarDate } from "../../domain/edition-dates.ts";
import { validateGenericLineup } from "../lineup-quality.ts";
import { admissionVisible } from "../recipes/admission-evidence.ts";
import { isInside } from "../recipes/page-branches.ts";

const MAX_SCRIPTS = 16;
const MAX_SCRIPT_BYTES = 64 * 1024;
const MAX_RECORDS = 256;
const MAX_GRAPH_DEPTH = 8;
const label = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(/^[^\p{Cc}<>]+$/u);
const eventName = label.max(120);
const exactId = z
  .string()
  .max(500)
  .refine((value) => {
    const url = URL.parse(value);
    return (
      url?.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      url.href === value &&
      (!url.hash || /^#[A-Za-z0-9._~-]+$/.test(url.hash))
    );
  });
export const structuredEventAuthority = z.strictObject({ id: exactId, name: eventName });

type JsonRecord = Record<string, unknown>;
type Interval = { startDate: string; endDate: string; year: number };
const invalid = { status: "invalid" } as const;
const absent = { status: "absent" } as const;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function collectRecords(value: unknown, records: JsonRecord[], depth = 0): boolean {
  if (depth > MAX_GRAPH_DEPTH) return false;
  if (Array.isArray(value))
    return (
      value.length <= MAX_RECORDS && value.every((part) => collectRecords(part, records, depth + 1))
    );
  if (!isRecord(value) || records.length >= MAX_RECORDS) return false;
  records.push(value);
  return ["@graph", "@included"].every(
    (key) => value[key] === undefined || collectRecords(value[key], records, depth + 1),
  );
}

function readDocumentRecords(html: CheerioAPI) {
  const scripts = html("script[type]").filter((_, node) => {
    const script = html(node);
    return (
      script.attr("type")?.trim().toLowerCase() === "application/ld+json" &&
      !script.is("[hidden],[inert],[src],[style]") &&
      script.attr("aria-hidden")?.trim().toLowerCase() !== "true" &&
      isInside(html, script, "head,body") &&
      admissionVisible(html, script.parent())
    );
  });
  if (scripts.length > MAX_SCRIPTS) return;
  const records: JsonRecord[] = [];
  for (const node of scripts.toArray()) {
    const text = html(node).text().trim();
    if (!text || Buffer.byteLength(text, "utf8") > MAX_SCRIPT_BYTES) return;
    try {
      if (!collectRecords(JSON.parse(text), records)) return;
    } catch {
      return;
    }
  }
  return records;
}

function schemaNames(value: unknown) {
  return (Array.isArray(value) ? value : [value]).flatMap((type) =>
    typeof type === "string" ? [type.replace(/^https?:\/\/schema\.org\//, "")] : [],
  );
}

function isEvent(record: JsonRecord) {
  return schemaNames(record["@type"]).some((type) => /(?:event$|^festival$)/i.test(type));
}

const dateTime = z.iso.datetime({ offset: true, local: true });

function eventDate(value: unknown): { day: string; instant?: number } | undefined {
  if (isCalendarDate(value)) return { day: value };
  const parsed = dateTime.safeParse(value);
  if (!parsed.success) return;
  const day = parsed.data.slice(0, 10);
  // Calendar days retain the source's date. Only explicit offsets establish comparable instants.
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(parsed.data)) return { day };
  const instant = Date.parse(parsed.data);
  if (Number.isFinite(instant)) return { day, instant };
}

function archived(record: JsonRecord, year: number) {
  const start = eventDate(record.startDate)?.day;
  const end = eventDate(record.endDate)?.day;
  return start !== undefined && end !== undefined && start <= end && Number(end.slice(0, 4)) < year;
}

function resolvesToId(value: unknown, sourceUrl: string, id: string) {
  return typeof value === "string" && URL.parse(value, sourceUrl)?.href === id;
}

function locality(location: unknown) {
  if (isRecord(location) && isRecord(location.address)) return location.address.addressLocality;
}

function performerNames(value: unknown) {
  if (value === undefined) return [];
  const members: unknown[] = Array.isArray(value) ? value : [value];
  if (members.length > MAX_RECORDS) return;
  const raw: string[] = [];
  for (const item of members) {
    const name = label.safeParse(isRecord(item) ? item.name : item);
    if (!name.success) return;
    raw.push(name.data);
  }
  const quality = validateGenericLineup(raw);
  if (!quality.warnings.length && quality.names.length === raw.length) return quality.names;
}

/** Re-read fields from the unique approved Event in an independently dated captured document. */
export function readStructuredEvent(
  html: CheerioAPI,
  sourceUrl: string,
  interval: Interval,
  { id, name }: z.infer<typeof structuredEventAuthority>,
) {
  if (id.split("#", 1)[0] !== sourceUrl) return invalid;
  const records = readDocumentRecords(html);
  if (!records) return invalid;
  const pinned = records.filter((record) => resolvesToId(record["@id"], sourceUrl, id));
  const events = records.filter((record) => isEvent(record) && !archived(record, interval.year));
  if (!pinned.length && !events.length) return absent;
  const [event] = pinned;
  const start = eventDate(event?.startDate);
  const end = eventDate(event?.endDate);
  if (
    pinned.length !== 1 ||
    events.length !== 1 ||
    events[0] !== event ||
    !schemaNames(event["@type"]).some(
      (type) => type === "Event" || type === "MusicEvent" || type === "Festival",
    ) ||
    event.superEvent !== undefined ||
    event["@reverse"] !== undefined ||
    event.name !== name ||
    (event.eventStatus !== undefined &&
      (typeof event.eventStatus !== "string" ||
        !schemaNames(event.eventStatus).includes("EventScheduled"))) ||
    (event.url !== undefined && !resolvesToId(event.url, sourceUrl, sourceUrl)) ||
    start?.day !== interval.startDate ||
    end?.day !== interval.endDate ||
    end.day < start.day ||
    (start.instant !== undefined && end.instant !== undefined && end.instant < start.instant)
  )
    return invalid;
  const city = label.optional().safeParse(locality(event.location));
  const lineup = performerNames(event.performer);
  if (!city.success || !lineup) return invalid;
  return { status: "verified", city: city.data, lineup, excerpt: [id, name].join(" | ") } as const;
}
