"use client";

import { CalendarSubscription } from "./CalendarSubscription";
import { useEffect, useState } from "react";
import { z } from "zod";
import { planShareScope, planShareSlug } from "@/lib/plan-share-policy";
import { takeSpotifyOutcome } from "@/lib/planner-return";
import { readTripBudgets } from "@/lib/trip-budget";
import { readDiscoveryPreferences } from "@/lib/discovery-preferences";
import { readCollections, mergeCollections } from "@/lib/collections";
import { readSeasonAttendance, sameValue } from "@/lib/planner-storage";
import { useLanguage } from "./LanguageProvider";
import { emptyPlannerState, type PlannerState, useLocalPlanner } from "./LocalPlanner";
type Kind =
  "favorites" | "collections" | "saved-filters" | "plans" | "season-attendance" | "budgets";
type Document = { id: string; payload: unknown; revision: number; updatedAt: string };
type ConflictMode = "replace" | "merge" | "spotify";
type Conflict = { kind: Kind; remote: Document; mode: ConflictMode };
const kinds: Kind[] = [
  "favorites",
  "collections",
  "plans",
  "season-attendance",
  "budgets",
  // Last, because a merge can stop here with a question.
  "saved-filters",
];
const documentKinds: Record<Kind, string> = {
  favorites: "FAVORITES",
  collections: "COLLECTIONS",
  "saved-filters": "SAVED_FILTERS",
  plans: "FESTIVAL_PLANS",
  "season-attendance": "SEASON_ATTENDANCE",
  budgets: "TRIP_BUDGETS",
};
const favoritesPayload = z.object({
  favoriteFestivals: z.array(z.string()).optional(),
  favoriteArtists: z.array(z.string()).optional(),
});
const shareResult = z.object({
  share: z
    .object({ slug: z.string().regex(planShareSlug), expiresAt: z.iso.datetime() })
    .nullable(),
});
const plansPayload = z.object({
  attendance: z.record(z.string(), z.enum(["going", "maybe", "not-going"])).optional(),
});
const savedFiltersPayload = z.object({
  savedFilters: z
    .object({
      query: z.string(),
      country: z.string(),
      announcedOnly: z.boolean(),
      month: z.string(),
      ticketsOnly: z.boolean(),
      genre: z.string(),
      origin: z.string(),
      maxDistance: z.string(),
    })
    .partial(),
});
const labels = {
  en: {
    title: "Account sync",
    local: "Your plan is stored in this browser.",
    migrate: "Merge this device into my account",
    replace: "Use account data on this device",
    noAccountData: "No account data to use yet.",
    sync: "Sync now",
    syncing: "Syncing…",
    current: "Everything is synchronized.",
    resolved: "Conflict resolved. Sync again to send other local changes.",
    conflict: "A newer version exists on another device. Nothing was overwritten.",
    keepLocal: "Keep this device",
    keepRemote: "Use other device",
    share: "Create public plan link",
    shareScope:
      "Anyone with the link can see your synced festival attendance for every season, " +
      "including future changes.",
    consent: "I agree to share my festival attendance.",
    rotate: "Replace public plan link",
    revoke: "Revoke public plan link",
    noShare: "No active public plan link.",
    expiresOn: "Expires",
    expiry: "Link expiry (up to 30 days)",
    copy: "Copy link",
    copied: "Copied",
    expired: "Expired links return Not Found.",
    spotify: "Spotify",
    connect: "Connect or reconnect Spotify",
    connectFailed: "Spotify could not be connected. Try again later.",
    import: "Import playlists",
    last: "Last successful import",
    imported: "Saved imported playlists",
    empty: "No imported playlists yet.",
    tracks: "tracks",
    failed: "Sync failed. Reconnect and try again.",
    importFailed: "Import failed. Try again later.",
    reconnect: "No valid connection to Spotify. Connect Spotify, then import again.",
    retry: "Retry account sync setup",
    login: "Sign in to keep it on all your devices or to share it with a link.",
    signIn: "Sign in",
  },
  de: {
    title: "Konto-Synchronisierung",
    local: "Dein Plan ist in diesem Browser gespeichert.",
    migrate: "Dieses Gerät mit meinem Konto zusammenführen",
    replace: "Kontodaten auf diesem Gerät verwenden",
    noAccountData: "Im Konto sind noch keine Daten gespeichert.",
    sync: "Jetzt synchronisieren",
    syncing: "Synchronisiere…",
    current: "Alles ist synchronisiert.",
    resolved: "Konflikt gelöst. Synchronisiere erneut, um weitere lokale Änderungen zu übertragen.",
    conflict: "Auf einem anderen Gerät gibt es eine neuere Version. Nichts wurde überschrieben.",
    keepLocal: "Dieses Gerät behalten",
    keepRemote: "Anderes Gerät verwenden",
    share: "Öffentlichen Plan-Link erstellen",
    shareScope:
      "Wer den Link hat, kann deine synchronisierten Teilnahmeangaben aus allen Saisons " +
      "und spätere Änderungen sehen.",
    consent: "Ich möchte meine Teilnahmeangaben teilen.",
    rotate: "Öffentlichen Plan-Link ersetzen",
    revoke: "Öffentlichen Plan-Link widerrufen",
    noShare: "Kein aktiver öffentlicher Plan-Link.",
    expiresOn: "Läuft ab am",
    expiry: "Link-Ablauf (bis zu 30 Tage)",
    copy: "Link kopieren",
    copied: "Kopiert",
    expired: "Abgelaufene Links zeigen „Nicht gefunden“.",
    spotify: "Spotify",
    connect: "Spotify verbinden oder neu verbinden",
    connectFailed: "Spotify konnte nicht verbunden werden. Versuche es später erneut.",
    import: "Playlists importieren",
    last: "Letzter erfolgreicher Import",
    imported: "Gespeicherte importierte Playlists",
    empty: "Noch keine Playlists importiert.",
    tracks: "Titel",
    failed: "Synchronisierung fehlgeschlagen. Neu verbinden und erneut versuchen.",
    importFailed: "Import fehlgeschlagen. Versuche es später erneut.",
    reconnect:
      "Keine gültige Verbindung zu Spotify. Verbinde Spotify und starte den Import erneut.",
    retry: "Konto-Synchronisierung erneut einrichten",
    login: "Melde dich an, um ihn auf allen deinen Geräten zu nutzen oder per Link zu teilen.",
    signIn: "Anmelden",
  },
  ru: {
    title: "Синхронизация аккаунта",
    local: "Ваш план хранится в этом браузере.",
    migrate: "Объединить данные устройства с аккаунтом",
    replace: "Использовать данные аккаунта на устройстве",
    noAccountData: "В аккаунте пока нет сохранённых данных.",
    sync: "Синхронизировать",
    syncing: "Синхронизация…",
    current: "Всё синхронизировано.",
    resolved:
      "Конфликт решён. Запустите синхронизацию ещё раз, чтобы отправить остальные локальные изменения.",
    conflict: "На другом устройстве есть более новая версия. Ничего не перезаписано.",
    keepLocal: "Оставить данные устройства",
    keepRemote: "Взять данные другого устройства",
    share: "Создать публичную ссылку на план",
    shareScope:
      "Любой, у кого есть ссылка, увидит синхронизированные отметки об участии за все сезоны " +
      "и будущие изменения.",
    consent: "Я согласен поделиться отметками об участии.",
    rotate: "Заменить публичную ссылку на план",
    revoke: "Отозвать публичную ссылку на план",
    noShare: "Нет активной публичной ссылки на план.",
    expiresOn: "Истекает",
    expiry: "Срок ссылки (до 30 дней)",
    copy: "Копировать ссылку",
    copied: "Скопировано",
    expired: "Истёкшие ссылки возвращают «Не найдено».",
    spotify: "Spotify",
    connect: "Подключить или переподключить Spotify",
    connectFailed: "Не удалось подключить Spotify. Повторите попытку позже.",
    import: "Импортировать плейлисты",
    last: "Последний успешный импорт",
    imported: "Сохранённые импортированные плейлисты",
    empty: "Плейлисты ещё не импортированы.",
    tracks: "треков",
    failed: "Ошибка синхронизации. Переподключитесь и повторите.",
    importFailed: "Не удалось импортировать плейлисты. Повторите попытку позже.",
    reconnect:
      "Нет действующего подключения к Spotify. Подключите Spotify и запустите импорт снова.",
    retry: "Повторить настройку синхронизации",
    login: "Войдите, чтобы открывать его на всех своих устройствах или поделиться им по ссылке.",
    signIn: "Войти",
  },
} as const;
function playlistSelection(value: unknown) {
  const { playlistFestivals, playlistExcludedArtists } = readCollections(value);
  return { playlistFestivals, playlistExcludedArtists };
}
/** This device's selection together with the account content that this browser has never had. */
function spotifySelection(remote: Document | undefined, device: PlannerState) {
  const account = readCollections(remote?.payload);
  const known = readCollections(knownPayload("collections", remote, device));
  const withUnseen = (key: "playlistFestivals" | "playlistExcludedArtists") => {
    const before = new Set(known[key]);
    const unseen = account[key]?.filter((slug) => !before.has(slug)) ?? [];
    return device[key] && [...new Set([...unseen, ...device[key]])];
  };
  return readCollections({
    playlistFestivals: withUnseen("playlistFestivals"),
    playlistExcludedArtists: withUnseen("playlistExcludedArtists"),
  });
}
function payloads(p: PlannerState): Record<Kind, unknown> {
  return {
    favorites: { favoriteFestivals: p.favoriteFestivals, favoriteArtists: p.favoriteArtists },
    collections: readCollections({
      playlistFestivals: p.playlistFestivals,
      playlistExcludedArtists: p.playlistExcludedArtists,
    }),
    "saved-filters": { savedFilters: p.savedFilters },
    plans: { attendance: p.attendance },
    "season-attendance": { seasonAttendance: p.seasonAttendance ?? {} },
    budgets: p.tripBudgets,
  };
}
function plannerFrom(documents: Partial<Record<Kind, Document>>): PlannerState {
  const favorites = documents.favorites?.payload as z.infer<typeof favoritesPayload> | undefined;
  const plans = documents.plans?.payload as z.infer<typeof plansPayload> | undefined;
  const filters = documents["saved-filters"]?.payload as { savedFilters?: unknown } | undefined;
  const season = documents["season-attendance"];
  return {
    favoriteFestivals: favorites?.favoriteFestivals ?? emptyPlannerState.favoriteFestivals,
    favoriteArtists: favorites?.favoriteArtists ?? emptyPlannerState.favoriteArtists,
    attendance: plans?.attendance ?? emptyPlannerState.attendance,
    ...playlistSelection(documents.collections?.payload),
    savedFilters: readDiscoveryPreferences(filters?.savedFilters),
    seasonAttendance: season
      ? readSeasonAttendance(
          (season.payload as { seasonAttendance?: unknown } | null)?.seasonAttendance,
        )
      : undefined,
    tripBudgets: readTripBudgets(documents.budgets?.payload),
  };
}
/** A document's device-owned content in one form, so that equal selections compare equal. */
function comparablePayload(kind: Kind, state: PlannerState) {
  const { playlistExcludedArtists = [] } = state;
  return payloads({ ...state, playlistExcludedArtists })[kind];
}
/** The account content that this browser last loaded or saved. */
function knownPayload(kind: Kind, remote: Document | undefined, device: PlannerState) {
  const synced = device.syncedDocuments?.[kind];
  return synced && synced.id === remote?.id
    ? synced.payload
    : comparablePayload(kind, emptyPlannerState);
}
/** Whether sending this device's copy would drop account content that it has never had. */
function replacesUnseen(kind: Kind, remote: Document, device: PlannerState) {
  const account = comparablePayload(kind, plannerFrom({ [kind]: remote }));
  if (sameValue(account, comparablePayload(kind, device))) return false;
  return !sameValue(account, knownPayload(kind, remote, device));
}
function hasOwnFilters({ savedFilters }: PlannerState) {
  if (savedFilters.artistSelection?.length) return true;
  // An empty artist filter has no effect, and neither has its match mode.
  const filters = { ...savedFilters, artistSelection: undefined, artistMatch: undefined };
  return !sameValue(filters, emptyPlannerState.savedFilters);
}
function mergePayload(kind: Kind, remote: unknown, local: unknown) {
  const a = remote as Partial<PlannerState>;
  const b = local as Partial<PlannerState>;
  if (kind === "favorites")
    return {
      favoriteFestivals: Array.from(
        new Set([...(a.favoriteFestivals || []), ...(b.favoriteFestivals || [])]),
      ),
      favoriteArtists: Array.from(
        new Set([...(a.favoriteArtists || []), ...(b.favoriteArtists || [])]),
      ),
    };
  if (kind === "collections") return mergeCollections(remote, local);
  if (kind === "season-attendance")
    return {
      seasonAttendance: {
        ...readSeasonAttendance(a.seasonAttendance),
        ...readSeasonAttendance(b.seasonAttendance),
      },
    };
  if (kind === "plans") return { attendance: { ...a.attendance, ...b.attendance } };
  if (kind === "budgets") return { ...readTripBudgets(remote), ...readTripBudgets(local) };
  // Two sets of filters cannot be joined. Default filters give way to those of the account.
  return hasOwnFilters({ ...emptyPlannerState, ...b }) ? { ...a, ...b } : a;
}
export function AccountSyncPanel({
  disabled = false,
  onBusyChange,
}: {
  disabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
} = {}) {
  const planner = useLocalPlanner();
  const { language, locale, t: translate } = useLanguage();
  const t = labels[language];
  const [user, setUser] = useState<{ id: string; email: string; signal: AbortSignal } | null>(null);
  const [docs, setDocs] = useState<Partial<Record<Kind, Document>>>({});
  const [busy, setBusyState] = useState(false);
  const [message, setStatus] = useState("");
  let status = message;
  // A later successful write also stores this plan, so the warning must not outlive it.
  if (message === "unsaved") status = planner.unsaved ? translate("planUnsaved") : "";
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [activeShare, setActiveShare] = useState<
    { slug: string; expiresAt: string } | null | undefined
  >();
  const [shareConsent, setShareConsent] = useState(false);
  const shareUrl = activeShare
    ? `${location.origin}${process.env.NEXT_PUBLIC_BASE_PATH || ""}/share/${activeShare.slug}/`
    : "";
  const [expiry, setExpiry] = useState("");
  const [connectFailed, setConnectFailed] = useState(false);
  useEffect(() => {
    const outcome = takeSpotifyOutcome();
    if (outcome === "failed" || outcome === "unavailable") setConnectFailed(true);
  }, []);
  function setBusy(value: boolean) {
    setBusyState(value);
    onBusyChange?.(value);
  }
  /** Ends an action after the browser has finished its writes. A sign-out has already ended it. */
  async function finish(signal: AbortSignal, success = "") {
    const stored = await planner.settled();
    if (signal.aborted) return;
    if (success) setStatus(stored ? success : "unsaved");
    setBusy(false);
  }
  const syncHeaders = (accountId: string) => ({ "X-Sync-Account": accountId });
  async function parseDocument(kind: Kind, response: Response, accountId: string) {
    const document = (await response.json().catch(() => null))?.document as
      (Document & { kind?: string; userId?: string }) | null | undefined;
    if (document === null) return null;
    if (
      !document ||
      document.userId !== accountId ||
      typeof document.id !== "string" ||
      !document.id ||
      !Number.isSafeInteger(document.revision) ||
      document.revision < 1 ||
      document.payload === undefined ||
      document.kind !== documentKinds[kind]
    ) {
      throw new Error(t.failed);
    }
    if (kind === "collections") readCollections(document.payload);
    if (kind === "favorites" && !favoritesPayload.safeParse(document.payload).success)
      throw new Error(t.failed);
    if (kind === "plans" && !plansPayload.safeParse(document.payload).success)
      throw new Error(t.failed);
    if (kind === "saved-filters" && !savedFiltersPayload.safeParse(document.payload).success)
      throw new Error(t.failed);
    return document;
  }

  async function readWriteAcknowledgement(
    kind: Kind,
    response: Response,
    accountId: string,
    base?: Document,
  ) {
    if (!response.ok) throw new Error(t.failed);
    const document = await parseDocument(kind, response, accountId);
    if (
      !document ||
      document.revision !== (base?.revision ?? 0) + 1 ||
      (base && document.id !== base.id)
    )
      throw new Error(t.failed);
    return document;
  }

  async function readDocument(kind: Kind, accountId: string, signal: AbortSignal) {
    const response = await fetch("/api/sync/" + kind, {
      cache: "no-store",
      headers: syncHeaders(accountId),
      signal,
    });
    if (!response.ok) throw new Error(t.failed);
    return parseDocument(kind, response, accountId);
  }

  async function readDocuments(accountId: string, signal: AbortSignal) {
    const entries = await Promise.all(
      kinds.map(async (kind) => [kind, await readDocument(kind, accountId, signal)] as const),
    );
    return Object.fromEntries(entries.filter(([, document]) => document)) as Partial<
      Record<Kind, Document>
    >;
  }

  const [baseline, setBaseline] = useState<"loading" | "ready" | "failed">("loading");
  const [loadAttempt, setLoadAttempt] = useState(0);
  useEffect(() => {
    let active: AbortController | undefined;
    async function load() {
      active?.abort();
      const { signal } = (active = new AbortController());
      setBusy(false);
      setBaseline("loading");
      setUser(null);
      setDocs({});
      setConflict(null);
      setActiveShare(undefined);
      setShareConsent(false);
      setExpiry("");
      setStatus("");
      try {
        const me = await fetch("/api/auth/me", { cache: "no-store", signal });
        if (signal.aborted) return;
        if (me.status === 401) {
          setBaseline("ready");
          return;
        }
        if (!me.ok) throw new Error(t.failed);
        const { user: account } = await me.json();
        if (signal.aborted) return;
        if (
          typeof account?.id !== "string" ||
          !account.id.trim() ||
          typeof account.email !== "string" ||
          !account.email.trim()
        ) {
          throw new Error(t.failed);
        }
        setUser({ ...account, signal });
        const [documents] = await Promise.all([
          readDocuments(account.id, signal),
          readShare(account.id, signal),
        ]);
        if (signal.aborted) return;
        setDocs(documents);
        setBaseline("ready");
      } catch {
        if (signal.aborted) return;
        setBaseline("failed");
        setStatus(t.failed);
      }
    }
    const listener = () => void load();
    void load();
    window.addEventListener("loud-weekend-authenticated", listener);
    window.addEventListener("loud-weekend-signed-out", listener);
    return () => {
      active?.abort();
      window.removeEventListener("loud-weekend-authenticated", listener);
      window.removeEventListener("loud-weekend-signed-out", listener);
    };
  }, [loadAttempt]);
  async function put(
    kind: Kind,
    payload: unknown,
    base: Document | undefined,
    mode: ConflictMode,
    signal: AbortSignal,
  ) {
    if (!user) throw new Error(t.failed);
    signal.throwIfAborted();
    const accountId = user.id;
    const revision = base?.revision ?? 0;
    const response = await fetch(`/api/sync/${kind}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ payload, revision, accountId }),
      signal,
    });
    if (response.status === 409) {
      const latest = await readDocument(kind, accountId, signal);
      signal.throwIfAborted();
      if (!latest) throw new Error(t.failed);
      setConflict({ kind, remote: latest, mode });
      throw new Error("conflict");
    }
    const document = await readWriteAcknowledgement(kind, response, accountId, base);
    signal.throwIfAborted();
    setDocs((current) => ({ ...current, [kind]: document }));
    if (mode === "replace") {
      const { syncedDocuments } = accountDocumentFields(kind, document);
      planner.merge({ syncedDocuments }, planner);
    }
    return document;
  }
  function accountDocumentFields(kind: Kind, document: Document): Partial<PlannerState> {
    const state = plannerFrom({ [kind]: document });
    const fields = {
      favorites: {
        favoriteFestivals: state.favoriteFestivals,
        favoriteArtists: state.favoriteArtists,
      },
      collections: {
        playlistFestivals: state.playlistFestivals,
        playlistExcludedArtists: state.playlistExcludedArtists,
      },
      "saved-filters": { savedFilters: state.savedFilters },
      plans: { attendance: state.attendance },
      "season-attendance": { seasonAttendance: state.seasonAttendance },
      budgets: { tripBudgets: state.tripBudgets },
    };
    const payload = comparablePayload(kind, state);
    return { ...fields[kind], syncedDocuments: { [kind]: { id: document.id, payload } } };
  }

  async function synchronize(mode: "merge" | "remote" | "normal" = "normal") {
    if (!user || user.signal.aborted) return;
    const { id: accountId, signal } = user;
    setBusy(true);
    setStatus("");
    setConflict(null);
    const merged: Partial<PlannerState>[] = [];
    let success = "";
    try {
      if (mode === "remote") {
        const latest = await readDocuments(accountId, signal);
        signal.throwIfAborted();
        setDocs(latest);
        if (!Object.keys(latest).length) {
          setStatus(t.noAccountData);
          return;
        }
        for (const kind of kinds) {
          const document = latest[kind];
          if (document) planner.replaceFields(accountDocumentFields(kind, document), planner);
        }
        success = t.current;
        return;
      }
      const local = payloads(planner);
      for (const kind of kinds) {
        const remote = docs[kind];
        if (kind === "season-attendance" && !remote && !planner.seasonAttendance) continue;
        if (kind === "budgets" && !remote && !Object.keys(planner.tripBudgets).length) continue;
        const replaces =
          mode === "normal" ||
          (kind === "saved-filters" &&
            [planner, plannerFrom({ [kind]: remote })].every(hasOwnFilters));
        if (replaces && remote && replacesUnseen(kind, remote, planner)) {
          setConflict({ kind, remote, mode: "replace" });
          return;
        }
        const content =
          mode === "merge" && remote
            ? mergePayload(kind, remote.payload, local[kind])
            : local[kind];
        const saved = await put(
          kind,
          content,
          remote,
          mode === "merge" ? "merge" : "replace",
          signal,
        );
        signal.throwIfAborted();
        if (mode === "merge") merged.push(accountDocumentFields(kind, saved));
      }
      success = t.current;
    } catch (reason) {
      if (!signal.aborted && !(reason instanceof Error && reason.message === "conflict"))
        setStatus(reason instanceof Error ? reason.message : t.failed);
    } finally {
      // Keep acknowledged changes only while the same account is active.
      if (!signal.aborted) for (const fields of merged) planner.merge(fields, planner);
      await finish(signal, success);
    }
  }

  async function resolve(useLocal: boolean) {
    if (!user || user.signal.aborted || !conflict) return;
    const { id: accountId, signal } = user;
    let success = "";
    setBusy(true);
    try {
      const { kind, remote, mode } = conflict;
      if (useLocal) {
        const local = payloads(planner)[kind];
        let content = local;
        if (mode === "merge") content = mergePayload(kind, remote.payload, local);
        if (mode === "spotify") content = spotifySelection(remote, planner);
        const saved = await put(kind, content, remote, mode, signal);
        if (signal.aborted) return;
        if (mode !== "replace") planner.merge(accountDocumentFields(kind, saved), planner);
      } else {
        const latest = await readDocument(kind, accountId, signal);
        if (signal.aborted) return;
        if (!latest || latest.id !== remote.id) throw new Error(t.failed);
        planner.replaceFields(accountDocumentFields(kind, latest), planner);
        setDocs((current) => ({ ...current, [kind]: latest }));
      }
      setConflict(null);
      success = t.resolved;
    } catch (reason) {
      if (!signal.aborted && !(reason instanceof Error && reason.message === "conflict"))
        setStatus(t.failed);
    } finally {
      await finish(signal, success);
    }
  }

  async function readShare(accountId: string, signal: AbortSignal) {
    try {
      const response = await fetch("/api/share", {
        headers: syncHeaders(accountId),
        cache: "no-store",
        signal,
      });
      if (!response.ok) return;
      const { share } = shareResult.parse(await response.json());
      if (!signal.aborted) setActiveShare(share);
    } catch {
      // Link status is independent of the account sync baseline.
    }
  }

  async function changeShare(method: "POST" | "DELETE") {
    if (!user || user.signal.aborted || (method === "POST" && !shareConsent)) return;
    const { id, signal } = user;
    setBusy(true);
    setStatus("");
    try {
      const plan =
        method === "POST"
          ? (docs.plans ??
            (await put("plans", { attendance: planner.attendance }, undefined, "replace", signal)))
          : null;
      if (plan && planner.seasonAttendance && !docs["season-attendance"])
        await put(
          "season-attendance",
          { seasonAttendance: planner.seasonAttendance },
          undefined,
          "replace",
          signal,
        );
      signal.throwIfAborted();
      const response = await fetch("/api/share", {
        method,
        signal,
        headers: { "content-type": "application/json", ...syncHeaders(id) },
        body: plan
          ? JSON.stringify({
              documentId: plan.id,
              consent: planShareScope,
              expiresAt: expiry ? new Date(`${expiry}T23:59:59.999Z`).toISOString() : null,
            })
          : undefined,
      });
      if (!response.ok) throw new Error(t.failed);
      const { share } = shareResult.parse(await response.json());
      if (signal.aborted) return;
      setActiveShare(share);
      setShareConsent(false);
    } catch (reason) {
      if (!signal.aborted && !(reason instanceof Error && reason.message === "conflict"))
        setStatus(t.failed);
    } finally {
      await finish(signal);
    }
  }
  async function spotifySync() {
    if (!user || user.signal.aborted) return;
    const { id: accountId, signal } = user;
    let success = "";
    setBusy(true);
    setStatus("");
    setConflict(null);
    try {
      // Preserve unsynchronized device selection first, under the same revision
      // checks as normal sync. A conflict aborts before calling the provider.
      const selection = spotifySelection(docs.collections, planner);
      const saved = await put("collections", selection, docs.collections, "spotify", signal);
      signal.throwIfAborted();
      planner.merge(accountDocumentFields("collections", saved), planner);
      const response = await fetch("/api/spotify/sync", {
        method: "POST",
        signal,
        headers: { "content-type": "application/json", ...syncHeaders(accountId) },
        body: JSON.stringify({ revision: saved.revision }),
      });
      signal.throwIfAborted();
      if (response.status === 409) {
        const { code } = await response.json();
        signal.throwIfAborted();
        if (code === "spotify_connection_required") {
          setStatus(t.reconnect);
          return;
        }
        const document = await readDocument("collections", accountId, signal);
        signal.throwIfAborted();
        if (!document) throw new Error(t.failed);
        setConflict({ kind: "collections", remote: document, mode: "spotify" });
        setStatus(t.conflict);
        return;
      }
      const document = await readWriteAcknowledgement("collections", response, accountId, saved);
      signal.throwIfAborted();
      setDocs((value) => ({ ...value, collections: document }));
      success = t.current;
    } catch (reason) {
      if (!signal.aborted && !(reason instanceof Error && reason.message === "conflict"))
        setStatus(t.importFailed);
    } finally {
      await finish(signal, success);
    }
  }
  const imported = readCollections(docs.collections?.payload).spotify;

  function retryBaseline() {
    setBaseline("loading");
    setLoadAttempt((attempt) => attempt + 1);
  }

  const retryButton = baseline === "failed" && (
    <button disabled={busy || disabled} onClick={retryBaseline}>
      {t.retry}
    </button>
  );
  const syncing = busy || baseline === "loading";
  const actionsDisabled = busy || disabled || baseline !== "ready";
  if (!user)
    return (
      <section id="account-sync" className="plannerCard accountSync">
        <h2>{t.title}</h2>
        {baseline === "ready" ? (
          <>
            <p>
              {t.local} {t.login}
            </p>
            <button
              type="button"
              onClick={() => window.dispatchEvent(new Event("loud-weekend-open-sign-in"))}
            >
              {t.signIn}
            </button>
          </>
        ) : (
          <p role="status">{syncing ? t.syncing : status}</p>
        )}
        {retryButton}
      </section>
    );
  return (
    <section id="account-sync" className="plannerCard accountSync" aria-busy={syncing}>
      <div className="viewHeading">
        <h2>{t.title}</h2>
        <span>{user.email}</span>
      </div>
      <p aria-live="polite">{syncing ? t.syncing : status}</p>
      <div className="choices">
        {retryButton}
        <button disabled={actionsDisabled} onClick={() => synchronize("merge")}>
          {t.migrate}
        </button>
        <button disabled={actionsDisabled} onClick={() => synchronize("remote")}>
          {t.replace}
        </button>
        <button disabled={actionsDisabled} onClick={() => synchronize()}>
          {t.sync}
        </button>
      </div>
      {conflict && (
        <div className="syncConflict" role="alert">
          <strong>{t.conflict}</strong>
          <div>
            <button disabled={actionsDisabled} onClick={() => resolve(true)}>
              {t.keepLocal}
            </button>
            <button disabled={actionsDisabled} onClick={() => resolve(false)}>
              {t.keepRemote}
            </button>
          </div>
        </div>
      )}
      <div className="syncGrid">
        <div>
          <h3>{t.share}</h3>
          <p>{t.shareScope}</p>
          <label>
            <input
              type="checkbox"
              checked={shareConsent}
              onChange={(event) => setShareConsent(event.target.checked)}
            />
            {t.consent}
          </label>
          <label>
            {t.expiry}
            <input
              type="date"
              value={expiry}
              min={new Date().toISOString().slice(0, 10)}
              max={new Date(Date.now() + 29 * 86400000).toISOString().slice(0, 10)}
              onChange={(event) => setExpiry(event.target.value)}
            />
          </label>
          <button
            disabled={actionsDisabled || !shareConsent}
            onClick={() => void changeShare("POST")}
          >
            {activeShare ? t.rotate : t.share}
          </button>
          {activeShare === null && <p>{t.noShare}</p>}
          {activeShare && (
            <div className="shareResult">
              <a className="textLink" href={shareUrl} rel="noreferrer">
                {shareUrl}
              </a>
              <p>
                {t.expiresOn}:{" "}
                <time dateTime={activeShare.expiresAt}>
                  {new Date(activeShare.expiresAt).toLocaleDateString(locale)}
                </time>
              </p>
              <button disabled={actionsDisabled} onClick={() => void changeShare("DELETE")}>
                {t.revoke}
              </button>
              <button
                onClick={async () => {
                  await navigator.clipboard.writeText(shareUrl);
                  if (!user?.signal.aborted) setStatus(t.copied);
                }}
              >
                {t.copy}
              </button>
            </div>
          )}
          <small>{t.expired}</small>
        </div>
        <div>
          <h3>{t.spotify}</h3>
          {connectFailed && <p role="alert">{t.connectFailed}</p>}
          <a className="outlineButton" href="/api/spotify/connect/?planner=1">
            {t.connect}
          </a>
          <button disabled={actionsDisabled} onClick={spotifySync}>
            {t.import}
          </button>
          {imported ? (
            <div className="importedCollections">
              <p>
                {t.last}:{" "}
                <time dateTime={imported.syncedAt}>
                  {new Intl.DateTimeFormat(locale, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }).format(new Date(imported.syncedAt))}
                </time>
              </p>
              <h4>{t.imported}</h4>
              <ul>
                {imported.playlists.map((playlist) => (
                  <li key={playlist.id}>
                    <a href={playlist.url} target="_blank" rel="noopener noreferrer">
                      {playlist.name}
                    </a>
                    {playlist.trackCount !== null && (
                      <span>
                        {" "}
                        · {playlist.trackCount} {t.tracks}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p>{t.empty}</p>
          )}
        </div>
        <CalendarSubscription key={user.id} disabled={busy || disabled} />
      </div>
    </section>
  );
}
