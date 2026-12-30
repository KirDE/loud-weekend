"use client";

import { useState, type ReactNode } from "react";
import { batchSize, maxBatchAlerts, savedForAlerts, type AlertCatalogue } from "@/lib/saved-alerts";
import { useLanguage } from "./LanguageProvider";
import { useLocalPlanner } from "./LocalPlanner";

const copy = {
  en: {
    title: "Alerts for my saved festivals",
    intro:
      "Turn on alerts for all your saved festivals and favorite artists in one step. " +
      "Festivals and artists that you save later are listed here, but get no alerts until you save again.",
    empty: "No festivals or artists are saved in this browser yet.",
    all: "All",
    festivals: "Saved festivals",
    kinds: "Kinds of alerts",
    artists: "Favorite artists (added to any festival)",
    unverified: "Not possible without a verified artist profile in the catalogue:",
    summary: (festivals: number, kinds: number, artists: number, total: number) =>
      `Festivals: ${festivals} · Kinds: ${kinds} · Artists: ${artists} · Alerts in total: ${total}.`,
    existing: (count: number, frequency: string) =>
      `Already saved: ${count}. Existing alerts are turned on again and change to “${frequency}”.`,
    limit: `At most ${maxBatchAlerts} alerts can be saved in one step. Choose fewer.`,
    save: "Save these alerts",
    turnOff: (count: number) => `Turn off alerts for single festivals and artists (${count})`,
    turnOffHelp:
      "Applies to every channel and includes alerts that you added one by one. " +
      "Alerts for “All festivals” stay on.",
  },
  de: {
    title: "Benachrichtigungen zu meinen gespeicherten Festivals",
    intro:
      "Schalte Benachrichtigungen für alle gespeicherten Festivals und Lieblingskünstler in einem Schritt ein. " +
      "Was du später speicherst, erscheint hier, löst aber erst nach erneutem Speichern Benachrichtigungen aus.",
    empty: "In diesem Browser sind noch keine Festivals oder Künstler gespeichert.",
    all: "Alle",
    festivals: "Gespeicherte Festivals",
    kinds: "Arten von Benachrichtigungen",
    artists: "Lieblingskünstler (Neuzugang bei einem beliebigen Festival)",
    unverified: "Nicht möglich ohne verifiziertes Künstlerprofil im Katalog:",
    summary: (festivals: number, kinds: number, artists: number, total: number) =>
      `Festivals: ${festivals} · Arten: ${kinds} · Künstler: ${artists} · Benachrichtigungen insgesamt: ${total}.`,
    existing: (count: number, frequency: string) =>
      `Bereits gespeichert: ${count}. Vorhandene Benachrichtigungen werden wieder eingeschaltet ` +
      `und auf „${frequency}“ umgestellt.`,
    limit:
      `In einem Schritt lassen sich höchstens ${maxBatchAlerts} Benachrichtigungen speichern. ` +
      "Wähle weniger aus.",
    save: "Diese Benachrichtigungen speichern",
    turnOff: (count: number) =>
      `Benachrichtigungen für einzelne Festivals und Künstler ausschalten (${count})`,
    turnOffHelp:
      "Gilt für alle Kanäle und auch für einzeln angelegte Benachrichtigungen. " +
      "Benachrichtigungen für „Alle Festivals“ bleiben eingeschaltet.",
  },
  ru: {
    title: "Уведомления о моих сохранённых фестивалях",
    intro:
      "Включите уведомления обо всех сохранённых фестивалях и любимых артистах за один шаг. " +
      "То, что вы сохраните позже, появится в этом списке, но уведомления начнут приходить " +
      "только после повторного сохранения.",
    empty: "В этом браузере пока нет сохранённых фестивалей и артистов.",
    all: "Все",
    festivals: "Сохранённые фестивали",
    kinds: "Виды уведомлений",
    artists: "Любимые артисты (появление в лайнапе любого фестиваля)",
    unverified: "Недоступно без проверенного профиля артиста в каталоге:",
    summary: (festivals: number, kinds: number, artists: number, total: number) =>
      `Фестивали: ${festivals} · Виды: ${kinds} · Артисты: ${artists} · Всего уведомлений: ${total}.`,
    existing: (count: number, frequency: string) =>
      `Уже сохранено: ${count}. Существующие уведомления снова включатся с частотой «${frequency}».`,
    limit: `За один шаг можно сохранить не более ${maxBatchAlerts} уведомлений. Выберите меньше.`,
    save: "Сохранить эти уведомления",
    turnOff: (count: number) =>
      `Отключить уведомления об отдельных фестивалях и артистах (${count})`,
    turnOffHelp:
      "Действует для всех каналов, в том числе для уведомлений, добавленных по одному. " +
      "Уведомления для «Все фестивали» останутся включёнными.",
  },
};

type Item = { id: string; name: string };

