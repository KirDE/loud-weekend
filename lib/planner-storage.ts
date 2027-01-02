import { readDiscoveryPreferences } from "./discovery-preferences.ts";
import { maxTripBudgets, readTripBudgets, type TripBudgets } from "./trip-budget.ts";
import { readPlaylistExclusions } from "./playlist-selection.ts";

export const legacyPlannerYear = 2027;
export type Attendance = "going" | "maybe" | "not-going";

export const seasonAttendanceKey = /^(?!2027:)[1-9][0-9]{3}:[a-z0-9][a-z0-9-]{0,179}$/;
export function isAttendance(value: unknown): value is Attendance {
  return value === "going" || value === "maybe" || value === "not-going";
}

export function readSeasonAttendance(value: unknown): Record<string, Attendance> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, Attendance] =>
        seasonAttendanceKey.test(entry[0]) && isAttendance(entry[1]),
    ),
  );
}

/**
 * The account content that this browser last loaded or saved, by sync document kind.
 * It is stored with the plan it belongs to. Losing it is safe: the next sync asks first.
 */
type SyncedDocuments = Record<string, { id: string; payload: unknown }>;

type PlannerState = {
  favoriteFestivals: string[];
  favoriteArtists: string[];
  attendance: Record<string, Attendance>;
  seasonAttendance?: Record<string, Attendance>;
  playlistFestivals: string[];
  tripBudgets?: TripBudgets;
  playlistExcludedArtists?: string[];
  savedFilters?: unknown;
  syncedDocuments?: SyncedDocuments;
};

export function readEditionAttendance(
  state: Pick<PlannerState, "attendance" | "seasonAttendance">,
  slug: string,
  year?: number,
): Attendance | undefined {
  if (year === legacyPlannerYear && Object.hasOwn(state.attendance, slug))
    return state.attendance[slug];
  if (year === legacyPlannerYear) return undefined;
  return year === undefined ? undefined : state.seasonAttendance?.[`${year}:${slug}`];
}

function mergeSelection(current: string[], remote?: string[], expected?: string[]) {
  if (!remote) return current;
  if (!expected) return [...new Set([...current, ...remote])];
  const before = new Set(expected);
  const after = new Set(current);
  return [
    ...new Set([
      ...remote.filter((key) => !before.has(key) || after.has(key)),
      ...current.filter((key) => !before.has(key)),
    ]),
  ];
}

function applyLocalChanges<T>(
  remote: Record<string, T>,
  current: Record<string, T>,
  expected: Record<string, T>,
) {
  const result = new Map(Object.entries(remote));
  for (const key of new Set([...Object.keys(expected), ...Object.keys(current)])) {
    if (sameValue(current[key], expected[key])) continue;
    if (Object.hasOwn(current, key)) result.set(key, current[key]);
    else result.delete(key);
  }
  return Object.fromEntries(result);
}

