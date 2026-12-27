export function spotifyPlannerReturn(
  outcome: "connected" | "signin" | "unavailable" | "failed",
  base: string,
) {
  return Response.redirect(new URL(`/planner/?spotify=${outcome}`, base));
}
