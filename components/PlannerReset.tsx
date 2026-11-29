"use client";
import { useId, useRef, useState } from "react";
import { maxTripBudgets } from "@/lib/trip-budget";
import { serializePlannerState } from "@/lib/planner-storage";
import { maxPlaylistArtistPreferences } from "@/lib/playlist-selection";
import { useLanguage } from "./LanguageProvider";
import { useLocalPlanner, type PlannerState } from "./LocalPlanner";
import {
  browserRunningOrderSnapshot,
  clearBrowserRunningOrders,
  restoreBrowserRunningOrders,
  timetablePlanChanged,
} from "@/lib/timetable-plan-storage";

const labels = {
  en: {
    unreadable:
      "This tab could not read the saved plan. Changes stay in this tab; reloading may lose them.",
    unsaved: "Changes could not be saved. Download a backup before reloading.",
    partial:
      "Only data available in this tab is included. Reset requires access to the saved plan and running orders.",
    clear: "Clear local data",
    title: "Reset this browser's plan?",
    scope:
      "This removes local favorite festivals and artists, attendance, saved filters, trip budgets, playlist " +
      "selections and running orders. It does not delete your account, account data, Spotify " +
      "playlists or data on other devices. Nothing is automatically synced to your account.",
    backup: "Download plan backup (.json)",
    cancel: "Cancel",
    confirm: "Reset local plan",
    done: "Local plan reset. Your account data has not changed.",
    undo: "Undo local reset",
    changed:
      "Running orders changed. Download an updated backup or reopen this dialog before resetting.",
    failed: "Browser storage could not be updated.",
    overLimit:
      "Undo would exceed a plan limit. Download the backup or remove a newer item, then try again.",
  },
  de: {
    unreadable:
      "Der gespeicherte Plan konnte nicht gelesen werden. Änderungen können beim Neuladen verloren gehen.",
    unsaved:
      "Änderungen konnten nicht gespeichert werden. Lade vor dem Neuladen eine Sicherung herunter.",
    partial:
      "Die Sicherung enthält nur verfügbare Daten. Zum Zurücksetzen ist Zugriff auf Plan und Spielpläne nötig.",
    clear: "Lokale Daten löschen",
    title: "Plan in diesem Browser zurücksetzen?",
    scope:
      "Dies entfernt lokal gespeicherte Festivals und Künstler, Teilnahmen, Filter, Reisebudgets, Playlist-Auswahl " +
      "und persönliche Spielpläne. Dein Konto, Kontodaten, Spotify-Playlists und Daten auf anderen " +
      "Geräten werden nicht gelöscht. Es wird nichts automatisch mit deinem Konto synchronisiert.",
    backup: "Plansicherung herunterladen (.json)",
    cancel: "Abbrechen",
    confirm: "Lokalen Plan zurücksetzen",
    done: "Lokaler Plan zurückgesetzt. Deine Kontodaten bleiben unverändert.",
    undo: "Lokales Zurücksetzen rückgängig machen",
    changed:
      "Spielpläne wurden geändert. Lade eine neue Sicherung herunter oder öffne diesen Dialog erneut.",
    failed: "Der Browserspeicher konnte nicht aktualisiert werden.",
    overLimit:
      "Dadurch würde ein Planlimit überschritten. Lade die Sicherung herunter oder " +
      "entferne einen neueren Eintrag und versuche es erneut.",
  },
  ru: {
    unreadable:
      "Не удалось прочитать сохранённый план. Изменения могут потеряться при перезагрузке страницы.",
    unsaved: "Не удалось сохранить изменения. Скачайте резервную копию перед перезагрузкой.",
    partial:
      "В копию войдут только доступные данные. Для сброса нужен доступ к плану и расписаниям.",
    clear: "Удалить локальные данные",
    title: "Сбросить план в этом браузере?",
    scope:
      "Будут удалены локальные избранные фестивали и артисты, участие, сохранённые фильтры, бюджеты, выбор " +
      "фестивалей для плейлиста и личные расписания. Аккаунт, данные аккаунта, плейлисты Spotify и " +
      "данные на других устройствах не удаляются. Автоматической синхронизации с аккаунтом не будет.",
    backup: "Скачать резервную копию плана (.json)",
    cancel: "Отмена",
    confirm: "Сбросить локальный план",
    done: "Локальный план сброшен. Данные аккаунта не изменились.",
    undo: "Отменить локальный сброс",
    changed:
      "Расписания изменились. Скачайте новую копию или откройте это окно заново перед сбросом.",
    failed: "Не удалось обновить хранилище браузера.",
    overLimit:
      "Отмена превысит лимит плана. Скачайте резервную копию или удалите новую запись и повторите попытку.",
  },
};

function snapshot(planner: PlannerState): PlannerState {
  return structuredClone({
    favoriteFestivals: planner.favoriteFestivals,
    favoriteArtists: planner.favoriteArtists,
    attendance: planner.attendance,
    seasonAttendance: planner.seasonAttendance,
    tripBudgets: planner.tripBudgets,
    playlistFestivals: planner.playlistFestivals,
    playlistExcludedArtists: planner.playlistExcludedArtists,
    savedFilters: planner.savedFilters,
  });
}

type Backup = PlannerState & { runningOrders?: Record<string, string[]> };

