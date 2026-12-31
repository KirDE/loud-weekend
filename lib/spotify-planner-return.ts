/** `planner` is the parameter of the link that started the connection. A cookie keeps it until the return. */
export function spotifyPlannerReturn(
  planner: string,
  outcome: "connected" | "signin" | "unavailable" | "failed",
  base: string,
) {
  const path = planner === "playlist" ? "/planner/playlist/" : "/planner/";
  return Response.redirect(new URL(`${path}?spotify=${outcome}`, base));
}
