/** The pages of the planner in the order of its navigation. */
export const plannerViews = {
  plan: {
    path: "/planner/",
    label: { en: "My plan", de: "Mein Plan", ru: "Мой план" },
    title: { en: "My festival plan", de: "Mein Festivalplan", ru: "Мой фестивальный план" },
  },
  playlist: {
    path: "/planner/playlist/",
    label: { en: "Playlist", de: "Playlist", ru: "Плейлист" },
    title: {
      en: "My festival playlist",
      de: "Meine Festival-Playlist",
      ru: "Мой фестивальный плейлист",
    },
  },
  artists: {
    path: "/planner/artists/",
    label: { en: "My artists", de: "Meine Künstler", ru: "Мои артисты" },
    title: { en: "My artists", de: "Meine Künstler", ru: "Мои артисты" },
  },
} as const;

export type PlannerView = keyof typeof plannerViews;