export function PlannerReset({
  disabled = false,
  onOpenChange,
}: {
  disabled?: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const planner = useLocalPlanner();
  const { language } = useLanguage();
  const t = labels[language];
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const title = useId(),
    description = useId();
  const [backup, setBackup] = useState<Backup | null>(null);
  const [runningOrders, setRunningOrders] = useState<Record<string, string[]>>({});
  const resetBaseline = useRef<Record<string, string[]> | null>(null);
  const [canReset, setCanReset] = useState(false);
  const [changed, setChanged] = useState(false);
  const [failed, setFailed] = useState(false);
  const [undoError, setUndoError] = useState(false);

  function open() {
    setFailed(false);
    setChanged(false);
    try {
      const current = browserRunningOrderSnapshot(localStorage);
      resetBaseline.current = current;
      setRunningOrders(current);
      setCanReset(planner.persistence !== "unreadable");
    } catch {
      resetBaseline.current = null;
      setRunningOrders({});
      setCanReset(false);
    }
    onOpenChange(true);
    dialog.current?.showModal();
  }

  async function reset() {
    const baseline = resetBaseline.current;
    if (!baseline || planner.persistence === "unreadable") return false;
    try {
      const previous = snapshot(planner);
      let runningOrders: Record<string, string[]> = {};
      let runningOrdersChanged = false;
      try {
        await planner.clear(() => {
          runningOrders = browserRunningOrderSnapshot(localStorage);
          if (
            Object.keys(runningOrders).length !== Object.keys(baseline).length ||
            Object.entries(runningOrders).some(
              ([key, picks]) => JSON.stringify(picks) !== JSON.stringify(baseline[key]),
            )
          ) {
            runningOrdersChanged = true;
            throw new Error("Running orders changed before reset");
          }
          clearBrowserRunningOrders(localStorage, runningOrders);
        });
      } catch (error) {
        if (!runningOrdersChanged) throw error;
        setChanged(true);
        return false;
      }
      setUndoError(false);
      setBackup({ ...previous, runningOrders });
      setFailed(false);
      window.dispatchEvent(new Event(timetablePlanChanged));
      return true;
    } catch {
      setFailed(true);
      return false;
    }
  }

  function undo(backup: Backup) {
    if (Object.keys({ ...backup.tripBudgets, ...planner.tripBudgets }).length > maxTripBudgets) {
      setUndoError(true);
      return;
    }
    try {
      const { runningOrders, ...plan } = backup;
      const current = planner.playlistExcludedArtists;
      const saved = plan.playlistExcludedArtists;
      const playlistExcludedArtists =
        current && saved
          ? [...new Set([...current, ...saved])].slice(0, maxPlaylistArtistPreferences)
          : (current ?? saved);
      if (runningOrders) restoreBrowserRunningOrders(localStorage, runningOrders);
      planner.merge({ ...plan, playlistExcludedArtists });
      window.dispatchEvent(new Event(timetablePlanChanged));
      setBackup(null);
      setUndoError(false);
      setFailed(false);
    } catch (error) {
      if (error instanceof RangeError) setUndoError(true);
      else setFailed(true);
    }
  }
  function close() {
    onOpenChange(false);
    trigger.current?.focus();
  }
  const backupData: Backup = snapshot(planner);
  if (Object.keys(runningOrders).length) backupData.runningOrders = runningOrders;
  const backupHref = ({ runningOrders, ...state }: Backup) => {
    const stateData = JSON.parse(serializePlannerState(state));
    const json = JSON.stringify({ ...stateData, ...(runningOrders && { runningOrders }) }, null, 2);
    return `data:application/json;charset=utf-8,${encodeURIComponent(json)}`;
  };

  return (
    <div className="plannerReset">
      {planner.persistence === "unreadable" && <p role="status">{t.unreadable}</p>}
      {planner.persistence === "unsaved" && <p role="status">{t.unsaved}</p>}
      <button
        ref={trigger}
        type="button"
        className="outlineButton"
        disabled={!planner.ready || disabled}
        onClick={open}
      >
        {t.clear}
      </button>
      <dialog
        ref={dialog}
        className="plannerResetDialog"
        aria-labelledby={title}
        aria-describedby={description}
        onClose={close}
      >
        <h2 id={title}>{t.title}</h2>
        <p id={description}>{t.scope}</p>
        {!canReset && <p>{t.partial}</p>}
        <a
          className="outlineButton"
          href={backupHref(backupData)}
          onClick={(event) => {
            try {
              const current = browserRunningOrderSnapshot(localStorage);
              const data: Backup = snapshot(planner);
              if (Object.keys(current).length) data.runningOrders = current;
              event.currentTarget.href = backupHref(data);
              resetBaseline.current = current;
              setRunningOrders(current);
              setCanReset(planner.persistence !== "unreadable");
              setChanged(false);
              setFailed(false);
            } catch {
              event.currentTarget.href = backupHref(snapshot(planner));
              resetBaseline.current = null;
              setRunningOrders({});
              setCanReset(false);
            }
          }}
          download="loud-weekend-plan-backup.json"
        >
          {t.backup}
        </a>
        {changed && <p role="alert">{t.changed}</p>}
        {failed && <p role="alert">{t.failed}</p>}
        <form method="dialog" className="playlistActions">
          <button autoFocus type="submit" value="cancel">
            {t.cancel}
          </button>
          <button
            type="submit"
            value="reset"
            disabled={disabled || !planner.ready || !canReset}
            onClick={async (event) => {
              event.preventDefault();
              if (disabled || !planner.ready || !canReset) return;
              if (await reset()) dialog.current?.close();
            }}
          >
            {t.confirm}
          </button>
        </form>
      </dialog>
      {failed && !dialog.current?.open && <p role="alert">{t.failed}</p>}
      {backup && (
        <div>
          <p role="status">{t.done}</p>
          <button type="button" disabled={disabled} onClick={() => undo(backup)}>
            {t.undo}
          </button>
          {undoError && (
            <>
              <p role="alert">{t.overLimit}</p>
              <a
                className="outlineButton"
                href={backupHref(backup)}
                download="loud-weekend-plan-backup.json"
              >
                {t.backup}
              </a>
            </>
          )}
        </div>
      )}
    </div>
  );
}
