import type { Language } from "./LanguageProvider";

const noticeCopy: Record<
  Language,
  { empty: (festivals: string) => string; only: string; mixed: string; deselected: string }
> = {
  en: {
    empty: (festivals) => `No artists are listed for ${festivals} yet.`,
    only:
      "Also select a festival with listed artists to build a playlist now. " +
      "If you keep this selection, its artists are included once they are listed.",
    mixed: "The playlist uses only artists from your other selected festivals.",
    deselected: "All artists are deselected. Select at least one below.",
  },
  de: {
    empty: (festivals) => `Für ${festivals} sind noch keine Künstler gelistet.`,
    only:
      "Wähle zusätzlich ein Festival mit gelisteten Künstlern, um schon jetzt eine Playlist zu erstellen. " +
      "Wenn du die Auswahl behältst, kommen die Künstler dazu, sobald sie gelistet sind.",
    mixed: "Die Playlist berücksichtigt nur Künstler deiner anderen ausgewählten Festivals.",
    deselected: "Alle Künstler sind abgewählt. Wähle unten mindestens einen aus.",
  },
  ru: {
    empty: (festivals) => `${festivals}: артисты пока не указаны.`,
    only:
      "Чтобы собрать плейлист сейчас, выберите ещё и фестиваль с указанными артистами. " +
      "Если сохранить этот выбор, артисты добавятся, как только появятся в каталоге.",
    mixed: "В плейлист войдут только артисты остальных выбранных фестивалей.",
    deselected: "Все артисты исключены. Выберите ниже хотя бы одного.",
  },
};

/** Explains selected festivals that add no artists. The live region stays mounted to announce changes. */
export function PlaylistRosterNotice({
  language,
  emptyFestivals,
  candidateCount,
  artistCount,
}: {
  language: Language;
  emptyFestivals: string[];
  candidateCount: number;
  artistCount: number;
}) {
  const copy = noticeCopy[language];
  return (
    <div role="status">
      {!!emptyFestivals.length && (
        <p>
          {copy.empty(new Intl.ListFormat(language).format(emptyFestivals))}{" "}
          {candidateCount ? copy.mixed : copy.only}
        </p>
      )}
      {!!candidateCount && !artistCount && <p>{copy.deselected}</p>}
    </div>
  );
}