export function mergePlannerState(
  current: PlannerState,
  remote: Partial<PlannerState>,
  expected?: PlannerState,
) {
  // After an account merge, the response already includes the request snapshot.
  // Replay only the edits made while that request was in flight.
  const attendance =
    expected && remote.attendance
      ? applyLocalChanges(remote.attendance, current.attendance, expected.attendance)
      : { ...remote.attendance, ...current.attendance };
  const currentFilters = readDiscoveryPreferences(current.savedFilters);
  const filters =
    expected && remote.savedFilters !== undefined
      ? applyLocalChanges(
          readDiscoveryPreferences(remote.savedFilters),
          currentFilters,
          readDiscoveryPreferences(expected.savedFilters),
        )
      : { ...currentFilters, ...(remote.savedFilters as object) };
  const seasonAttendance =
    expected && remote.seasonAttendance
      ? applyLocalChanges(
          remote.seasonAttendance,
          current.seasonAttendance ?? {},
          expected.seasonAttendance ?? {},
        )
      : remote.seasonAttendance
        ? { ...remote.seasonAttendance, ...current.seasonAttendance }
        : current.seasonAttendance;
  const tripBudgets =
    expected && remote.tripBudgets
      ? applyLocalChanges(remote.tripBudgets, current.tripBudgets ?? {}, expected.tripBudgets ?? {})
      : { ...remote.tripBudgets, ...current.tripBudgets };
  const playlistExcludedArtists =
    expected && remote.playlistExcludedArtists
      ? (readPlaylistExclusions(
          mergeSelection(
            current.playlistExcludedArtists ?? [],
            remote.playlistExcludedArtists,
            expected.playlistExcludedArtists ?? [],
          ),
        ) ?? current.playlistExcludedArtists)
      : (remote.playlistExcludedArtists ?? current.playlistExcludedArtists);
  const budgetsFit = Object.keys(tripBudgets).length <= maxTripBudgets;
  const syncedDocuments = { ...current.syncedDocuments, ...remote.syncedDocuments };
  // At a limit this device keeps its own entries and has not taken over the account copy.
  if (!budgetsFit) delete syncedDocuments.budgets;
  if (remote.playlistExcludedArtists && playlistExcludedArtists === current.playlistExcludedArtists)
    delete syncedDocuments.collections;
  return {
    favoriteFestivals: mergeSelection(
      current.favoriteFestivals,
      remote.favoriteFestivals,
      expected?.favoriteFestivals,
    ),
    favoriteArtists: mergeSelection(
      current.favoriteArtists,
      remote.favoriteArtists,
      expected?.favoriteArtists,
    ),
    playlistFestivals: mergeSelection(
      current.playlistFestivals,
      remote.playlistFestivals,
      expected?.playlistFestivals,
    ),
    attendance,
    seasonAttendance,
    tripBudgets: budgetsFit ? tripBudgets : (current.tripBudgets ?? {}),
    playlistExcludedArtists,
    savedFilters: readDiscoveryPreferences(filters),
    ...(Object.keys(syncedDocuments).length > 0 && { syncedDocuments }),
  };
}

export function serializePlannerState(state: PlannerState) {
  const { tripBudgets, ...original } = state;
  return JSON.stringify(tripBudgets && Object.keys(tripBudgets).length ? state : original);
}

const persistedSlug = /^[a-z0-9][a-z0-9-]{0,179}$/;
export const plannerStorageKey = "festival-radar-planner-v1";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readSelection(value: unknown, valid: (value: string) => boolean) {
  return Array.isArray(value)
    ? [...new Set(value.filter((item): item is string => typeof item === "string" && valid(item)))]
    : [];
}

export function parsePlannerState(value: string) {
  let decoded: unknown;
  try {
    decoded = JSON.parse(value);
  } catch {
    // A broken payload must not prevent the planner from starting.
  }
  const parsed = record(decoded);
  if (Object.hasOwn(parsed, "version") && parsed.version !== 1) {
    throw new Error("Unsupported planner storage version");
  }
  const seasonAttendance = readSeasonAttendance(parsed.seasonAttendance);
  const attendance = Object.fromEntries(
    Object.entries(record(parsed.attendance)).filter(
      (entry): entry is [string, Attendance] =>
        persistedSlug.test(entry[0]) && isAttendance(entry[1]),
    ),
  );
  return {
    favoriteFestivals: readSelection(parsed.favoriteFestivals, (slug) => persistedSlug.test(slug)),
    favoriteArtists: readSelection(parsed.favoriteArtists, (key) => !!key.trim()),
    attendance,
    seasonAttendance: Object.keys(seasonAttendance).length ? seasonAttendance : undefined,
    tripBudgets: readTripBudgets(parsed.tripBudgets),
    playlistFestivals: readSelection(parsed.playlistFestivals, (slug) => persistedSlug.test(slug)),
    playlistExcludedArtists: readPlaylistExclusions(parsed.playlistExcludedArtists),
    savedFilters: readDiscoveryPreferences(parsed.savedFilters),
    ...(Object.hasOwn(parsed, "syncedDocuments") && {
      syncedDocuments: record(parsed.syncedDocuments) as SyncedDocuments,
    }),
  };
}

export type BrowserPlanner = ReturnType<typeof parsePlannerState>;

export function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right))
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => sameValue(value, right[index]))
    );
  const other = right as Record<string, unknown>;
  // Object insertion order is not persisted meaning; array order still matters.
  const entries = Object.entries(left).filter(([, value]) => value !== undefined);
  return (
    entries.length === Object.values(other).filter((value) => value !== undefined).length &&
    entries.every(([key, value]) => Object.hasOwn(other, key) && sameValue(value, other[key]))
  );
}