function Choices({
  legend,
  all,
  items,
  selected,
  onChange,
}: {
  legend: string;
  all: string;
  items: Item[];
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  if (!items.length) return null;
  return (
    <fieldset>
      <legend>{legend}</legend>
      <div className="playlistFestivalGrid">
        <label>
          <input
            type="checkbox"
            checked={selected.length === items.length}
            onChange={(e) => onChange(e.target.checked ? items.map(({ id }) => id) : [])}
          />
          <span>
            {all} ({items.length})
          </span>
        </label>
        {items.map(({ id, name }) => (
          <label key={id}>
            <input
              type="checkbox"
              checked={selected.includes(id)}
              onChange={(e) =>
                onChange(e.target.checked ? [...selected, id] : selected.filter((v) => v !== id))
              }
            />
            <span>
              {name}
              {items.some((other) => other.id !== id && other.name === name) && ` · ${id}`}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** Saves alerts for the festivals and artists of the local plan in one confirmed request. */
export function SavedAlerts<Channel extends string>({
  catalogue,
  preferences,
  providers,
  defaultChannel,
  usable,
  channelHint,
  busy,
  labels,
  kinds,
  send,
}: {
  catalogue: AlertCatalogue;
  preferences: {
    festivalId: string | null;
    artist?: { slug: string } | null;
    eventType: string;
    channel: string;
    enabled: boolean;
  }[];
  providers: Record<Channel, boolean>;
  defaultChannel: Channel;
  /** Whether alerts can be saved for this channel. */
  usable: (channel: Channel) => boolean;
  /** Why the channel delivers nothing yet; empty if it does. */
  channelHint: (channel: Channel) => ReactNode;
  busy: boolean;
  /** The names that the settings page already uses. */
  labels: {
    channel: string;
    frequency: string;
    eventNames: Record<string, string>;
    channelNames: Record<Channel, string>;
    frequencyNames: Record<string, string>;
  };
  kinds: readonly string[];
  send: (method: "PUT" | "DELETE", body: unknown, savedChannel?: Channel) => void;
}) {
  const { language } = useLanguage();
  const t = copy[language];
  const saved = savedForAlerts(useLocalPlanner(), catalogue);
  // Every saved festival is offered as selected. Kinds and artists need an explicit choice.
  const [festivalChoice, setFestivalChoice] = useState<string[]>();
  const [artistChoice, setArtistChoice] = useState<string[]>([]);
  const [eventTypes, setEventTypes] = useState<string[]>([]);
  const [channelChoice, setChannelChoice] = useState<Channel>();
  const [frequency, setFrequency] = useState("IMMEDIATE");
  const channelIds = Object.keys(labels.channelNames) as Channel[];
  const channel = channelChoice ?? defaultChannel;
  const batch = {
    festivalIds: saved.festivals
      .map(({ id }) => id)
      .filter((id) => festivalChoice?.includes(id) ?? true),
    eventTypes,
    artistSlugs: saved.artists.map(({ id }) => id).filter((id) => artistChoice.includes(id)),
    channel,
    frequency,
  };
  const total = batchSize(batch);
  const existing = preferences.filter(
    (entry) =>
      entry.channel === channel &&
      (entry.festivalId
        ? batch.festivalIds.includes(entry.festivalId) && eventTypes.includes(entry.eventType)
        : entry.artist && batch.artistSlugs.includes(entry.artist.slug)),
  ).length;
  const active = preferences.filter(
    (entry) => entry.enabled && (entry.festivalId || entry.artist),
  ).length;

  return (
    <section className="savedAlerts" aria-labelledby="saved-alerts">
      <h2 id="saved-alerts">{t.title}</h2>
      <p>{t.intro}</p>
      {saved.festivals.length || saved.artists.length ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            send("PUT", batch, channel);
          }}
        >
          <Choices
            legend={t.festivals}
            all={t.all}
            items={saved.festivals}
            selected={batch.festivalIds}
            onChange={setFestivalChoice}
          />
          {!!saved.festivals.length && (
            <Choices
              legend={t.kinds}
              all={t.all}
              items={kinds.map((id) => ({ id, name: labels.eventNames[id] }))}
              selected={eventTypes}
              onChange={setEventTypes}
            />
          )}
          <Choices
            legend={t.artists}
            all={t.all}
            items={saved.artists}
            selected={batch.artistSlugs}
            onChange={setArtistChoice}
          />
          <div className="playlistActions">
            <label>
              {labels.channel}
              <select value={channel} onChange={(e) => setChannelChoice(e.target.value as Channel)}>
                {channelIds.map((id) => (
                  <option key={id} value={id} disabled={!providers[id]}>
                    {labels.channelNames[id]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {labels.frequency}
              <select value={frequency} onChange={(e) => setFrequency(e.target.value)}>
                {Object.entries(labels.frequencyNames).map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p id="saved-alerts-summary" aria-live="polite">
            {t.summary(
              batch.festivalIds.length,
              eventTypes.length,
              batch.artistSlugs.length,
              total,
            )}
            {!!existing && ` ${t.existing(existing, labels.frequencyNames[frequency])}`}
            {total > maxBatchAlerts && ` ${t.limit}`} {channelHint(channel)}
          </p>
          <button
            className="primaryButton"
            aria-describedby="saved-alerts-summary"
            disabled={busy || !usable(channel) || !total || total > maxBatchAlerts}
          >
            {t.save}
          </button>
        </form>
      ) : (
        <p>{t.empty}</p>
      )}
      {!!saved.unverified.length && (
        <p>
          {t.unverified} {saved.unverified.join(", ")}
        </p>
      )}
      {!!active && (
        <>
          <p id="saved-alerts-off">{t.turnOffHelp}</p>
          <button
            type="button"
            aria-describedby="saved-alerts-off"
            disabled={busy}
            onClick={() => send("DELETE", {})}
          >
            {t.turnOff(active)}
          </button>
        </>
      )}
    </section>
  );
}
