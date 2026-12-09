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
        newsCards: [
          {
            path: "/noticia/mad-cool-festival-2026-tenth-anniversary",
            title: recapTitle,
            date: "2026-08-03",
          },
          {
            path: "/noticia/discover-mad-cool-food-court",
            title: "Discover Mad Cool Food Court",
            date: "2026-07-02",
          },
          {
            path: "/noticia/your-vip-experience-at-mad-cool-2026-starts-here",
            title: "Your VIP experience at Mad Cool 2026 starts here",
            date: "2026-06-29",
          },
        ],
      },
    },
  ],
};