/** Keep unchanged field identities so account readbacks still detect intervening edits. */
export function reusePlannerFields(previous: BrowserPlanner, next: BrowserPlanner): BrowserPlanner {
  // Use the same representation as the storage decoder for an empty season.
  if (next.seasonAttendance && !Object.keys(next.seasonAttendance).length)
    next = { ...next, seasonAttendance: undefined };
  const fields = Object.keys(next) as (keyof BrowserPlanner)[];
  if (fields.every((key) => sameValue(next[key], previous[key]))) return previous;
  const unchanged = fields.filter((key) => sameValue(next[key], previous[key]));
  return { ...next, ...Object.fromEntries(unchanged.map((key) => [key, previous[key]])) };
}

function rebaseRecord<T extends object>(base: T, local: T, remote: T): T {
  const result = new Map(Object.entries(remote));
  const keys = new Set([...Object.keys(base), ...Object.keys(local)] as (keyof T & string)[]);
  for (const key of keys) {
    if (sameValue(base[key], local[key])) continue;
    if (Object.hasOwn(local, key)) result.set(key, local[key]);
    else result.delete(key);
  }
  return Object.fromEntries(result) as T;
}

/** Only unsaved edits are replayed. For the same entry, the last successful commit wins. */
export function rebaseBrowserPlanner(
  base: BrowserPlanner,
  local: BrowserPlanner,
  remote: BrowserPlanner,
) {
  const tripBudgets = rebaseRecord(base.tripBudgets, local.tripBudgets, remote.tripBudgets);
  const exclusions = mergeSelection(
    local.playlistExcludedArtists ?? [],
    remote.playlistExcludedArtists ?? [],
    base.playlistExcludedArtists ?? [],
  );
  const playlistExcludedArtists = readPlaylistExclusions(exclusions);
  if (Object.keys(tripBudgets).length > maxTripBudgets || !playlistExcludedArtists)
    return undefined;
  const seasonAttendance = rebaseRecord(
    base.seasonAttendance ?? {},
    local.seasonAttendance ?? {},
    remote.seasonAttendance ?? {},
  );
  return reusePlannerFields(local, {
    favoriteFestivals: mergeSelection(
      local.favoriteFestivals,
      remote.favoriteFestivals,
      base.favoriteFestivals,
    ),
    favoriteArtists: mergeSelection(
      local.favoriteArtists,
      remote.favoriteArtists,
      base.favoriteArtists,
    ),
    attendance: rebaseRecord(base.attendance, local.attendance, remote.attendance),
    seasonAttendance: Object.keys(seasonAttendance).length ? seasonAttendance : undefined,
    tripBudgets,
    playlistFestivals: mergeSelection(
      local.playlistFestivals,
      remote.playlistFestivals,
      base.playlistFestivals,
    ),
    playlistExcludedArtists:
      playlistExcludedArtists.length ||
      local.playlistExcludedArtists ||
      remote.playlistExcludedArtists
        ? playlistExcludedArtists
        : undefined,
    savedFilters: rebaseRecord(base.savedFilters, local.savedFilters, remote.savedFilters),
  });
}

type PlannerStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function readBrowserPlanner(storage: () => PlannerStorage) {
  try {
    const raw = storage().getItem(plannerStorageKey);
    return { readable: true as const, state: raw === null ? undefined : parsePlannerState(raw) };
  } catch {
    return { readable: false as const };
  }
}

export function saveBrowserPlanner(
  storage: () => PlannerStorage,
  state: PlannerState,
  updateRelatedData?: () => void,
): boolean {
  try {
    const store = storage();
    const previous = store.getItem(plannerStorageKey);
    const next = serializePlannerState(state);
    if (previous !== next) store.setItem(plannerStorageKey, next);
    try {
      updateRelatedData?.();
    } catch (error) {
      if (previous !== next) {
        if (previous === null) store.removeItem(plannerStorageKey);
        else store.setItem(plannerStorageKey, previous);
      }
      throw error;
    }
    return true;
  } catch {
    return false;
  }
}
