export function spotifyPlannerLanguage(value: string | null | undefined) {
  return value === "en" || value === "de" || value === "ru" ? value : null;
}

export function spotifyPlannerReturn(
  language: NonNullable<ReturnType<typeof spotifyPlannerLanguage>>,
  outcome: "connected" | "signin" | "unavailable" | "failed",
  base: string,
) {
  return Response.redirect(new URL(`/${language}/planner/?spotify=${outcome}`, base));
}
