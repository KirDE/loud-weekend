/** The pages of the planner in the order of its navigation. */
export const plannerViews = {
  plan: {
    path: "/planner/",
    label: { en: "My plan", de: "Mein Plan", ru: "Мой план" },
    title: { en: "My festival plan", de: "Mein Festivalplan", ru: "Мой фестивальный план" },
  },
  calendar: {
    path: "/planner/calendar/",
    label: { en: "Calendar and map", de: "Kalender und Karte", ru: "Календарь и карта" },
    title: { en: "Calendar and map", de: "Kalender und Karte", ru: "Календарь и карта" },
  },
  budget: {
    path: "/planner/budget/",
    label: { en: "Budgets", de: "Budgets", ru: "Бюджеты" },
    title: { en: "Trip budgets", de: "Reisebudgets", ru: "Бюджеты поездок" },
  },
  playlist: {
    path: "/planner/playlist/",
    label: { en: "Playlist", de: "Playlist", ru: "Плейлист" },
    title: {
      en: "My playlist",
      de: "Meine Playlist",
      ru: "Мой плейлист",
    },
  },
  artists: {
    path: "/planner/artists/",
    label: { en: "My artists", de: "Meine Künstler", ru: "Мои артисты" },
    title: { en: "My artists", de: "Meine Künstler", ru: "Мои артисты" },
  },
} as const;

export type PlannerView = keyof typeof plannerViews;
