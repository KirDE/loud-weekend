import { and, or } from "@prisma/orm-postgres/orm-client";
import type { DatabaseReader, Fields } from "../database.ts";

// Aggregate only; never expose source identifiers, URLs, parser keys, errors or event payloads.
// `unknownParserKeys` keeps its deployed name. It counts enabled sources the importer
// cannot claim, because no recipe is selected or the configuration is incomplete.

/** Enabled sources with a selected recipe and a complete configuration. The importer claims only these. */
export const isClaimable = (source: Fields<"FestivalSource">) =>
  and(
    source.enabled.eq(true),
    source.configurationBackfilledAt.isNotNull(),
    source.festivalId.isNotNull(),
    source.editionId.isNotNull(),
    source.parserKey.isNotNull(),
    source.cadenceSeconds.gt(0),
    source.recipeActivation.some((selection) => selection.revision.isNotNull()),
  );

export async function dueWorkerHealth({ orm }: DatabaseReader, now = new Date()) {
  if (!Number.isFinite(now.getTime())) throw new Error("Invalid health clock");
  const hourAgo = new Date(now.getTime() - 60 * 60_000);
  const { FestivalSource, IngestionNotificationOutbox } = orm.public;
  const enabled = FestivalSource.where({ enabled: true });
  const claimable = FestivalSource.where(isClaimable);
  const unclaimed = claimable.where((source) =>
    or(source.leaseExpiresAt.isNull(), source.leaseExpiresAt.lte(now)),
  );
  const leased = claimable.where((source) => source.leaseOwner.isNotNull());
  const pending = IngestionNotificationOutbox.where({ deliveredAt: null });
  const counts = await Promise.all([
    countSources(
      unclaimed.where((source) => or(source.nextRunAt.isNull(), source.nextRunAt.lte(now))),
    ),
    countSources(unclaimed.where((source) => source.nextRunAt.lte(hourAgo))),
    countSources(leased.where((source) => source.leaseExpiresAt.gt(now))),
    countSources(leased.where((source) => source.leaseExpiresAt.lte(now))),
    countSources(enabled.where((source) => source.consecutiveFailures.gt(0))),
    countSources(enabled),
    countSources(claimable),
  ]);
  const [due, queueLagged, active, expired, error, allEnabled, allClaimable] = counts;
  const [outbox, lagged] = await Promise.all([
    pending.aggregate((events) => ({ count: events.count() })),
    pending
      .where((event) => event.createdAt.lte(hourAgo))
      .aggregate((events) => ({ count: events.count() })),
  ]);
  return {
    due,
    queueLaggedOverHour: queueLagged,
    active,
    expired,
    error,
    outboxPending: outbox.count,
    outboxLaggedOverHour: lagged.count,
    unknownParserKeys: allEnabled - allClaimable,
  };
}

type Sources = ReturnType<DatabaseReader["orm"]["public"]["FestivalSource"]["where"]>;
const countSources = async (sources: Sources) =>
  (await sources.aggregate((rows) => ({ count: rows.count() }))).count;
