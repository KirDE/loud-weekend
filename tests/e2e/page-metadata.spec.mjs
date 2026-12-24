import { expect, test } from "@playwright/test";

const site = "https://loudweekend.eu";
const previews = {
  "/months/06/": [
    "European festivals in June",
    "Rock and metal festivals in Europe in June: dates, lineups and tickets.",
  ],
  "/ru/editions/2027/": [
    "Выпуски фестивалей 2027 года",
    "Рок- и метал-фестивали Европы 2027 года: даты, лайнапы и официальные источники.",
  ],
  "/de/about/": [
    "Über Loud Weekend",
    "Entdecke europäische Rock- und Metal-Festivals, vergleiche Line-ups und plane deine Reise an einem Ort.",
  ],
  "/de/planner/": [
    "Mein Festivalplan",
    "Entdecke europäische Rock- und Metal-Festivals, vergleiche Line-ups und plane deine Reise an einem Ort.",
  ],
};

async function readHead(request, path) {
  // Link-preview bots receive the complete metadata in the document head.
  const response = await request.get(path, { headers: { "user-agent": "Twitterbot/1.0" } });
  expect(response.status()).toBe(200);
  const [html] = (await response.text()).split("</head>");
  const read = (pattern) => [...html.matchAll(pattern)].map((match) => match[1]);
  return {
    meta: (name) => read(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`, "g")),
    canonical: read(/<link rel="canonical" href="([^"]*)"/g),
    alternates: read(/<link rel="alternate" (hrefLang="[^"]*" href="[^"]*")/g),
  };
}

test.describe("page metadata", { tag: "@smoke" }, () => {
  for (const [path, [title, description]] of Object.entries(previews)) {
    test(`a shared link shows the page's own title and description (${path})`, async ({
      request,
    }) => {
      const { meta, canonical } = await readHead(request, path);
      expect(canonical).toEqual([site + path]);
      expect(meta("description")).toEqual([description]);
      for (const card of ["og", "twitter"]) {
        expect(meta(`${card}:title`)).toEqual([`${title} · Loud Weekend`]);
        expect(meta(`${card}:description`)).toEqual([description]);
      }
    });
  }

  for (const [path, title] of [
    ["/festivals/synthetic-fest/2027/", "Synthetic Fest 2027"],
    ["/ru/festivals/synthetic-fest/2027/", "Synthetic Fest 2027"],
    ["/de/artists/sample-artist/", "Sample Artist"],
  ]) {
    test(`a preview with its own image repeats the page title (${path})`, async ({ request }) => {
      const { meta } = await readHead(request, path);
      for (const card of ["og", "twitter"]) {
        expect(meta(`${card}:title`)).toEqual([`${title} · Loud Weekend`]);
        expect(meta(`${card}:description`)).toEqual(meta("description"));
      }
    });
  }

  for (const page of ["planner", "notifications", "submit"]) {
    test(`${page} names itself as canonical and links its translations`, async ({ request }) => {
      for (const prefix of ["", "/de"]) {
        const { canonical, alternates } = await readHead(request, `${prefix}/${page}/`);
        expect(canonical).toEqual([`${site}${prefix}/${page}/`]);
        expect(alternates).toEqual([
          `hrefLang="x-default" href="${site}/${page}/"`,
          `hrefLang="en" href="${site}/en/${page}/"`,
          `hrefLang="de" href="${site}/de/${page}/"`,
          `hrefLang="ru" href="${site}/ru/${page}/"`,
        ]);
      }
    });
  }
});
