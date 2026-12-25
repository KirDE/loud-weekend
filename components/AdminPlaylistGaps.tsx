import type { PlaylistGap, PlaylistGapReason } from "@/lib/catalog/playlist-gaps";
import { useLanguage, type Language } from "./LanguageProvider";

const copy: Record<
  Language,
  {
    missing: string;
    waitsForSpotify: string;
    lastRun: string;
    artistsSince: string;
    unknown: string;
    nextAttempt: string;
    reasons: Record<PlaylistGapReason, string>;
  }
> = {
  en: {
    missing: "No playlist",
    waitsForSpotify: "YouTube Music needs the Spotify song list first. State of Spotify:",
    lastRun: "Last run",
    artistsSince: "First artists published",
    unknown: "unknown",
    nextAttempt: "Next attempt",
    reasons: {
      waiting: "The job is running or waits for a regular run.",
      providerLimit: "The provider limits the requests. The job continues after the limit ends.",
      tooFewSongs: "Too few songs are verified. The search is repeated.",
      identity:
        "It is unclear which playlist or change the provider has stored. Check it there first.",
      login: "The login to the provider is missing or was refused. Check the credentials.",
      failed: "The last run failed.",
      noJob: "There is no job. The next published lineup change creates one.",
      held: "The job is on hold and is not repeated.",
      notStored: "The job is finished, but no playlist is stored.",
    },
  },
  de: {
    missing: "Keine Playlist",
    waitsForSpotify: "YouTube Music braucht zuerst die Titelliste von Spotify. Stand bei Spotify:",
    lastRun: "Letzter Lauf",
    artistsSince: "Erste Künstler veröffentlicht",
    unknown: "unbekannt",
    nextAttempt: "Nächster Versuch",
    reasons: {
      waiting: "Der Auftrag läuft oder wartet auf einen regulären Lauf.",
      providerLimit: "Der Anbieter begrenzt die Anfragen. Danach geht der Auftrag weiter.",
      tooFewSongs: "Zu wenige Titel sind bestätigt. Die Suche wird wiederholt.",
      identity:
        "Es ist unklar, welche Playlist oder Änderung beim Anbieter gespeichert ist. Prüfe es zuerst dort.",
      login: "Die Anmeldung beim Anbieter fehlt oder wurde abgelehnt. Prüfe die Zugangsdaten.",
      failed: "Der letzte Lauf ist fehlgeschlagen.",
      noJob: "Es gibt keinen Auftrag. Die nächste veröffentlichte Line-up-Änderung legt einen an.",
      held: "Der Auftrag ist angehalten und wird nicht wiederholt.",
      notStored: "Der Auftrag ist abgeschlossen, aber es ist keine Playlist gespeichert.",
    },
  },
  ru: {
    missing: "Нет плейлиста",
    waitsForSpotify: "Для YouTube Music сначала нужен список треков Spotify. Состояние Spotify:",
    lastRun: "Последний запуск",
    artistsSince: "Первые артисты опубликованы",
    unknown: "неизвестно",
    nextAttempt: "Следующая попытка",
    reasons: {
      waiting: "Задание выполняется или ждёт очередного запуска.",
      providerLimit: "Сервис ограничил запросы. Задание продолжится, когда ограничение закончится.",
      tooFewSongs: "Подтверждено слишком мало треков. Поиск повторится.",
      identity:
        "Неясно, какой плейлист или какое изменение сохранил сервис. Сначала проверьте это в самом сервисе.",
      login: "Данные для входа в сервис не заданы или отклонены. Проверьте их.",
      failed: "Последний запуск завершился ошибкой.",
      noJob: "Задания нет. Его создаст следующее опубликованное изменение лайнапа.",
      held: "Задание приостановлено и не повторяется.",
      notStored: "Задание завершено, но плейлист не сохранён.",
    },
  },
};

export function AdminPlaylistGaps({ gaps }: { gaps: PlaylistGap[] }) {
  const { language } = useLanguage();
  const t = copy[language];
  return gaps.map((gap) => (
    <article className="adminPanel" key={`${gap.slug}:${gap.year}:${gap.provider}`}>
      <span className="risk">{t.missing}</span>
      <h3>
        {gap.name} {gap.year} · {gap.provider === "spotify" ? "Spotify" : "YouTube Music"}
      </h3>
      <p>
        {gap.waitsForSpotify && `${t.waitsForSpotify} `}
        {t.reasons[gap.reason]}
      </p>
      {gap.diagnostic && (
        <p>
          {t.lastRun}: {gap.diagnostic}
        </p>
      )}
      <p>
        {t.artistsSince}: {gap.artistsSince ?? t.unknown} · {t.nextAttempt}: {gap.retryAt ?? "—"}
      </p>
    </article>
  ));
}
