import { z } from "zod";
import { readSmallJson } from "@/lib/bounded-json";
import { ANALYTICS_CONSENT_HEADER } from "@/lib/privacy-analytics.mjs";
import { database } from "@/lib/database";
import { countedPath } from "@/lib/page-view-path";
import { PRODUCT_EVENT_TYPE } from "@/lib/product-events";
import { createProductEventLimiter, parseProductEvent } from "@/lib/product-event-ingestion";

export const dynamic = "force-dynamic";
const pageView = z
  .object({
    path: z
      .string()
      .regex(/^\/(?!\/)/)
      .max(512)
      .refine((value) => !/[?#]/.test(value)),
    locale: z.enum(["en", "de", "ru"]),
  })
  .strict();
const responseHeaders = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

const { sql } = database.raw;
const { AnalyticsDaily, ProductEventDaily } = database.orm.public;
const allowProductEvent = createProductEventLimiter();

function utcDay() {
  return new Date().toISOString().slice(0, 10);
}

async function ingestProductEvent(request: Request) {
  const headers = request.headers;
  if (process.env.PRODUCT_EVENTS_ENABLED !== "true") {
    return new Response(null, { status: 204, headers: responseHeaders });
  }
  if (headers.get("sec-fetch-site") !== "same-origin")
    return new Response(null, { status: 403, headers: responseHeaders });
  if (!allowProductEvent(Date.now()))
    return new Response(null, { status: 429, headers: responseHeaders });
  const payload = await parseProductEvent(request);
  if (!payload) return new Response(null, { status: 400, headers: responseHeaders });
  const day = utcDay();
  const counted = sql`
    INSERT INTO "ProductEventDaily" (day, event, locale, count)
    VALUES (${day}::date, ${payload.event}::"ProductEvent", ${payload.locale}, 1)
    ON CONFLICT (day, event, locale) DO UPDATE SET count = "ProductEventDaily".count + 1
  `;
  await database.execute(counted.affectedCount().build());
  return new Response(null, { status: 204, headers: responseHeaders });
}

export async function POST(request: Request) {
  if (
    request.headers.get(ANALYTICS_CONSENT_HEADER) !== "1" ||
    request.headers.get("dnt") === "1" ||
    request.headers.get("sec-gpc") === "1"
  ) {
    return new Response(null, { status: 204, headers: responseHeaders });
  }
  if (
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === PRODUCT_EVENT_TYPE
  ) {
    return ingestProductEvent(request);
  }
  if (request.headers.get("sec-fetch-site") === "cross-site")
    return Response.json(
      { error: "Cross-site beacons are not accepted." },
      { status: 403, headers: responseHeaders },
    );
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json"))
    return Response.json(
      { error: "Content-Type must be application/json." },
      { status: 415, headers: responseHeaders },
    );
  const parsed = pageView.safeParse(await readSmallJson(request));
  if (!parsed.success)
    return Response.json(
      { error: "Invalid page view." },
      { status: 400, headers: responseHeaders },
    );
  const day = utcDay();
  const { locale } = parsed.data;
  const path = await countedPath(database, parsed.data.path);
  const counted = sql`
    INSERT INTO "AnalyticsDaily" (id, day, path, locale, views, "updatedAt")
    VALUES (gen_random_uuid(), ${day}::date, ${path}, ${locale}, 1, now() AT TIME ZONE 'UTC')
    ON CONFLICT (day, path, locale)
      DO UPDATE SET views = "AnalyticsDaily".views + 1, "updatedAt" = EXCLUDED."updatedAt"
  `;
  await database.execute(counted.affectedCount().build());
  return new Response(null, { status: 204, headers: responseHeaders });
}

export async function GET(request: Request) {
  const token = process.env.ANALYTICS_OPERATOR_TOKEN;
  if (!token || request.headers.get("authorization") !== `Bearer ${token}`)
    return Response.json({ error: "Unauthorized." }, { status: 401, headers: responseHeaders });
  const url = new URL(request.url);
  const days = Math.min(
    Math.max(Number.parseInt(url.searchParams.get("days") ?? "7", 10) || 7, 1),
    90,
  );
  const since = new Date();
  since.setUTCHours(0, 0, 0, 0);
  since.setUTCDate(since.getUTCDate() - days + 1);
  const firstDay = since.toISOString().slice(0, 10);
  if (url.searchParams.get("kind") === "product-events") {
    const counts = await ProductEventDaily.where((row) => row.day.gte(firstDay))
      .orderBy([(row) => row.day.asc(), (row) => row.event.asc(), (row) => row.locale.asc()])
      .all();
    return Response.json(
      { since: since.toISOString(), days, counts },
      { headers: responseHeaders },
    );
  }
  const rows = await AnalyticsDaily.where((row) => row.day.gte(firstDay))
    .orderBy([(row) => row.day.asc(), (row) => row.path.asc()])
    .all();
  return Response.json(
    {
      since: since.toISOString(),
      days,
      totalViews: rows.reduce((sum, row) => sum + row.views, 0),
      counts: rows,
    },
    { headers: responseHeaders },
  );
}
