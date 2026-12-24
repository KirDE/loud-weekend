import { RECIPE_PROGRAM_ENGINE } from "../../lib/ingestion/recipe-program/protocol.ts";

// Two recurring patterns with invented pages. In both, one organizer uses the same markup for two festivals.
// Each site differs in address, slug and parameters.

type Parameters = Record<string, string | string[]>;

/** The entry page proves the dates. A second page has one card for each ticket. */
const ticketCards = {
  definition: {
    engine: RECIPE_PROGRAM_ENGINE,
    requiredPage: { role: "tickets", path: "ticketsPage" },
    parameters: [
      { name: "passes", type: "labels", description: "Headings of the ordinary passes" },
      {
        name: "ticketsPage",
        type: "path",
        description: "Page with the ticket cards",
        default: "/tickets",
      },
    ],
    source: String.raw`
      function parse({ editionYear, documents: [entry, tickets] }) {
        const { festivalSlug, parameters } = TEMPLATE;
        const days = cheerio.load(entry.body)("time").toArray().map((day) => day.attribs.datetime);
        const html = cheerio.load(tickets.body);
        const cards = html(".card").toArray().map((card) => html(card));
        const passes = cards.filter((card) => parameters.passes.includes(card.find("h3").text()));
        const onSale = passes.some((card) => card.find("a").text() === "Buy");
        const facts = {
          startDate: days[0],
          endDate: days[1],
          ticketsUrl: tickets.url,
          ticketStatus: onSale ? "available" : "sold_out",
        };
        return { candidate: {
          schemaVersion: 1, festivalSlug, sourceUrl: entry.url, fetchedAt: entry.observedAt,
          observedEditionYears: [editionYear], warnings: [], ...facts,
          evidence: Object.keys(facts).map((field) => {
            const page = field.startsWith("ticket") ? tickets : entry;
            return { field, sourceUrl: page.url, observedAt: page.observedAt };
          }),
          ticketSupplement: { sourceUrl: entry.url, ticketUrl: tickets.url, editionYear },
        } };
      }`,
    verification: String.raw`
      function parse({ documents: [entry, tickets] }) {
        const [, first, last, year] = /(\d\d)-(\d\d) July (\d{4})/.exec(entry.body);
        const card = /<h3>([^<]+)<\/h3><p>July (\d{4})<\/p>(.*?)<\/div>/g;
        const passes = [...tickets.body.matchAll(card)]
          .filter(([, name, cardYear]) => TEMPLATE.parameters.passes.includes(name) && cardYear === year);
        if (!passes.length) return { status: "withheld" };
        const onSale = passes.some(([, , , offer]) => /Buy.*£\d/.test(offer));
        const claim = (field, value, page) => ({ field, value, role: page.stepId, excerpt: value });
        return {
          status: "confirmed",
          editionYear: Number(year),
          documents: [entry, tickets].map(({ stepId: role, url, observedAt }) => ({ role, url, observedAt })),
          requiredFields: ["startDate", "endDate"],
          warnings: [],
          ordinaryAdmission: true,
          claims: [
            claim("startDate", year + "-07-" + first, entry),
            claim("endDate", year + "-07-" + last, entry),
            claim("ticketsUrl", TEMPLATE.origin + TEMPLATE.parameters.ticketsPage, tickets),
            claim("ticketStatus", onSale ? "available" : "sold_out", tickets),
          ],
        };
      }`,
  },
  authority: {
    documentRoles: {
      startDate: "entry",
      endDate: "entry",
      ticketsUrl: "tickets",
      ticketStatus: "tickets",
    },
    completeCandidate: { requiredFields: ["startDate", "endDate"] },
  },
  sites: [
    { name: "north", path: "/", parameters: { passes: ["Weekend Camping", "Weekend Entry"] } },
    {
      name: "south",
      path: "/en/",
      parameters: { passes: ["Full Pass"], ticketsPage: "/en/passes/" },
    },
  ],
  pages: ({ passes }: Parameters, year: number) => {
    const card = (name: string, offer: string) =>
      `<div class="card"><h3>${name}</h3><p>July ${year}</p>${offer}</div>`;
    const day = (value: string) => `<time datetime="${year}-07-${value}"></time>`;
    return [
      `<h1>08-10 July ${year}</h1>${day("08")}${day("10")}`,
      card("Car Park", "Sold out") +
        [passes]
          .flat()
          .map((name) => card(name, "<a>Buy</a> £200"))
          .join(""),
    ];
  },
};

