type CompletedBy = "recipe" | "binding" | "codeRelease" | "none";
type SourceEvent = { sourceId: string; at: Date };

export type MaintenanceEvent = SourceEvent &
  (
    | {
        type: "started";
        kind: "onboarding" | "repair";
        reason: string;
        /** Work on a source that still runs ends only after a change, not with its next check. */
        needsChange: boolean;
      }
    | {
        type: "changed";
        completedBy: Exclude<CompletedBy, "none">;
        revision: number | null;
      }
    | { type: "closed" }
    /** A run without an error that proved a field, or found the watched page unchanged. */
    | { type: "verified"; claimedAt: Date; revision: number }
  );

type MaintenanceItem = {
  sourceId: string;
  kind: "onboarding" | "repair" | null;
  reason: string | null;
  /** Null means that nobody recorded the start. It is never estimated. */
  startedAt: Date | null;
  changedAt: Date | null;
  endedAt: Date | null;
  completedBy: CompletedBy;
  revision: number | null;
};

const effort: CompletedBy[] = ["none", "recipe", "binding", "codeRelease"];

/** Pair recorded starts, audited changes and verified runs. A source has one open item at a time. */
export function maintenanceItems(events: readonly MaintenanceEvent[]) {
  const items: MaintenanceItem[] = [];
  const open = new Map<string, { item: MaintenanceItem; needsChange: boolean }>();
  const begin = (sourceId: string, needsChange: boolean, start: Partial<MaintenanceItem>) => {
    const item: MaintenanceItem = {
      sourceId,
      kind: null,
      reason: null,
      startedAt: null,
      changedAt: null,
      endedAt: null,
      completedBy: "none",
      revision: null,
      ...start,
    };
    items.push(item);
    const entry = { item, needsChange };
    open.set(sourceId, entry);
    return entry;
  };
  for (const event of events.toSorted((a, b) => a.at.getTime() - b.at.getTime())) {
    const { sourceId, at } = event;
    const entry = open.get(sourceId);
    if (event.type === "started") {
      const { kind, reason, needsChange } = event;
      if (!entry) begin(sourceId, needsChange, { kind, reason, startedAt: at });
    } else if (event.type === "changed") {
      const { item } = entry ?? begin(sourceId, true, {});
      item.changedAt = at;
      item.revision = event.revision ?? item.revision;
      if (effort.indexOf(event.completedBy) > effort.indexOf(item.completedBy))
        item.completedBy = event.completedBy;
    } else if (entry) {
      const { item, needsChange } = entry;
      if (event.type === "verified") {
        // Only a run that was claimed after the last change can prove it.
        const since = item.changedAt ?? (needsChange ? null : item.startedAt);
        if (!since || event.claimedAt < since) continue;
        item.revision ??= event.revision;
      } else item.completedBy = "none";
      item.endedAt = at;
      open.delete(sourceId);
    }
  }
  return items;
}
