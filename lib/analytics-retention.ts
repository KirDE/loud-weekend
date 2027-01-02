import type { DatabaseReader } from "./database.ts";

export function retentionDaysFrom(value?: string) {
  const raw = value ?? "90";
  const retentionDays = Number.parseInt(raw, 10);
  if (
    !/^\d+$/.test(raw) ||
    !Number.isInteger(retentionDays) ||
    retentionDays < 1 ||
    retentionDays > 730
  ) {
    throw new Error("ANALYTICS_RETENTION_DAYS must be an integer from 1 to 730");
  }
  return retentionDays;
}

export function analyticsCutoff(retentionDays: number, now = new Date()) {
  const cutoff = new Date(now);
  cutoff.setUTCHours(0, 0, 0, 0);
  cutoff.setUTCDate(cutoff.getUTCDate() - retentionDays);
  return cutoff;
}

export async function pruneAnalytics(
  { orm }: Pick<DatabaseReader, "orm">,
  retentionValue?: string,
  now = new Date(),
) {
  const { AnalyticsDaily, ProductEventDaily } = orm.public;
  const retentionDays = retentionDaysFrom(retentionValue);
  const cutoff = analyticsCutoff(retentionDays, now).toISOString();
  const firstKeptDay = cutoff.slice(0, 10);
  return {
    deletedAggregateRows: await AnalyticsDaily.where((row) =>
      row.day.lt(firstKeptDay),
    ).deleteAndCount(),
    deletedProductEventRows: await ProductEventDaily.where((row) =>
      row.day.lt(firstKeptDay),
    ).deleteAndCount(),
    cutoff,
    retentionDays,
  };
}
