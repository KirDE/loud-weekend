import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { sha256Text } from "../../lib/ingestion/recipes/capture.ts";

const origin = "https://www.novarock.at";
export const lineup = origin + "/lineup/";
export const tickets = origin + "/tickets/";
const read = (suffix) =>
  readFile(
    new URL(`../fixtures/official-markup/novarock-feedback-${suffix}.html`, import.meta.url),
    "utf8",
  );
export const responses = [
  {
    url: lineup,
    status: 200,
    contentType: "text/html",
    body: await read("lineup"),
    expectedSha256: "bc00681acd4b8251fa1f35fd4613209ccc9481c48fef207d1484c32804fc4853",
  },
  {
    url: tickets,
    status: 200,
    contentType: "text/html",
    body: await read("tickets"),
    expectedSha256: "e758c7f114430de68de52d39a5106fedc95d5a182682c1f2bb7bb8ccb32107b4",
  },
];
export const input = {
  sourceId: "nova-source-fixture",
  editionId: "nova-edition-fixture",
  source: {
    url: lineup,
    enabled: true,
    strategies: ["official_markup"],
    refreshPolicy: "daily",
    editionYear: 2027,
    festivalSlug: "nova-rock",
  },
  baseline: {
    slug: "nova-rock",
    editionYear: 2027,
    headliners: [],
    lineup: [],
    status: "confirmed",
  },
  // Synthetic immutable IDs for comparison only; there are no production aliases here.
  artists: [
    { id: "fixture-headliner", name: "Die Toten Hosen", aliases: [] },
    { id: "fixture-support", name: "Static-X", aliases: [] },
  ],
  binding: {
    version: 1,
    revision: 1,
    bindingId: "nova-fixture",
    editionYear: 2027,
    origin,
    entryPath: "/lineup/",
    documentPaths: ["/lineup/", "/tickets/"],
  },
  recipe: {
    version: 1,
    revision: 1,
    recipeId: "nova-fixture",
    steps: [
      {
        id: "lineup",
        access: { kind: "entry" },
        format: "html",
        section: ".lineupArchive",
        edition: {
          kind: "html",
          selector: ".lineupArchive__header > .layoutBlock__content > .lineup__headerContent > h1",
          yearAffixes: { before: "Line-Up ", after: "" },
        },
        fields: {
          lineup: {
            kind: "html",
            selector: ".lineupArchive__content > div > ul > li > a > div > h2",
          },
        },
      },
      {
        id: "tickets",
        access: {
          kind: "link",
          from: "lineup",
          selector: "#menu-item-841 > a",
          targetPath: "/tickets/",
        },
        format: "html",
        section: "main",
        edition: {
          kind: "html",
          selector:
            "div > .wp-block-column > .ticketOffersBlock > ul > .ticketCard > .ticketCard__content > h3",
          yearAffixes: { before: "Festivalpass ", after: "", selectUniqueMatch: true },
        },
        fields: {},
      },
    ],
  },
  observedAt: "2026-10-10T13:59:00.000Z",
  replayAt: "2026-10-10T14:00:00.000Z",
  expiresAt: "2026-10-10T15:00:00.000Z",
  responses,
};

// Test the operational edition reader without the extended diagnostic selectors.
export const fixedEditionRecipe = {
  ...input.recipe,
  recipeId: "nova-fixed-edition",
  steps: input.recipe.steps.map(({ id, access, format }, index) => ({
    id,
    access,
    format,
    edition: { kind: "novarock-edition-v1" },
    fields:
      index === 0
        ? { lineup: { kind: "html", selector: ".artistCard > a > .artistCard__content > h2" } }
        : {},
  })),
};

export function mutateDocument(index, change) {
  const response = responses[index];
  const body = change(response.body);
  assert.notEqual(body, response.body);
  return responses.map((item, i) =>
    i === index ? { ...response, body, expectedSha256: sha256Text(body) } : item,
  );
}

// A reduced offline decision fixture, not a reconstruction of any historic catalogue.
// IDs and receipt hashes are test-only, with no aliases or inferred identity links.
const frozenNames = [
  "Die Toten Hosen",
  "The Smashing Pumpkins",
  "Faith No More",
  "Die Ärzte",
  "Evanescence",
  "Independent Fixture Act",
];
export const frozenArtists = frozenNames.map((name, i) => ({
  name,
  id: `test-${i}`,
  slug: `test-${i}`,
  aliases: [],
}));
const decisionResponses = mutateDocument(0, (doc) => {
  let index = 0;
  return doc.replace(/<li class="artistCard[^"]*"[^>]*>[\s\S]*?<\/li>/g, (card) =>
    index++ < 5 ? card : "",
  );
});

export function decisionFixture({
  added = false,
  missingHeadliner = false,
  conflict = false,
} = {}) {
  const identities = frozenArtists.map((artist) => ({
    ...artist,
    identitySha256: sha256Text(JSON.stringify(artist)),
  }));
  const lineup = identities.flatMap(({ id, name, aliases }, position) =>
    (position === 4 && !added) || (position === 0 && missingHeadliner)
      ? []
      : [
          {
            artistId: id,
            position,
            billing: position < 4 && !(position === 0 && conflict) ? "HEADLINER" : "LINEUP",
            status: "ANNOUNCED",
            artist: { name, aliases },
          },
        ],
  );
  return {
    ...input,
    responses: decisionResponses,
    artists: frozenArtists,
    baseline: {
      ...input.baseline,
      completeness: "partial",
      headliners: lineup.filter((row) => row.billing === "HEADLINER").map((row) => row.artist.name),
      lineup: lineup.filter((row) => row.billing === "LINEUP").map((row) => row.artist.name),
    },
    reviewedLineup: {
      lineup,
      completeness: "PARTIAL",
      finalLineupFingerprint: null,
      identities,
      selection: identities.slice(0, 5).map(({ name, id, identitySha256 }) => ({
        billingText: name,
        artistId: id,
        identitySha256,
      })),
    },
  };
}