/** One page groups its act links by size. An open slot has a link too, but is no artist. */
const lineupBlocks = {
  definition: {
    engine: RECIPE_PROGRAM_ENGINE,
    verificationExecution: "perDocument",
    parameters: [
      { name: "heading", type: "label", description: "Heading before the year of the line-up" },
      {
        name: "actPath",
        type: "path",
        description: "Start of every act link",
        default: "/line-up/act/",
      },
      { name: "openSlot", type: "label", description: "Text of an open slot", default: "TBA" },
    ],
    source: String.raw`
      function parse({ editionYear, documents: [page] }) {
        const { festivalSlug, parameters } = TEMPLATE;
        const html = cheerio.load(page.body);
        const acts = (blocks) => html(blocks).find("a").toArray()
          .filter((link) => link.attribs.href.startsWith(parameters.actPath))
          .map((link) => html(link).text())
          .filter((name) => name !== parameters.openSlot);
        const days = html("time").toArray().map((day) => day.attribs.datetime);
        const facts = {
          startDate: days[0],
          endDate: days[1],
          headliners: acts(".size-XXL"),
          lineup: acts("lineup-block:not(.size-XXL)"),
        };
        const evidence = { sourceUrl: page.url, observedAt: page.observedAt };
        return { candidate: {
          schemaVersion: 1, festivalSlug, sourceUrl: page.url, fetchedAt: page.observedAt,
          observedEditionYears: [editionYear], warnings: [], ...facts,
          evidence: Object.keys(facts).map((field) => ({ field, ...evidence })),
        } };
      }`,
    verification: String.raw`
      function parse({ documents: [page] }) {
        const { heading, actPath, openSlot } = TEMPLATE.parameters;
        const [, first, last, year] = /(\d\d)\. – (\d\d)\. Juni (\d{4})/.exec(page.body);
        if (!page.body.includes("<h2>" + heading + " " + year + "</h2>")) return { status: "withheld" };
        const headliners = [], lineup = [];
        for (const [, size, block] of page.body.matchAll(/<lineup-block class="size-(\w+)">(.*?)<\/lineup-block>/g))
          for (const [, href, name] of block.matchAll(/<a href="([^"]+)">([^<]+)</g))
            if (href.startsWith(actPath) && name !== openSlot)
              (size === "XXL" ? headliners : lineup).push(name);
        const interval = { startDate: year + "-06-" + first, endDate: year + "-06-" + last };
        const role = page.stepId;
        return {
          status: "confirmed",
          editionYear: Number(year),
          interval,
          documents: [{ role, url: page.url, observedAt: page.observedAt }],
          claims: Object.entries({ ...interval, headliners, lineup })
            .map(([field, value]) => ({ field, value, role, excerpt: String(value) })),
        };
      }`,
  },
  authority: {
    documentRoles: {
      startDate: "entry",
      endDate: "entry",
      headliners: "entry",
      lineup: "entry",
    },
  },
  sites: [
    { name: "coast", path: "/", parameters: { heading: "Line-Up" } },
    {
      name: "hills",
      path: "/programm/",
      parameters: { heading: "Programm", actPath: "/programm/acts/", openSlot: "Folgt bald" },
    },
  ],
  pages: ({ heading, actPath, openSlot }: Parameters, year: number) => {
    const act = (name: string) =>
      `<a href="${actPath}${name.toLowerCase().replace(" ", "-")}/">${name}</a>`;
    const day = (value: number) => `<time datetime="${year}-06-${value}"></time>`;
    return [
      `<h1>18. – 20. Juni ${year}</h1>${day(18)}${day(20)}<h2>${heading} ${year}</h2>` +
        `<lineup-block class="size-XXL">${act("Synthetic Headliner")}</lineup-block>` +
        `<lineup-block class="size-L">${act("Synthetic Act")}${act(String(openSlot))}` +
        '<a href="/news/">All news</a></lineup-block>',
    ];
  },
};

export const recipeTemplates = { ticketCards, lineupBlocks };
