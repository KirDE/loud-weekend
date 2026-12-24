export const adminQueuePageSize = 100;

const changeViews = ["pending", "conflicts", "reviewed"] as const;
export type AdminChangeView = (typeof changeViews)[number];
export type AdminQueueQuery = { view: AdminChangeView; changes: number; submissions: number };
export type AdminQueuePage = { start: number; total: number; pending: number };

const offset = (value: unknown) =>
  typeof value === "string" && /^[1-9][0-9]{0,8}$/.test(value) ? Number(value) : 0;

export function parseAdminQueue(
  params: Record<string, string | string[] | undefined>,
): AdminQueueQuery {
  return {
    view: changeViews.find((view) => view === params.view) ?? "pending",
    changes: offset(params.changes),
    submissions: offset(params.submissions),
  };
}

export function adminQueueHref({ view, changes, submissions }: AdminQueueQuery) {
  return `/admin/?view=${view}&changes=${changes}&submissions=${submissions}`;
}

/** Falls back to the last page when decisions left fewer rows than the requested start. */
export function adminQueueStart(requested: number, total: number) {
  const lastPage = Math.max(0, Math.ceil(total / adminQueuePageSize) - 1) * adminQueuePageSize;
  return requested < total ? requested : lastPage;
}
