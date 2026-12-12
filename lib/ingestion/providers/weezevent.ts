import { z } from "zod";
import { load } from "cheerio";

const label = z
  .string()
  .regex(/^[^\p{Cc}<>]{1,200}$/u)
  .refine((value) => value.trim() === value);
export const weezeventScope = z.strictObject({
  provider: z.literal("weezevent"),
  editionYear: z.int().min(2000).max(2100),
  eventId: z.int().positive(),
  widget: z.uuidv4(),
  eventName: label,
  category: label,
  subcategory: label,
  rate: label,
});
export type WeezeventScope = z.infer<typeof weezeventScope>;

const widgetAction = "https://www.weezevent.com/widget_billeterie.php";
export function weezeventRoutes(input: WeezeventScope) {
  const { widget, eventId } = weezeventScope.parse(input);
  return {
    widgetUrl: "https://api.weezevent.com/ticket/widgets/" + widget,
    stockUrl:
      widgetAction +
      "?id_evenement=" +
      eventId +
      "&widget_key=" +
      widget +
      "&locale=en_GB&color_primary=000000",
  };
}
const timestamp = z.iso.datetime({ offset: true });
export const isWeezeventStart = (value: unknown, year: number): value is string =>
  typeof value === "string" && value.startsWith(year + "-") && timestamp.safeParse(value).success;
const text = (s: string) => s.replace(/\s+/g, " ").trim();
/** Validate the public initial-render action before forwarding its unchanged
 * provider-issued token. This never constructs a token or selects a ticket. */
export function weezeventRenderAction(
  data: any,
  { widget, eventId, eventName, editionYear }: WeezeventScope,
): {
  token: string;
  meta: {
    widget: string;
    eventId: number;
    name: string;
    status: string;
    startDate: string;
    currency: string;
  };
} {
  const fail = () => {
    throw new Error("Weezevent public initial-render contract or event identity changed");
  };
  if (
    data?.widget_key !== widget ||
    !Array.isArray(data.widget_events) ||
    data.widget_events.length > 10
  )
    return fail();
  const widgets = data.widget_events.filter((w: any) => w?.widget_event_key === widget);
  const event = widgets[0]?.event;
  if (
    widgets.length !== 1 ||
    event?.id !== eventId ||
    event.name !== eventName ||
    event.status !== "published" ||
    event.publication_status !== "published" ||
    event.time_status !== "upcoming" ||
    event.currency !== "EUR" ||
    !isWeezeventStart(event.start_date, editionYear) ||
    event.sale_start_date !== null ||
    event.sale_end_date !== null
  )
    return fail();
  const step = data.first_step,
    actions = step?.data?.actions;
  if (
    step?.slug !== "4-redirect" ||
    step.is_final !== true ||
    !Array.isArray(actions) ||
    actions.length !== 1 ||
    actions[0]?.action !== "form" ||
    !Array.isArray(actions[0].args) ||
    actions[0].args.length !== 1
  )
    return fail();
  const action = actions[0].args[0],
    q = action?.query;
  if (
    action?.url !== widgetAction ||
    !q ||
    Object.keys(q).sort().join() !== "color_primary,id_evenement,locale,widget_key" ||
    String(q.id_evenement) !== String(eventId) ||
    q.widget_key !== widget ||
    q.locale !== "en_GB" ||
    q.color_primary !== "000000" ||
    !action.parameters ||
    Object.keys(action.parameters).join() !== "token"
  )
    return fail();
  const token = action.parameters.token;
  if (
    typeof token !== "string" ||
    token.length > 5000 ||
    !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)
  )
    return fail();
  let claims;
  try {
    claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
  } catch {
    return fail();
  }
  // HTTPS API is the issuer/trust boundary. Never alter/sign the token. Claims
  // only bind this anonymous public render to the reviewed event and no inputs.
  const keys = [
    "iat",
    "nbf",
    "exp",
    "iss",
    "sub",
    "rank",
    "access",
    "event_id",
    "widget_key",
    "widget_data",
  ]
    .sort()
    .join();
  if (
    !claims ||
    Object.keys(claims).sort().join() !== keys ||
    claims.event_id !== eventId ||
    claims.widget_key !== widget ||
    claims.rank !== 1 ||
    claims.access !== true ||
    !claims.widget_data ||
    typeof claims.widget_data !== "object" ||
    Array.isArray(claims.widget_data) ||
    Object.keys(claims.widget_data).length ||
    !Number.isFinite(claims.exp) ||
    !Number.isFinite(claims.nbf) ||
    !Number.isFinite(claims.iat) ||
    claims.exp <= Date.now() / 1000 ||
    claims.nbf > Date.now() / 1000 + 5 ||
    claims.iat > Date.now() / 1000 + 5
  )
    return fail();
  return {
    token,
    meta: {
      widget,
      eventId: event.id,
      name: event.name,
      status: event.status,
      startDate: event.start_date,
      currency: event.currency,
    },
  };
}

