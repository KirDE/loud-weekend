export const mediaArchiveFixtureRecipe = {
  version: 1,
  recipeId: "media-archive-fixture",
  revision: 1,
  steps: [
    {
      id: "homepage",
      access: { kind: "entry" },
      format: "html",
      section: "main",
      edition: { kind: "html", selector: "h3" },
      fields: {},
      archiveWatch: {
        kind: "mediaCohort",
        mediaScope: ".media",
        mediaLink: ".poster",
        newsScope: ".news",
        mediaPathPrefix: "/uploads/",
        filenamePrefix: "poster",
        extension: "jpg",
        terminalBrand: { filenamePrefix: "brand-slide-", label: "Archive logo" },
      },
    },
  ],
};

export function mediaArchiveFixtureHome(url: string) {
  const origin = new URL(url).origin;
  const firstPoster =
    '<a class="poster" href="/uploads/2026/01/poster26-opening.jpg">Opening act</a>';
  const secondPoster = `<a class="poster" href="${origin}/uploads/2026/02/poster26-evening.jpg">Evening act</a>`;
  const thirdPoster = '<a class="poster" href="/uploads/2025/12/poster26-finale.jpg">Finale</a>';
  const brand =
    '<a class="poster" href="/uploads/2025/10/brand-slide-1440x700.jpg">Archive logo</a>';
  const firstNews = "<h3>Festival 2026 update</h3>";
  const lastNews = "<h3>Remembering the lineup</h3>";
  const html = `<head><link rel="canonical" href="${url}"></head><body>
    <nav id="menu-item-2060" class="menu-item-2060">Menu</nav>
    <main><section class="media">${firstPoster}${secondPoster}${thirdPoster}${brand}</section>
    <section class="news">${firstNews}${lastNews}</section></main>
  </body>`;
  return { html, firstPoster, secondPoster, thirdPoster, brand, firstNews, lastNews };
}
