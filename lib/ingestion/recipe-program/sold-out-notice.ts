import type { AnyNode } from "domhandler";
import { blockElements } from "../rendered-ticket-text.ts";
import { admissionVisible } from "../recipes/admission-evidence.ts";
import { loadPage } from "../recipes/page-branches.ts";
import type { FestivalCandidate, FieldEvidence } from "../types.ts";
import type { RecipeProgramDocument } from "./protocol.ts";
import { storedVerificationDiagnostic } from "./withheld-candidate.ts";

/** Words of one language, written as plain() returns them. Each entry is a part of a regular expression. */
type Words = {
  all: string;
  /** A ticket for the whole festival, and any ticket. */
  pass: string;
  ticket: string;
  of: string;
  article: string;
  event: string;
  be: string;
  adverb: string;
  sold: string;
  we: string;
  condition: string;
  /** What follows leaves some tickets out: "sold out, except VIP". */
  except: string;
  but: string;
  /** The notice is about one day or seller: "sold out, at our reseller only". */
  only: string;
  at: string;
};

const languages: Words[] = [
  // English
  {
    all: "all(?: the| our| available| remaining)*",
    pass: "festival (?:tickets?|pass(?:es)?)",
    ticket: "tickets|passes",
    of: "for|to|of",
    article: "the|this|our|this year s",
    event: "festival|event|edition",
    be: "is|are|was|were|has been|have been",
    adverb: "unfortunately|sadly|now|already|officially|completely|totally|fully|again",
    sold: "sold out",
    we: "we are|we re",
    condition: "if|when|once|until|unless|before|should|as soon as|in case",
    except: "except|excluding|excepting|apart from|aside from|other than|with the exception",
    but: "but|however",
    only: "only",
    at: "at|on|in|via|through|from",
  },
  // German
  {
    all: "alle(?: unsere| verfugbaren| zur verfugung stehenden)*",
    pass: "festival ?(?:tickets?|passe?|karten)",
    ticket: "tickets|karten|eintrittskarten",
    of: "fur|zum|zu",
    article: "das|die|der|dem|unser|dieses|das diesjahrige",
    event: "festival|ausgabe|veranstaltung|open air",
    be: "ist|sind|war|waren",
    adverb: "leider|bereits|schon|jetzt|nun|restlos|komplett|vollstandig|offiziell|wieder",
    sold: "ausverkauft|vergriffen|sold out",
    we: "wir sind",
    condition: "wenn|falls|sobald|sollten?|bis|bevor|solange",
    except: "ausser|ausgenommen|mit ausnahme|abgesehen von",
    but: "aber|jedoch|doch",
    only: "nur",
    at: "bei|am|an|im|in|uber",
  },
  // French
  {
    all: "(?:tous|toutes)(?: les| nos)?",
    pass: "(?:billets|pass|forfaits) (?:du )?festival",
    ticket: "billets|places|pass|tickets",
    of: "pour|du|de|au",
    article: "le|la|l|les|notre|cette|ce",
    event: "festival|edition|evenement",
    be: "est|sont|a ete|ont ete|affiche(?:nt)?",
    adverb: "malheureusement|deja|desormais|totalement|completement|officiellement",
    sold: "complete?s?|epuisee?s?|vendue?s|sold out|(?:a )?guichets fermes",
    we: "nous sommes",
    condition: "si|quand|lorsque|des que|une fois|jusqu|avant",
    except: "sauf|excepte|a l exception|hormis|hors|a part",
    but: "mais",
    only: "seulement|uniquement",
    at: "chez|sur|a|via|le",
  },
  // Spanish
  {
    all: "tod[oa]s(?: l[oa]s| nuestr[oa]s)?",
    pass: "abonos|entradas (?:del|de) festival",
    ticket: "entradas|tickets|boletos|localidades",
    of: "para|del?|al",
    article: "el|la|los|las|nuestro|este|esta",
    event: "festival|edicion|evento",
    be: "esta|estan|ha sido|han sido|(?:se )?han?",
    adverb: "lamentablemente|desgraciadamente|ya|completamente|totalmente|oficialmente",
    sold: "agotad[oa]s?|vendid[oa]s?|sold out",
    we: "estamos|hemos",
    condition: "si|cuando|hasta|antes|una vez|en cuanto",
    except: "salvo|excepto|a excepcion|menos",
    but: "pero",
    only: "solo|solamente|unicamente",
    at: "en|via|el",
  },
  // Italian
  {
    all: "tutt[ie](?: i| gli| le| i nostri)?",
    pass: "abbonamenti|biglietti del festival",
    ticket: "biglietti|tickets?",
    of: "per|del|di|al|dell",
    article: "il|la|i|gli|le|l|questo|questa|il nostro",
    event: "festival|edizione|evento",
    be: "e|sono|e stato|sono stati",
    adverb: "purtroppo|gia|ormai|completamente|ufficialmente",
    sold: "sold out|esaurit[aeio]|tutto esaurito",
    we: "siamo",
    condition: "se|quando|fino|prima|una volta|appena",
    except: "tranne|eccetto|ad eccezione|salvo|esclusi",
    but: "ma|pero",
    only: "solo|soltanto|unicamente",
    at: "su|da|presso|in|via|il",
  },
  // Dutch
  {
    all: "alle(?: beschikbare)?",
    pass: "festival ?(?:tickets|kaarten)|combitickets",
    ticket: "tickets|kaarten|kaartjes",
    of: "voor|van",
    article: "het|de|ons|onze|dit|deze",
    event: "festival|editie|evenement",
    be: "is|zijn|was|waren",
    adverb: "helaas|al|nu|reeds|inmiddels|volledig|compleet|officieel|weer",
    sold: "uitverkocht|sold out",
    we: "we zijn|wij zijn",
    condition: "als|wanneer|zodra|indien|tot|voordat",
    except: "behalve|uitgezonderd|met uitzondering",
    but: "maar",
    only: "alleen|enkel",
    at: "bij|op|in|via",
  },
  // Polish
  {
    all: "wszystkie(?: dostepne)?",
    pass: "karnety(?: festiwalowe)?|bilety festiwalowe",
    ticket: "bilety|karnety|wejsciowki",
    of: "na|do",
    article: "nasz|tegoroczny|tegoroczna",
    event: "festiwal|edycja|wydarzenie",
    be: "jest|sa|zostal|zostala|zostaly",
    adverb: "niestety|juz|calkowicie|oficjalnie",
    sold: "wyprzedan[aey]|sold out",
    we: "jestesmy",
    condition: "jesli|jezeli|gdy|kiedy|dopoki|zanim|po",
    except: "oprocz|poza|z wyjatkiem",
    but: "ale|lecz",
    only: "tylko|wylacznie",
    at: "w|u|przez",
  },
  // Finnish. The event stands before the ticket: "festivaalin liput".
  {
    all: "kaikki(?: festivaalin| tapahtuman)?",
    pass: "festivaaliliput|festariliput|festivaalipassit|festivaalin liput",
    ticket: "liput|lippumme",
    of: "vuoden",
    article: "koko|taman vuoden",
    event: "festivaali|festari|tapahtuma",
    be: "on|ovat",
    adverb: "valitettavasti|jo|nyt|kokonaan|taysin|virallisesti",
    sold: "loppuunmyyty|loppuunmyydyt|loppuunmyyt|myyty loppuun|loppu|sold out",
    we: "olemme",
    condition: "jos|kun|kunnes|ennen|mikali",
    except: "paitsi|lukuun ottamatta",
    but: "mutta",
    only: "vain|ainoastaan",
    at: "osoitteessa",
  },
  // Swedish
  {
    all: "alla(?: tillgangliga)?",
    pass: "festival(?:biljetter(?:na)?|pass(?:en)?)",
    ticket: "biljetter|biljetterna",
    of: "till|for",
    article: "arets|var",
    event: "festivalen|festival|evenemanget",
    be: "ar|har",
    adverb: "tyvarr|nu|redan|helt|officiellt",
    sold: "slutsal[dt]a?|utsal[dt]a?|salt slut|sold out",
    we: "vi ar",
    condition: "om|nar|tills|innan|sa snart",
    except: "forutom|utom|med undantag",
    but: "men",
    only: "bara|endast",
    at: "hos|pa|i|via",
  },
  // Danish and Norwegian
  {
    all: "alle(?: tilgjengelige| tilgaengelige)?",
    pass: "festival(?:billett?er(?:ne|e)?|billettene|pass)|partout ?billett?er(?:ne)?",
    ticket: "billett?er|billettene|billetterne",
    of: "til|for",
    article: "arets|var|vores",
    event: "festivalen|festival|arrangementet",
    be: "er|har",
    adverb: "dessverre|desvaerre|na|nu|allerede|helt|offisielt|officielt",
    sold: "utsolgte?|udsolgte?|sold out",
    we: "vi er|vi har",
    condition: "hvis|nar|dersom|inntil|indtil",
    except: "undtagen|bortset fra|unntatt|med unntak|bortsett fra",
    but: "men",
    only: "bare|kun",
    at: "hos|pa|i|via",
  },
  // Czech
  {
    all: "vsechny|veskere",
    pass: "permanentky|festivalove vstupenky",
    ticket: "vstupenky|listky",
    of: "na",
    article: "letosni|nas",
    event: "festival|rocnik",
    be: "je|jsou|byl|byly",
    adverb: "bohuzel|jiz|uz|zcela|oficialne",
    sold: "vyprodan[aeoy]?|sold out",
    we: "mame",
    condition: "pokud|kdyz|az|jakmile|dokud|nez",
    except: "krome|s vyjimkou|mimo",
    but: "ale",
    only: "jen|pouze",
    at: "u|v|pres",
  },
  // Portuguese
  {
    all: "todos(?: os)?",
    pass: "passes(?: gerais)?",
    ticket: "bilhetes|ingressos",
    of: "para|do|da",
    article: "o|a|os|este|esta",
    event: "festival|edicao|evento",
    be: "esta|estao|foi|foram",
    adverb: "infelizmente|ja|completamente|totalmente|oficialmente",
    sold: "esgotad[oa]s?|sold out",
    we: "estamos",
    condition: "se|quando|ate|antes|assim que",
    except: "exceto|excepto|com excecao|salvo|menos",
    but: "mas",
    only: "apenas|so|somente",
    at: "em|no|na|via",
  },
];

