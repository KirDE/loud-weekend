export const archiveFixtureRecipe = {
  version: 1,
  recipeId: "archive-watch-fixture",
  revision: 1,
  steps: [
    {
      id: "homepage",
      access: { kind: "entry" },
      format: "html",
      section: "body",
      edition: { kind: "html", selector: "p" },
      archiveWatch: {
        heroFormat: ["germanDayFirst", "englishMonthFirst"],
        adjacentVenueSelector: "p",
        venueText: "Ferropolis, Germany",
        embeddedId: "__NEXT_DATA__",
        embeddedPath: ["props", "pageProps", "festival"],
        embeddedFields: {
          published: "published",
          name: "name",
          startDate: "start_date",
          endDate: "end_date",
        },
        embeddedName: "Full Force",
        eventName: "FULL FORCE Festival",
        eventType: "Festival",
        recoverMissingEventBrace: true,
      },
      fields: {},
    },
  ],
};

export const archiveFixtureBinding = (origin: string) => ({
  version: 1,
  bindingId: "archive-watch-fixture",
  revision: 1,
  origin,
  entryPath: "/",
  documentPaths: ["/"],
  editionYear: 2027,
});

export const archiveFixtureBodies = (filename: "home" | "english") =>
  new URL(`../fixtures/official-markup/full-force-archive-${filename}.html`, import.meta.url);

export const boundedArchiveFixtureRecipe = {
  ...archiveFixtureRecipe,
  steps: [
    {
      ...archiveFixtureRecipe.steps[0],
      access: { kind: "entry", maxBytes: 1024 * 1024 },
      archiveWatch: { ...archiveFixtureRecipe.steps[0].archiveWatch, embeddedMaxBytes: 768 * 1024 },
    },
  ],
};

export function padArchiveFixtureMarker(body: string, paddingBytes: number) {
  return body.replace(
    'type="application/json">{',
    'type="application/json">{"fixturePadding":"' + "x".repeat(paddingBytes) + '",',
  );
}
