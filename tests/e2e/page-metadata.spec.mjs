import { expect, test } from "@playwright/test";

const site = "https://loudweekend.eu";
const previews = [
  [
    "en",
    "/months/06/",
    "European festivals in June",
    "Rock and metal festivals in Europe in June: dates, lineups and tickets.",
  ],
  [
    "ru",
    "/editions/2027/",
    "Выпуски фестивалей 2027 года",
    "Рок- и метал-фестивали Европы 2027 года: даты, лайнапы и официальные источники.",
  ],
  [
    "de",
    "/about/",
    "Über Loud Weekend",
    "Entdecke europäische Rock- und Metal-Festivals, vergleiche Line-ups und plane deine Reise an einem Ort.",
  ],
  [
    "de",
    "/planner/",
    "Mein Festivalplan",
    "Entdecke europäische Rock- und Metal-Festivals, vergleiche Line-ups und plane deine Reise an einem Ort.",
  ],
];

async function readHead(request, path, language) {
  // Link-preview bots receive the complete metadata in the document head.
  const response = await request.get(path, {
    headers: { "user-agent": "Twitterbot/1.0", "accept-language": language },
  });
  expect(response.status()).toBe(200);
  const [html] = (await response.text()).split("</head>");
  const read = (pattern) => [...html.matchAll(pattern)].map((match) => match[1]);
  return {
    meta: (name) => read(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`, "g")),
    canonical: read(/<link rel="canonical" href="([^"]*)"/g),
    alternates: read(/(hrefLang="[^"]*")/gi),
  };
}

test.describe("page metadata", { tag: "@smoke" }, () => {
  for (const [language, path, title, description] of previews) {
    test(`a shared link shows the page's own title and description (${language}, ${path})`, async ({
      request,
    }) => {
      const { meta, canonical } = await readHead(request, path, language);
      expect(canonical).toEqual([site + path]);
      expect(meta("description")).toEqual([description]);
      for (const card of ["og", "twitter"]) {
        expect(meta(`${card}:title`)).toEqual([`${title} · Loud Weekend`]);
        expect(meta(`${card}:description`)).toEqual([description]);
      }
    });
  }

  for (const [language, path, title] of [
    ["en", "/festivals/synthetic-fest/2027/", "Synthetic Fest 2027"],
    ["ru", "/festivals/synthetic-fest/2027/", "Synthetic Fest 2027"],
    ["de", "/artists/sample-artist/", "Sample Artist: Festivalauftritte 2027"],
  ]) {
    test(`a preview with its own image repeats the page title (${language}, ${path})`, async ({
      request,
    }) => {
      const { meta } = await readHead(request, path, language);
      for (const card of ["og", "twitter"]) {
        expect(meta(`${card}:title`)).toEqual([`${title} · Loud Weekend`]);
        expect(meta(`${card}:description`)).toEqual(meta("description"));
      }
    });
  }

  for (const page of ["planner", "notifications", "submit"]) {
    test(`${page} has the same canonical address in every language`, async ({ request }) => {
      for (const language of ["en", "de", "ru"]) {
        const { canonical, alternates } = await readHead(request, `/${page}/`, language);
        expect(canonical).toEqual([`${site}/${page}/`]);
        expect(alternates).toEqual([]);
      }
    });
  }
});