const letters: Record<string, string> = { ł: "l", ø: "o", æ: "ae", œ: "oe", ß: "ss", đ: "d" };
/** Lower case, without accents and punctuation, so that a rule holds one spelling of each word. */
const plain = (value: string) =>
  value
    .toLowerCase()
    .replace(/[łøæœßđ]/gu, (letter) => letters[letter])
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

// The page names the festival and its year. Both are replaced before the comparison.
const NAME = "NAME";
const YEAR = "YEAR";

const rules = languages.map(
  ({
    all,
    pass,
    ticket,
    of,
    article,
    event,
    be,
    adverb,
    sold,
    we,
    condition,
    except,
    but,
    only,
    at,
  }) => {
    const which = `(?:(?:${article}) )?`;
    const adverbs = `(?:(?:${adverb}) )*`;
    const named = `${which}${NAME}(?: (?:${event}))?(?: ${YEAR})?`;
    const whole = `(?:${named}|${which}(?:${YEAR} )?(?:${event})(?: ${YEAR})?|${which}${YEAR})`;
    const scope = `(?: (?:${of}) ${whole}| ${YEAR})`;
    const every = `(?:${all}) (?:${pass}|${ticket})${scope}?`;
    const usual = `${which}(?:(?:${pass})${scope}?|(?:${ticket})${scope})`;
    return {
      sold: new RegExp(`\\b(?:${sold})\\b`),
      condition: new RegExp(`\\b(?:${condition})\\b`),
      except: new RegExp(`\\b(?:${sold})\\b.*?\\b(?:${except})\\b(.*)`),
      but: new RegExp(`\\b(?:${sold})\\b.*?\\b(?:${but})\\b(.*)`),
      // Also the end of a compound such as "Wochenendtickets".
      anyTicket: new RegExp(`(?:${pass}|${ticket}|pass(?:es?)?)\\b`),
      part: new RegExp(
        `\\b(?:${sold}) (?:(?:${only}) (?:${of}|${at})|(?:${of}|${at})\\b.* (?:${only})$)`,
      ),
      // A title for one seller: "At our reseller only".
      seller: new RegExp(`^(?:(?:${only}) (?:${at})\\b|(?:${at})\\b.* (?:${only})$)|\\breseller`),
      notice: new RegExp(
        `^${adverbs}(?:(?:${every}|${usual}|${whole}) (?:${be}) ${adverbs}|` +
          `(?:${every}|${named}) ${adverbs}|(?:${we}) ${adverbs})(?:${sold})(?: (?:${adverb}))*$`,
      ),
    };
  },
);

