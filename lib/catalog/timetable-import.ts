import { createHash, randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { notificationEventsForChanges } from "../ingestion/notification-events.ts";
import { isOfficialTimetableSource, validateFestivalTimetable } from "../timetables.ts";
import type { Festival, TimetableEntry } from "../domain/festival.ts";
import { createPublication } from "./publication-effects.ts";
import { within } from "../transaction-bridge.ts";

export async function importTimetable(
  db: PrismaClient,
  input: { festivalSlug: string; editionYear: number; entries: TimetableEntry[] },
  checkOnly = true,
) {
  if (!Number.isInteger(input.editionYear)) throw new Error("An explicit editionYear is required");
  return db.$transaction(
    async (tx) => {
      const edition = await tx.festivalEdition.findFirstOrThrow({
        where: { festival: { slug: input.festivalSlug }, year: input.editionYear },
        include: { festival: true, timetable: true },
      });
      await tx.$queryRaw`SELECT id FROM "FestivalEdition" WHERE id = ${edition.id} FOR UPDATE`;
      // Re-read after the lock to detect concurrent timetable or catalogue edits.
      const current = await tx.festivalEdition.findUniqueOrThrow({
        where: { id: edition.id },
        include: { festival: true, timetable: true },
      });
      const festival = {
        officialUrl: current.festival.officialUrl,
        startDate: current.startDate?.toISOString().slice(0, 10),
        endDate: current.endDate?.toISOString().slice(0, 10),
      } as Festival;
      const entries = validateFestivalTimetable(festival, input.entries);
      if (!entries.length) throw new Error("Empty timetable requires separate removal review");
      if (new Set(entries.map((entry) => entry.timeZone)).size !== 1)
        throw new Error("A timetable must use one IANA timezone");
      // Stable organizer IDs are edition-scoped and only accepted from reviewed
      // source rows. Do not silently drop or reassign a previously published ID.
      const identifiedEntries = new Map(
        entries
          .filter((entry) => entry.sourcePerformanceId)
          .map((entry) => [entry.sourcePerformanceId, entry]),
      );
      for (const previous of current.timetable) {
        if (!previous.sourcePerformanceId) continue;
        const next = identifiedEntries.get(previous.sourcePerformanceId);
        if (!next)
          throw new Error(
            "An identified performance requires an explicit retained or cancelled row",
          );
        if (!previous.sourceUrl || !isOfficialTimetableSource(next.sourceUrl, previous.sourceUrl)) {
          throw new Error(
            "An identified performance cannot change organizer source hosts without review",
          );
        }
        if (next.artist.normalize("NFC") !== previous.artistName.normalize("NFC")) {
          throw new Error(
            "Changing an identified performance's artist requires separate identity review",
          );
        }
        if (previous.observedAt && Date.parse(next.observedAt) < previous.observedAt.valueOf()) {
          throw new Error("An identified performance cannot be overwritten by older evidence");
        }
      }
      const normalize = (items: TimetableEntry[]) =>
        items
          .map((item) => ({
            date: item.date,
            stage: item.stage,
            start: item.start,
            artist: item.artist,
            timeZone: item.timeZone,
            status: item.status,
            sourceUrl: item.sourceUrl,
            observedAt: new Date(item.observedAt).toISOString(),
            sourcePerformanceId: item.sourcePerformanceId ?? null,
            startsAt: item.window ? new Date(item.window.startsAt).toISOString() : null,
            endsAt: item.window ? new Date(item.window.endsAt).toISOString() : null,
          }))
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      const before = normalize(
        current.timetable.map((row) => ({
          date: row.date.toISOString().slice(0, 10),
          stage: row.stage,
          start: row.start,
          artist: row.artistName,
          timeZone: row.timeZone ?? "UTC",
          sourcePerformanceId: row.sourcePerformanceId ?? undefined,
          status: row.status === "CANCELLED" ? "cancelled" : "scheduled",
          sourceUrl: row.sourceUrl ?? current.festival.officialUrl,
          observedAt: (row.observedAt ?? current.sourceUpdatedAt).toISOString(),
          window:
            row.startsAt && row.endsAt
              ? { startsAt: row.startsAt.toISOString(), endsAt: row.endsAt.toISOString() }
              : undefined,
        })),
      );
      const after = normalize(entries);
      const hash = (value: unknown) =>
        createHash("sha256").update(JSON.stringify(value)).digest("hex");
      const summary = {
        beforeCount: before.length,
        afterCount: after.length,
        beforeHash: hash(before),
        afterHash: hash(after),
      };
      const changed = summary.beforeHash !== summary.afterHash;
      if (!checkOnly && changed) {
        await tx.timetablePerformance.deleteMany({ where: { editionId: current.id } });
        await tx.timetablePerformance.createMany({
          data: entries.map((entry) => ({
            editionId: current.id,
            artistName: entry.artist,
            date: new Date(entry.date + "T00:00:00Z"),
            stage: entry.stage,
            start: entry.start,
            timeZone: entry.timeZone,
            sourcePerformanceId: entry.sourcePerformanceId ?? null,
            status: entry.status === "cancelled" ? "CANCELLED" : "ANNOUNCED",
            sourceUrl: entry.sourceUrl,
            observedAt: new Date(entry.observedAt),
            startsAt: entry.window ? new Date(entry.window.startsAt) : null,
            endsAt: entry.window ? new Date(entry.window.endsAt) : null,
          })),
        });
        // A newer observation of the same performances is stored, but it is not a published change.
        const performances = (items: typeof after) =>
          items.map(({ observedAt: _observedAt, ...performance }) => performance);
        if (hash(performances(before)) !== hash(performances(after))) {
          const { slug, name } = current.festival;
          const actorLabel = "reviewed-timetable-import";
          await tx.adminAuditEntry.create({
            data: {
              action: "timetable.publish",
              actorLabel,
              target: current.id,
              resourceKind: "FESTIVAL",
              resourceKey: slug,
              beforeValue: before,
              afterValue: after,
            },
          });
          const days = [...new Set([after[0].date, after[after.length - 1].date])].join(" to ");
          const firstTimetable = notificationEventsForChanges(
            { slug, name, editionYear: current.year },
            [
              {
                kind: "timetable_published",
                field: "timetable",
                after: days,
                reviewRequired: false,
              },
            ],
            new Date().toISOString(),
          );
          await createPublication(await within(tx), {
            source: "ADMIN",
            sourceId: `timetable:${randomUUID()}`,
            festivalSlug: slug,
            editionId: current.id,
            editionYear: current.year,
            actorLabel,
            fields: ["timetable"],
            evidence: { sourceUrls: [...new Set(after.map((item) => item.sourceUrl))], ...summary },
            effects: {
              sourceNote: { none: "Each performance names its source" },
              sourceClock: { none: "Each performance has its own observation time" },
              festivalAlert:
                current.recordState === "CURRENT" && !before.length
                  ? firstTimetable
                  : { none: "Only the first timetable of a current edition has an alert" },
              playlist: { none: "The roster does not change" },
            },
          });
        }
      }
      return { checkOnly, changed: changed ? 1 : 0, ...summary };
    },
    { isolationLevel: "Serializable" },
  );
}