// Bind the ordinary rate to its actual category hierarchy, not seeded IDs.
export function weezeventRate($: ReturnType<typeof load>, pin: WeezeventScope) {
  const category = $(".billetterie_tb_titre_categorie").filter(
    (_, el) => text($(el).text()) === pin.category,
  );
  const standard = $(".billetterie_tb_titre_sous_categorie").filter(
    (_, el) => text($(el).text()) === pin.subcategory,
  );
  const rows = $("table.ticket_table tr").filter(
    (_, el) => text($(el).find(".billetterie_tb_nom").text()) === pin.rate,
  );
  const table = rows.closest("table.ticket_table");
  const categoryId = category.attr("data-id"),
    standardId = standard.attr("data-id"),
    rateId = rows.attr("data-id");
  if (
    category.length !== 1 ||
    standard.length !== 1 ||
    table.length !== 1 ||
    rows.length !== 1 ||
    ![categoryId, standardId, rateId].every((id) => id && /^[1-9]\d{0,11}$/.test(id)) ||
    !standard.hasClass(`p_${categoryId}`) ||
    !table.hasClass(`p_${standardId}`) ||
    table.attr("id") !== `ticket_table_${rateId}`
  )
    throw new Error("Weezevent ordinary stock table/category missing or duplicated");
  return { category, standard, table, row: rows, rateId };
}

/** Reduce before persistence: keep actual provider DOM, not form/session/token,
 * customer or unrelated-category data. Preserve visibility and disabled state. */
export function reduceWeezeventDocument(body: string, pin: WeezeventScope): string {
  const $ = load(body);
  const { category: dayHeader, standard: standardHeader, table } = weezeventRate($, pin);
  const blocked =
    "[hidden],[inert],[aria-hidden='true'],[disabled],[aria-disabled='true'],.disabled,.hidden,.is--hidden,.d-none";
  for (const el of [table, dayHeader, standardHeader]) {
    if (
      el.is(blocked) ||
      el.parents(blocked).length ||
      el
        .add(el.parents())
        .toArray()
        .some((e) => /display\s*:\s*none|visibility\s*:\s*hidden/i.test($(e).attr("style") ?? ""))
    )
      throw new Error("Weezevent ordinary stock table/category is hidden");
  }
  const nodes = [dayHeader.clone(), standardHeader.clone(), table.clone()];
  const allowed = new Set([
    "id",
    "class",
    "data-id",
    "data-value",
    "data-ticket_id",
    "data-prix",
    "data-prix-affiche",
    "name",
    "value",
    "disabled",
    "hidden",
    "inert",
    "aria-disabled",
    "aria-hidden",
    "selected",
    "style",
  ]);
  for (const root of nodes) {
    root
      .find("script,style,input,form,textarea,button,iframe,template,noscript,a,img,svg")
      .remove();
    const elements = root.find("*").add(root);
    elements
      .contents()
      .filter((_, node) => node.type === "comment")
      .remove();
    for (const e of elements.toArray())
      for (const attr of Object.keys("attribs" in e ? e.attribs : {}))
        if (!allowed.has(attr)) $(e).removeAttr(attr);
  }
  return nodes.map((n) => $.html(n)).join("\n");
}

export type WeezeventTransport = {
  fetchWithRetry: (url: string, headers: Record<string, string>) => Promise<Response>;
  fetchOnce: (url: string, init: RequestInit) => Promise<Response>;
  readText: (response: Response) => Promise<string>;
};
// Only the initial public document is returned. Issued tokens and hidden form
// state are excluded from the normalized source envelope.
export async function fetchWeezeventStock(
  input: WeezeventScope,
  { fetchOnce, fetchWithRetry, readText }: WeezeventTransport,
  kind = "weezevent-public-initial-render-v1",
): Promise<{ response: Response } | { html: string }> {
  const pin = weezeventScope.parse(input);
  const { widgetUrl, stockUrl } = weezeventRoutes(pin);
  const meta = await fetchWithRetry(widgetUrl, {
    accept: "application/json",
    "accept-language": "en-GB",
  });
  if (!meta.ok) return { response: meta };
  if (meta.url && meta.url !== widgetUrl)
    throw new Error("Weezevent public widget metadata redirected");
  if (!/^application\/json\b/i.test(meta.headers.get("content-type") ?? ""))
    throw new Error("Weezevent public widget metadata media type changed");
  const action = weezeventRenderAction(JSON.parse(await readText(meta)), pin);
  // One read-only document-render POST, no blind retry. Never forward the
  // primary's authorization/cookies or follow a token-bearing redirect.
  const render = await fetchOnce(stockUrl, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
    headers: {
      accept: "text/html",
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": "LoudWeekendBot/1.1 (+https://loudweekend.eu/; public festival-data monitor)",
    },
    body: new URLSearchParams({ token: action.token }).toString(),
  });
  if (!render.ok) return { response: render };
  if (render.url && render.url !== stockUrl)
    throw new Error("Weezevent public initial render redirected");
  if (!/^text\/html\b|^application\/xhtml\+xml\b/i.test(render.headers.get("content-type") ?? ""))
    throw new Error("Weezevent public initial render media type changed");
  const html = JSON.stringify({
    kind,
    apiUrl: widgetUrl,
    renderUrl: stockUrl,
    meta: action.meta,
    html: reduceWeezeventDocument(await readText(render), pin),
  });
  return { html };
}