/** The name as the address of the festival writes it, also without a general last word. */
function festivalName(slug: string) {
  const words = plain(slug);
  const short = words.replace(/ (?:open air|(?:metal |rock )?fest(?:ival)?)$/, "");
  return new RegExp(`\\b(?:${words}|${short})\\b(?: (?:open air|festival|fest)\\b)?`, "g");
}

const hidden = "dialog:not([open]),select,textarea";

/** Whether a block such as "@media all" or "@media screen, print" always applies to the page on a screen. */
const alwaysApplies = (selector: string) =>
  /^@media\b/iu.test(selector) &&
  selector
    .slice("@media".length)
    .split(",")
    .some((medium) => /^(?:(?:only )?(?:all|screen))?$/iu.test(medium.trim()));

/** The rules of a stylesheet without comments and without blocks for some pages only, such as print. */
function styleRules(css: string) {
  const rules: { selector: string; body: string }[] = [];
  // The open blocks, and whether the rules inside them count.
  const open: boolean[] = [];
  let selector = "";
  for (const part of css.replace(/\/\*[\s\S]*?\*\//gu, "").split(/(?=[{}])/u)) {
    const text = part.replace(/^[{}]/u, "");
    if (part.startsWith("{")) {
      if (open.every(Boolean) && !selector.startsWith("@")) rules.push({ selector, body: text });
      open.push(alwaysApplies(selector));
    } else if (part.startsWith("}")) open.pop();
    // A statement such as @import ends with a semicolon.
    if (open.every(Boolean)) selector = text.slice(text.lastIndexOf(";") + 1).trim();
  }
  return rules;
}

/** How exactly a selector names a part: first by id, then by class, attribute or state, then by element. */
function selectorWeight(selector: string): number {
  let parts = selector.replace(/\[[^\]]*\]/gu, "[]");
  // Of a list in brackets, only the most exact selector counts. The innermost list comes first.
  for (let before = ""; before !== parts;) {
    before = parts;
    parts = parts.replace(/:([\w-]+)\(([^()]*)\)/gu, (_call, name: string, list: string) => {
      if (/^where$/iu.test(name)) return "";
      if (!/^(?:is|not|has)$/iu.test(name)) return `:${name}`;
      const [first] = list.split(",").sort((a, b) => selectorWeight(b) - selectorWeight(a));
      return ` ${first}`;
    });
  }
  const count = (pattern: RegExp) => parts.match(pattern)?.length ?? 0;
  return (
    count(/#[\w-]+/gu) * 1e6 +
    count(/\.[\w-]+|\[\]|(?<!:):[\w-]+/gu) * 1e3 +
    count(/(?:^|[\s>+~(,])[a-z][\w-]*|::[\w-]+/giu)
  );
}

/**
 * Whether a property hides a part, for each part that declares it. The order is that of a browser: !important,
 * style attribute, selector, order. For display, only the parts that some declaration hides are of interest.
 */
function resolvedBy(
  html: ReturnType<typeof loadPage>,
  rules: ReturnType<typeof styleRules>,
  property: "display" | "visibility",
) {
  const pattern = `(?:^|[;\\s])${property}\\s*:\\s*([a-z-]+)[^;]*?(!\\s*important)?\\s*(?=;|$)`;
  const declared = (body: string) =>
    [...body.matchAll(new RegExp(pattern, "giu"))].map(([, value, important]) => ({
      hides: /^(?:none|hidden|collapse)$/iu.test(value),
      // The part is as visible as the one around it. For display, these values show it.
      inherits: property === "visibility" && /^(?:inherit|unset|revert(?:-layer)?)$/iu.test(value),
      weight: important ? 1e9 : 0,
    }));
  const declarations = rules.flatMap(({ selector, body }) =>
    declared(body).flatMap((declaration) =>
      selector.split(/,(?![^([]*[)\]])/u).map((one) => ({
        ...declaration,
        selector: one.trim(),
        weight: declaration.weight + selectorWeight(one),
      })),
    ),
  );
  const matches = (selector: string, among?: AnyNode[]) => {
    try {
      return (among ? html(among).filter(selector) : html(selector)).toArray();
    } catch {
      // A state such as :hover has no place in a captured page.
      return [];
    }
  };
  const styled = html(`[style*=${property} i]`).toArray();
  const hiding = declarations.filter(({ hides }) => hides);
  const parts = new Set([...styled, ...hiding.flatMap(({ selector }) => matches(selector))]);
  const winners = new Map<AnyNode, ReturnType<typeof declared>[number]>();
  const apply = (part: AnyNode, declaration: ReturnType<typeof declared>[number]) => {
    if (declaration.weight >= (winners.get(part)?.weight ?? 0)) winners.set(part, declaration);
  };
  if (parts.size)
    for (const declaration of declarations)
      for (const part of matches(
        declaration.selector,
        property === "display" ? [...parts] : undefined,
      ))
        apply(part, declaration);
  for (const part of styled)
    for (const declaration of declared(html(part).attr("style")!))
      apply(part, { ...declaration, weight: declaration.weight + 1e8 });
  for (const [part, { inherits }] of winners) if (inherits) winners.delete(part);
  return winners;
}

/** Take away what the styles inside the page hide. What they show stays, also if another style would hide it. */
function applyStyles(html: ReturnType<typeof loadPage>) {
  const css = html("style:not([media]),style[media=all],style[media=screen]")
    .toArray()
    .map((style) => html(style).text())
    .join("\n");
  const rules = styleRules(css);
  // A selector such as :nth-child counts all parts, so both are read before one is taken away.
  const display = resolvedBy(html, rules, "display");
  const visibility = resolvedBy(html, rules, "visibility");
  for (const [part, { hides }] of display) if (hides) html(part).remove();
  // A part inside can be visible again, so only the text in between goes.
  const hideText = (part: AnyNode) => {
    if (!("children" in part)) return;
    // The date of a hidden time element is no date for the visitor either.
    html(part).removeAttr("datetime");
    for (const child of html(part).contents().toArray())
      if (child.type === "text") html(child).remove();
      else if (!visibility.has(child)) hideText(child);
  };
  for (const [part, { hides }] of visibility) if (hides) hideText(part);
  for (const part of html("[style]").toArray()) {
    const style = html(part).attr("style")!;
    html(part).attr("style", style.replace(/(?<=^|;)\s*(?:display|visibility)\s*:[^;]*/giu, ""));
  }
}

/**
 * The visible text of each block, read once and in the order of the page. Text that follows other blocks inside its
 * own block, as in "<div><h2>VIP</h2>Sold out</div>", has its place there as `start`.
 */
function visibleBlocks(html: ReturnType<typeof loadPage>) {
  const blocks: { node: AnyNode; text: string; start?: AnyNode }[] = [];
  const holds = (part: AnyNode, selector: string) =>
    html(part).is(selector) || html(part).find(selector).length > 0;
  let text = "";
  let first: AnyNode | undefined;
  const close = (node: AnyNode) => {
    if (text.trim()) {
      let start = first;
      while (start?.parent && start.parent !== node) start = start.parent;
      // A header is no block of this list, but the title inside it is.
      const blocksIn = `${blockElements},summary`;
      const follows =
        start &&
        html(start)
          .prevAll()
          .is((_index, part) => holds(part, blocksIn));
      blocks.push({ node, text, ...(follows && { start }) });
    }
    text = "";
    first = undefined;
  };
  const read = (parent: AnyNode, block: AnyNode) => {
    if (!("children" in parent)) return;
    for (const node of parent.children) {
      if (node.type === "text") {
        if (node.data.trim()) first ??= node;
        text += node.data.replace(/\s+/gu, " ");
      }
      if (!("children" in node)) continue;
      const element = html(node);
      if (element.is(hidden) || !admissionVisible(html, element)) continue;
      if (element.is("br")) text += "\n";
      else if (element.is(`${blockElements},summary`)) {
        close(block);
        read(node, node);
        close(node);
      } else read(node, block);
    }
  };
  const [body] = html("body").toArray();
  if (body) {
    read(body, body);
    close(body);
  }
  return blocks;
}

const MAX_NEARBY_TEXT = 1500;
const headings = "h1,h2,h3,h4,h5,h6";

/**
 * Tickets go on sale after the last festival summer, so a post from autumn is about the next edition.
 * A date of the event itself, or one after the check, is no publication date and keeps its year.
 */
function seasonOf(time: ReturnType<ReturnType<typeof loadPage>>, checkedAt: string) {
  const datetime = time.attr("datetime")!.trim();
  const [, year, month] = datetime.match(/^(20\d{2})-(\d{2})/u) ?? [];
  if (!year) return datetime;
  const ofEvent = /\b(?:start|end)Date\b/iu.test(time.attr("itemprop") ?? "");
  const published = !ofEvent && datetime.slice(0, 10) <= checkedAt.slice(0, 10);
  return String(Number(year) + (published && Number(month) >= 9 ? 1 : 0));
}

const beside = "footer,nav,aside";
const copyright = /(?:©|\(c\)|copyright)\D{0,40}(?:20\d{2}\s*[-–]\s*)?20\d{2}/giu;

/** What a visitor reads as the content of this part. A footer or sidebar inside it has years of its own. */
function contentOf(html: ReturnType<typeof loadPage>, node: AnyNode) {
  const content = html(node).clone();
  content.find(`${beside},${hidden}`).remove();
  content
    .find("*")
    .filter((_index, part) => !admissionVisible(html, html(part)))
    .remove();
  return content;
}

/** The years in a text and its dates. A long article counts with its headings and dates only. */
function yearsIn(html: ReturnType<typeof loadPage>, node: AnyNode, checkedAt: string) {
  const nearby = contentOf(html, node);
  const text = nearby.text().replace(/\s+/gu, " ").replace(copyright, "");
  const long = text.length > MAX_NEARBY_TEXT;
  const named = [
    ...(long ? nearby.find(`${headings},time`).toArray() : []).map((title) => html(title).text()),
    ...nearby
      .find("time[datetime]")
      .toArray()
      .map((time) => seasonOf(html(time), checkedAt)),
    ...(long ? [] : [text]),
  ].join(" ");
  return named.match(/(?<!\d)20\d{2}(?!\d)/gu);
}

const locales = ["en", "de", "fr", "es", "it", "nl", "pl", "fi", "sv", "da", "nb", "cs", "pt"];
const weekdays = locales.flatMap((locale) => {
  const { format } = new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" });
  return Array.from({ length: 7 }, (_day, index) => plain(format(Date.UTC(2027, 0, 1 + index))));
});
const weekday = `(?:${[...new Set(weekdays)].join("|")})`;
const { format: englishMonth } = new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" });
const months = Array.from({ length: 12 }, (_month, index) =>
  plain(englishMonth(Date.UTC(2027, index))),
).join("|");
/** The rest of a date such as "Friday 12 March 2027, 10:00", but not of "Friday tickets 2027". */
const restOfDate = ` (?:(?:den|the|le|${months}) )?\\d{1,2}\\b.*${YEAR}(?: \\d{1,2})*(?: uhr)?$`;
/** The start of a word for a ticket that is not the ordinary pass: an extra, one day or one price step. */
const otherTicket = new RegExp(
  "\\b(?:vip|premium|upgrade|early|fruhbucher|phase|tier|resale|glamping|camp(?!us|ag|aig)|caravan|motorhome|" +
    "wohnmobil|zelt|hotel|parking|parken|park(?:t|p|k|eer)|estacionamiento|aparcamiento|parcheggi|parkov|pysakoin|" +
    "shuttle|bus(?:se|es)?\\b|bustick|travel|reise|locker|merch|day|tages|dag|jour(?:nee)?s?\\b|" +
    "dia(?:ri[oa]s?)?\\b|giorn|paiva|jednodn|dzien|" +
    `${weekday}\\b(?!${restOfDate}))`,
);

const wholePass = new RegExp(
  `\\b(?:full|weekend|week end|wochenend\\w*|${languages.map(({ pass }) => pass).join("|")})\\b`,
);
/** How long a pass is valid: "3 days", "Friday to Sunday". */
const duration = new RegExp(
  "\\b[2-9] (?:days?|tages?|dagen|dage?|dagar|dagers?|jours|dias|giorni|dni|paivaa|dny)\\b|" +
    `\\b${weekday} (?:(?:to|till|bis|au|a|al|tot|til|do) )?${weekday}\\b`,
  "g",
);
/** An extra, one day or one price step. A festival pass for three days is none of them. */
const isOtherTicket = (product: string) =>
  otherTicket.test(wholePass.test(product) ? product.replace(duration, "") : product);

/** Words before "festival" that do not name one, as in "our festival 2027". */
const generalWords = new Set(
  [
    YEAR,
    "a an your dein euer ein un une een music musik rock metal",
    ...languages.flatMap(({ all, of, article, event, ticket }) => [
      all,
      of,
      article,
      event,
      ticket,
    ]),
  ].flatMap((words) => words.split(/[^a-z]+/iu)),
);
const eventName = new RegExp(`(\\p{L}+) (?:fest|festival|open air)(?: ${YEAR}|$)`, "gu");
const namesOtherFestival = (title: string) =>
  !title.includes(NAME) && title.matchAll(eventName).some(([, word]) => !generalWords.has(word));

/** The headings in front of a part of the page, the nearest first. */
function headingsBefore(html: ReturnType<typeof loadPage>, branch: AnyNode) {
  const titles: { node: AnyNode; level: number; text: string }[] = [];
  for (let before = branch.prev; before; before = before.prev) {
    if (!("children" in before)) continue;
    const element = html(before);
    if (element.is(`${beside},${hidden}`)) continue;
    const title = element.is(headings) ? element : element.find(headings).last();
    const [node] = title.toArray();
    if (!node || !("name" in node)) continue;
    // A section before the text keeps its headings. A header, or a wrapper around the title alone, does not.
    const introduces = element.is("header,hgroup") && !element.find(beside).length;
    if (!introduces && element.text().trim() !== title.text().trim()) continue;
    if (!admissionVisible(html, title)) continue;
    titles.push({ node, level: Number(node.name.slice(1)), text: title.text() });
  }
  return titles;
}

const productsIn = (text: string) =>
  text.split(/[&,/+|]|\s(?:and|und|et|y|e|en|i|ja|och|og|a)\s/iu);

/** Whether a title names tickets, but not the ordinary pass, as in "VIP and camping". */
function namesOtherTickets(title: string, read: (text: string) => string) {
  const products = productsIn(title).map(read).filter(Boolean);
  return products.length > 0 && products.every(isOtherTicket);
}

/** Whether what stands under this title is not about the ordinary pass everywhere. */
const limitsOffer = (title: string, read: (text: string) => string) =>
  namesOtherTickets(title, read) || rules.some(({ seller }) => seller.test(plain(title)));

/**
 * Whether the text is about another year, another festival or only other tickets.
 * The closest text or heading with a year decides, not the whole page: an old notice stands beside its year.
 */
function belongsToOtherOffer(
  html: ReturnType<typeof loadPage>,
  { node, text, start = node }: ReturnType<typeof visibleBlocks>[number],
  read: (text: string) => string,
  { editionYear, checkedAt }: { editionYear: number; checkedAt: string },
) {
  // A notice in a heading belongs under the headings above its own level, not under its neighbour.
  const own = html(node).closest(headings).prop("tagName");
  let level = own ? Number(own.slice(1)) : 7;
  // The block also holds the titles above such a text, so the years of the text itself come first.
  let years: string[] | null = start === node ? null : text.match(/(?<!\d)20\d{2}(?!\d)/gu);
  const otherYear = (part: AnyNode) => {
    years ??= yearsIn(html, part, checkedAt);
    return years !== null && !years.includes(String(editionYear));
  };
  if (years && otherYear(node)) return true;
  for (
    let branch: AnyNode = start;
    branch.type !== "root" && branch.parent;
    branch = branch.parent
  ) {
    if (branch.type !== "text" && otherYear(branch)) return true;
    for (const title of headingsBefore(html, branch)) {
      if (title.level >= level) continue;
      level = title.level;
      if (otherYear(title.node) || namesOtherFestival(read(title.text))) return true;
      if (limitsOffer(title.text, read)) return true;
    }
  }
  return false;
}

const opening = new RegExp(
  `^(?:(?:${NAME}|${YEAR}|news|update|info|attention|achtung|wichtig|important|atencion|attenzione|uwaga|obs|` +
    `thank you|thanks|danke|merci|gracias|grazie|dziekujemy|tack|takk|tak|bedankt|kiitos|dekujeme|obrigado|` +
    `${languages.map(({ adverb }) => adverb).join("|")})(?: |$))*$`,
);

/**
 * The sentence, its parts, and its rest from the start of each line. "VIP tickets: all tickets are sold out" is
 * about the words before the colon.
 */
function statements(sentence: string, read: (text: string) => string) {
  const isOpening = (_part: string, index: number, parts: string[]) =>
    opening.test(read(parts.slice(0, index).join(" ")));
  const lines = sentence.split("\n");
  return [
    ...sentence.split(/[,;:]\s|\s[-–—]\s/u).filter(isOpening),
    ...lines
      .map((_line, index) => lines.slice(index).join(" "))
      .filter((_rest, index) => isOpening("", index, lines)),
  ].map(read);
}

/** Whether the line before the notice is its title: "Reseller:<br>All tickets are sold out". */
function underOtherTitle(before: string, read: (text: string) => string) {
  const title = before.split("\n").findLast((line) => line.trim());
  return (
    title !== undefined &&
    (limitsOffer(title, read) ||
      // A name has no word in lower case, unlike "Thanks for a great festival".
      (!/(?<!\p{L})\p{Ll}/u.test(title) && namesOtherFestival(read(title))) ||
      (/:\s*$/u.test(title) && !opening.test(read(title))))
  );
}

const negation =
  "no|not|none|neither|nor|nicht|kein\\w*|pas|plus|aucun\\w*|sin|non|nessun\\w*|niet|geen|nie|brak|ei|eivat|" +
  "inte|inga|ikke|ingen|nejsou|neni|zadn\\w*|nao|sem";
/** "Tickets are not available", but not "passes are not" or "passes are not sold out". */
const denied = new RegExp(
  `\\b(?:${negation})\\b(?! *$| (?:\\w+ )?(?:${languages.map(({ sold }) => sold).join("|")})\\b)`,
);

/** Whether the ordinary pass is left: "sold out, except festival passes", but not "sold out, but VIP remains". */
function leavesPass(text: string, { except, but, anyTicket }: (typeof rules)[number]) {
  // The commas stay, because every ticket of the list counts.
  const wordsOf = (separator: RegExp) => text.split(separator).map(plain).join(" , ");
  const others = except.exec(wordsOf(/[&,/+|]/u))?.[1];
  // Unlike an exception, the words after "but" can be about anything, for example a waiting list.
  const remaining = productsIn(but.exec(wordsOf(/[&,/+|.!?…]/u))?.[1] ?? "");
  return (
    (others !== undefined && !namesOtherTickets(others, plain)) ||
    remaining.some(
      (product) => anyTicket.test(product) && !isOtherTicket(product) && !denied.test(product),
    )
  );
}

/** A visible sentence which says that the whole festival or its ordinary pass is sold out. */
function soldOutSentence(
  document: RecipeProgramDocument,
  { festivalSlug, editionYear }: { festivalSlug: string; editionYear: number },
) {
  const html = loadPage(document.body);
  applyStyles(html);
  // A closed element with details shows its summary only.
  for (const closed of html("details:not([open])").toArray()) {
    const [summary] = html(closed).children("summary").toArray();
    html(closed)
      .contents()
      .filter((_index, part) => part !== summary)
      .remove();
  }
  const name = festivalName(festivalSlug);
  const year = new RegExp(`\\b${editionYear}\\b`, "g");
  const read = (text: string) => plain(text).replace(year, YEAR).replace(name, NAME);
  for (const block of visibleBlocks(html)) {
    for (const wrapped of block.text.split(/(?<=[.!?…])\s+|[|•·]/u)) {
      // A line break can end a notice, or only wrap it.
      for (const sentence of new Set([...wrapped.split("\n"), wrapped])) {
        if (sentence.length > 500 || sentence.trim().endsWith("?")) continue;
        const words = plain(sentence);
        const start = wrapped.indexOf(sentence);
        const end = start + sentence.length;
        // The lines before it and the ones that go on in lower case can hold its condition: "If<br>all are sold out".
        const [goesOn] = /^(?:\n\s*\p{Ll}[^\n]*)*/u.exec(wrapped.slice(end))!;
        const whole = plain(wrapped.slice(0, end) + goesOn);
        const found = rules.some(
          (rule) =>
            rule.sold.test(words) &&
            !rule.condition.test(whole) &&
            statements(sentence, read).some((statement) => rule.notice.test(statement)) &&
            // An exception can stand on the next line.
            !rule.part.test(plain(sentence + goesOn)) &&
            !leavesPass(wrapped.slice(start, start + 1000), rule),
        );
        if (!found || underOtherTitle(wrapped.slice(0, start), read)) continue;
        if (
          !belongsToOtherOffer(html, block, read, { editionYear, checkedAt: document.observedAt })
        )
          return sentence.replace(/\s+/gu, " ").trim().slice(0, 200);
      }
    }
  }
}

export const soldOutReview = ({ excerpt }: { excerpt: string }) =>
  `A page says that the festival is sold out: "${excerpt}"`;

/** A page of the check that contradicts an offer on sale. */
export function contradictingNotice(
  { ticketStatus }: Pick<FestivalCandidate, "ticketStatus">,
  documents: readonly RecipeProgramDocument[],
  edition: { festivalSlug: string; editionYear: number },
) {
  if (ticketStatus !== "available" && ticketStatus !== "low") return;
  for (const document of documents) {
    const excerpt = document.format === "html" && soldOutSentence(document, edition);
    if (excerpt) return { sourceUrl: document.url, excerpt };
  }
}

const ticketFields = new Set<string>(["ticketStatus", "ticketsUrl", "ticketSupplement"]);
const withoutTickets = <T extends object>(facts: T) =>
  Object.fromEntries(Object.entries(facts).filter(([field]) => !ticketFields.has(field))) as T;

/**
 * An offer on sale does not count while a page of the same check says that the festival is sold out.
 * The other facts stay as they are, and the policy asks for a review of the contradiction. Without other facts
 * the check itself reports it.
 */
export function withoutContradictedTickets<
  Field extends string,
  Proof extends {
    status: "verified";
    candidate: FestivalCandidate;
    fields: Field[];
    verifiedEvidence: FieldEvidence[];
  },
>(
  proof: Proof,
  documents: readonly RecipeProgramDocument[],
  edition: { festivalSlug: string; editionYear: number },
): Proof | ReturnType<typeof storedVerificationDiagnostic> {
  const { candidate } = proof;
  const soldOutNotice = contradictingNotice(candidate, documents, edition);
  if (!soldOutNotice) return proof;
  const kept = ({ field }: { field: string }) => !ticketFields.has(field);
  const fields = proof.fields.filter((field) => !ticketFields.has(field));
  if (!fields.length)
    return storedVerificationDiagnostic({
      ...candidate,
      warnings: [...candidate.warnings, soldOutReview(soldOutNotice)],
    });
  return {
    ...proof,
    candidate: {
      ...withoutTickets(candidate),
      evidence: candidate.evidence.filter(kept),
      ...(candidate.fieldEditionYears && {
        fieldEditionYears: withoutTickets(candidate.fieldEditionYears),
      }),
      soldOutNotice,
    },
    fields,
    verifiedEvidence: proof.verifiedEvidence.filter(kept),
  };
}
