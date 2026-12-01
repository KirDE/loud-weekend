import { load } from "cheerio";
import type { FestivalSource } from "../types.ts";

export const LEYENDAS_ORIGIN = "https://www.leyendasdelrockfestival.com";
export const LEYENDAS_DOCUMENTS = "leyendas-official-news-v1";
export const LEYENDAS_ARTIST_REVIEW =
  "Agent review required before Leyendas lineup-triggered provider activity";
type Document = { url: string; html: string };
const attr = (tag: string, key: string) =>
  tag
    .match(new RegExp(`(?:^|\\s)${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"))
    ?.slice(1)
    .find((v) => v !== undefined);
const text = (html: string) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/\s+/g, " ")
    .trim();
const clean = (html: string) =>
  html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|nav|header|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
function trusted(url: string, path?: string): boolean {
  try {
    const u = new URL(url);
    return (
      u.origin === LEYENDAS_ORIGIN &&
      !u.search &&
      !u.hash &&
      !u.username &&
      !u.password &&
      (!path || u.pathname === path)
    );
  } catch {
    return false;
  }
}
export function isLeyendasSource(source: FestivalSource): boolean {
  return (
    source.festivalSlug === "leyendas-del-rock" &&
    trusted(source.fetchUrl ?? source.url, "/") &&
    source.strategies.includes("official_markup")
  );
}
export function leyendasLinkedRoute(html: string, path: string): boolean {
  return [
    ...html
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
      .matchAll(/<a\b([^>]*)>/gi),
  ].some((m) => {
    try {
      return trusted(new URL(attr(m[1], "href") ?? "", LEYENDAS_ORIGIN).href, path);
    } catch {
      return false;
    }
  });
}
function edition(title: string, year: number): boolean {
  const years = title.replace(/\bSince\s+20\d{2}\b/gi, "").match(/\b20\d{2}\b/g) ?? [];
  return (
    /Leyendas\s+del\s+Rock/i.test(title) &&
    years.length > 0 &&
    years.every((y) => Number(y) === year)
  );
}
export function leyendasNewsLinks(html: string, source: FestivalSource): string[] {
  const links: string[] = [];
  for (const m of clean(html).matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    if (
      !/<h2\b[^>]*class=["'][^"']*\blc_post_title\b/i.test(m[2]) ||
      !edition(text(m[2]), source.editionYear)
    )
      continue;
    try {
      const url = new URL(attr(m[1], "href") ?? "", LEYENDAS_ORIGIN);
      if (trusted(url.href) && /^\/[a-z0-9-]+\/$/.test(url.pathname) && !links.includes(url.href))
        links.push(url.href);
    } catch {
      /* not a fetch target */
    }
  }
  return links;
}
function artist(value: string): string | undefined {
  const label = text(value);
  if (
    !label ||
    label.length > 100 ||
    /\b20\d{2}\b|[:!?€]|\b(?:bandas|grupos|artistas|cartel|entradas|abonos)\b/i.test(label)
  )
    return undefined;
  return label === label.toLocaleUpperCase()
    ? label
        .split(" ")
        .map((word, index) => {
          const lower = word.toLocaleLowerCase();
          return index && ["and", "of", "the", "del", "de"].includes(lower)
            ? lower
            : word[0].toLocaleUpperCase() + lower.slice(1);
        })
        .join(" ")
    : label;
}

// The lineup announcement names the top acts in prose, but the poster may
// contain additional names. Only recognize an explicit, bounded billing sentence.
function announcedHeadliners(
  paragraphs: string[],
): { names: string[]; evidence: string } | undefined {
  const opening =
    /^(?:Finalmente )?la jornada del [\p{L}]+ estará encabezada por la triple entente formada por /iu;
  const closing =
    /, quienes harán shows completos y se unen así a (.+?) en la cúspide del cartel\.$/iu;
  const matches = paragraphs.filter((p) => opening.test(p) && closing.test(p));
  if (matches.length !== 1) return undefined;
  const evidence = matches[0];
  const ending = closing.exec(evidence);
  if (!ending) return undefined;
  // The text may insert a descriptive Grammy aside after the first act.
  const day = evidence
    .slice(0, ending.index)
    .replace(opening, "")
    .replace(/, nominad[oa]s? por (?:primera|segunda|tercera) vez a los Grammy,/iu, ",");
  const groups = [day, ending[1]].map((list) => /^([^,]+), ([^,]+) y ([^,]+)$/u.exec(list));
  const names = groups.flatMap((group) => (group?.slice(1) ?? []).map(artist));
  const valid = names.filter((name) => name !== undefined);
  if (valid.length !== 6) return undefined;
  if (new Set(valid.map((name) => name.toLocaleLowerCase())).size !== valid.length)
    return undefined;
  return { names: valid, evidence };
}

// Headlines and explicitly enumerated prose are announcements, not a ranked
// full bill. Image-only support and poster billing stay independently verified
// in the catalogue; unfamiliar announcement titles return to review.
export function leyendas(html: string, source: FestivalSource) {
  if (!isLeyendasSource(source)) return undefined;
  let data: { kind: string; home: string; news: string; tickets: string; posts: Document[] };
  try {
    data = JSON.parse(html);
  } catch {
    return undefined;
  }
  if (
    data.kind !== LEYENDAS_DOCUMENTS ||
    typeof data.home !== "string" ||
    typeof data.news !== "string" ||
    typeof data.tickets !== "string" ||
    !Array.isArray(data.posts)
  )
    return undefined;
  const newsTitle = text(clean(data.news).match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? "");
  if (newsTitle !== "NOTICIAS") return undefined;
  const title = text(data.home.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
  if (!edition(title, source.editionYear)) return undefined;
  const headliners: string[] = [],
    lineup: string[] = [],
    excerpts: string[] = [],
    warnings: string[] = [];
  const headlinerSources = new Set<string>();
  const links = leyendasNewsLinks(data.news, source);
  if (links.length > 8)
    warnings.push(
      "Leyendas current-edition news exceeds the bounded discovery limit; review remaining announcements",
    );
  for (const post of data.posts) {
    if (!post || typeof post.html !== "string" || !links.includes(post.url) || !trusted(post.url))
      return undefined;
    const h = clean(post.html),
      heading = text(
        h.match(
          /<h1\b[^>]*class=["'][^"']*\btitle_full_color\b[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i,
        )?.[1] ?? "",
      );
    if (!edition(heading, source.editionYear)) {
      warnings.push("Leyendas linked article does not confirm the configured edition");
      continue;
    }
    const body = h.split(/<div\b[^>]*\bid=["']sidebar["']/i)[0];
    const paragraphs = [
      ...body.matchAll(
        /<p\b[^>]*class=["'][^"']*\bwp-block-paragraph\b[^"']*["'][^>]*>([\s\S]*?)<\/p>/gi,
      ),
    ].map((m) => text(m[1]));
    if (
      /cancelad|cancelaci[oó]n|no actuar|no tocar|sustitui|se cae|retirad/i.test(
        heading + " " + paragraphs.join(" "),
      )
    ) {
      warnings.push("Leyendas cancellation or replacement announcement requires review");
      continue;
    }
    if (
      /^Vuelve el Tour de Latinoamérica de Leyendas Del Rock 20\d{2}$/iu.test(heading) &&
      paragraphs.length === 9 &&
      [
        new RegExp(
          "^LATINOAMÉRICA! @TourConcerts te lleva a Villena con una experiencia pensada " +
            "para disfrutar los [0-9]+ días del Leyendas Del Rock de la forma más c[oó]moda posible\\.$",
          "iu",
        ),
        /^\d+ noches de hotel en [\p{L} ]+$/iu,
        /^Desayuno buffet diario$/iu,
        /^Traslados privados diarios al festival$/iu,
        /^Entrada oficial para los \d+ días$/iu,
        /^Asistencia médica durante el viaje$/iu,
        /^Guía acompañante y obsequio exclusivo$/iu,
        new RegExp(
          "^Porque no todos vivimos los festivales de la misma manera\\. " +
            "Y esta también es una forma de vivir el Leyendas\\.$",
          "iu",
        ),
        /^Único Tour Oficial con Tour Concerts\.$/iu,
      ].every((pattern, index) => pattern.test(paragraphs[index]))
    )
      continue;
    if (/^Cartel Completo Leyendas Del Rock 20\d{2}$/iu.test(heading)) {
      const confirmed = announcedHeadliners(paragraphs);
      if (confirmed) {
        headliners.push(...confirmed.names);
        headlinerSources.add(post.url);
        excerpts.unshift(post.url + ": " + confirmed.evidence);
      }
      warnings.push(
        "Leyendas full-bill announcement requires review of names not confirmed in text",
      );
      continue;
    }
    const lead = heading.match(
      /^(.+?)\s+(?:CONFIRMAD[OA]S?|REVENTAR[ÁA]N?|ENCABEZAR[ÁA]|SE INCORPORA|SE SUMA)(?=\s|$)/i,
    );
    const name = lead && artist(lead[1]);
    if (!name) {
      warnings.push("Leyendas current announcement needs textual or image review: " + heading);
      continue;
    }
    const explicitHeadliner =
      /\bENCABEZAR[ÁA](?=\s|$)/i.test(heading) &&
      paragraphs.some((p) => /\bheadliner\b|cabeza de cartel/i.test(p));
    (explicitHeadliner ? headliners : lineup).push(name);
    if (explicitHeadliner) headlinerSources.add(post.url);
    for (const paragraph of paragraphs) {
      if (!/^A este nuevo anuncio de bandas se unen\b/i.test(paragraph)) continue;
      for (const m of paragraph.matchAll(
        /\p{Extended_Pictographic}\uFE0F?\s+([^,.;!?]+)(?=[,.;!?]|$)/gu,
      )) {
        const support = artist(m[1]);
        if (support) lineup.push(support);
      }
    }
    excerpts.push(post.url + ": " + heading);
  }
  if (links.slice(0, 8).some((url) => !data.posts.some((p) => p.url === url)))
    warnings.push("Leyendas current-edition article was not fetched");
  const $tickets = load(data.tickets);
  // Ignore inert comments before locating either serialized heading boundary.
  $tickets("*")
    .add($tickets.root())
    .contents()
    .filter((_, node) => node.type === "comment")
    .remove();
  $tickets(
    "script, style, template, noscript, nav, header, footer, [hidden], [inert], [aria-hidden='true']",
  ).remove();
  $tickets("[style]").each((_, element) => {
    if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test($tickets(element).attr("style") ?? ""))
      $tickets(element).remove();
  });
  // Disabled controls cannot authorize a sale, but visible disabled notices
  // can still contradict it. Mark links before slicing away ancestor markup.
  const disabled = "[disabled], [aria-disabled='true']";
  $tickets("a").each((_, element) => {
    const link = $tickets(element);
    if (link.is(disabled) || link.parents(disabled).length) link.attr("aria-disabled", "true");
  });
  $tickets("br").replaceWith(" ");
  const ticketTitle = text($tickets("title").text());
  let ticketsUrl: string | undefined,
    ticketStatus: "available" | undefined,
    ticketsExcerpt: string | undefined;
  if (edition(ticketTitle, source.editionYear)) {
    // Only one current ordinary-pass section, never hidden copies, campsite
    // products, a stale anniversary banner or disabled purchase controls.
    const headings = $tickets("h2").filter((_, element) =>
      /^ABONO LEYENDAS DEL ROCK$/i.test(text($tickets(element).text())),
    );
    if (headings.length === 1) {
      // Stop at the next product heading anywhere in document order, not
      // only a sibling. Theme layout wrappers can nest later product sections.
      const serialized = $tickets.html(),
        heading = headings.first().toString();
      const after = serialized.slice(serialized.indexOf(heading) + heading.length);
      const boundary = after.search(/<h2\b/i);
      const $pass = load(boundary < 0 ? after : after.slice(0, boundary));
      // DOM text joins adjacent boxes. Preserve their boundaries without
      // splitting words across ordinary inline formatting.
      const blockElements =
        "address, article, aside, blockquote, div, dl, dt, dd, fieldset, figure, " +
        "figcaption, h1, h3, h4, h5, h6, hr, li, main, ol, p, pre, section, " +
        "table, td, th, tr, ul";
      $pass(blockElements + ", [style]").each((_, element) => {
        const box = $pass(element);
        const display = box
          .css("display")
          ?.replace(/\s*!important\s*$/i, "")
          .trim();
        const separatesText = display
          ? /^(?:(?:inline-)?(?:block|flex|grid|table)|flow-root|list-item|table-cell|table-row)$/i.test(
              display,
            )
          : box.is(blockElements);
        if (separatesText) {
          box.before(" ").after(" ");
        }
      });
      const prose = $pass.root().text().replace(/\s+/g, " ").trim();
      const buy = $pass("a[href]").filter((_, element) => {
        const link = $pass(element);
        if (
          text(link.text()) !== "COMPRAR ABONO" ||
          link.is("[disabled], [aria-disabled='true']") ||
          link.parents("[disabled], [aria-disabled='true']").length
        )
          return false;
        try {
          const target = new URL(link.attr("href") ?? "");
          return (
            target.origin === "https://www.enterticket.es" &&
            /^\/eventos\/leyendas-del-rock-\d+$/.test(target.pathname) &&
            !target.search &&
            !target.hash &&
            !target.username &&
            !target.password
          );
        } catch {
          return false;
        }
      });
      if (
        buy.length === 1 &&
        /Ya se pueden adquirir los abonos para la [IVXLCDM]+ edici[oó]n de Leyendas del Rock/i.test(
          prose,
        ) &&
        !/agotad|sold out|cancelad|no disponibles/i.test(prose)
      ) {
        ticketsUrl = LEYENDAS_ORIGIN + "/tickets/";
        ticketStatus = "available";
        ticketsExcerpt =
          ticketTitle +
          "; " +
          prose.slice(0, 250) +
          "; enabled official COMPRAR ABONO: " +
          buy.attr("href");
      }
    }
  }
  if (!ticketStatus)
    warnings.push(
      "Leyendas current ordinary admission stock requires review; no festival sellout inferred",
    );
  const unique = (names: string[]) => [
    ...new Map(names.map((name) => [name.toLocaleLowerCase(), name])).values(),
  ];
  const top = unique(headliners),
    support = unique(lineup).filter(
      (name) => !top.some((h) => h.toLocaleLowerCase() === name.toLocaleLowerCase()),
    );
  if (top.length || support.length) warnings.push(LEYENDAS_ARTIST_REVIEW);
  return {
    editionYear: source.editionYear,
    ...(top.length ? { headliners: top } : {}),
    // Do not attribute a combined list of headliners to just one of its articles.
    headlinersSourceUrl: headlinerSources.size === 1 ? [...headlinerSources][0] : undefined,
    ...(support.length ? { lineup: support } : {}),
    artistListMode: "additive" as const,
    lineupScope: "announcement" as const,
    ...(top.length || support.length ? { status: "partial" as const } : {}),
    ticketsUrl,
    ticketStatus,
    ticketsExcerpt,
    excerpt: excerpts.join("; ").slice(0, 500) || ticketTitle,
    ...(warnings.length ? { warnings: [...new Set(warnings)] } : {}),
  };
}
