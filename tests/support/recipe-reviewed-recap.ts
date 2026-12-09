export const artworkPaths = [
  "a71191478886f202.jpg",
  "3d153c3cf69ecd76.jpg",
  "f76b729cc9c2b9ef.jpg",
].map((name) => "/2023-app/public/uploads/slider/" + name);
export const recapTitle = "This was Mad Cool Festival 10th anniversary";
export const reviewedRecapFixtureRecipe = {
  version: 1,
  revision: 1,
  recipeId: "reviewed-recap-fixture",
  steps: [
    {
      id: "home",
      access: { kind: "entry" },
      format: "html",
      section: "body",
      edition: { kind: "html", selector: ".g--marquee__text" },
      fields: {},
      archiveWatch: {
        kind: "reviewedRecap",
        badgeSelector: "#copyCard",
        badgePrefix: "#MadCool",
        bannerText: "215,000 ATTENDEES • 5 STAGES • 4 DAYS • 80+ ARTISTS • THANK YOU!",
        artworkScope: "#carouselHome",
        slideSelector: ".carousel-item",
        artworkPaths,
        newsScope: ".g--news__column",
        newsHeading: ".g--main-card__title",
        newsDate: ".g--main-card__date",
        recapPath: "/noticia/mad-cool-festival-2026-tenth-anniversary",
        recapTitle,
        newsCount: 3,
      },
    },
  ],
};
