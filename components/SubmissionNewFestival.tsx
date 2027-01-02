"use client";

import { useState, type FormEvent } from "react";
import type { FestivalSuggestion } from "@/lib/festival-suggestions/suggestion";
import type { readNewFestivalDraft } from "@/lib/submission-new-festival";
import type { SubmissionEditionLink } from "@/lib/submission-edition-link";
import { useLanguage } from "./LanguageProvider";

export type NewFestivalDraft = ReturnType<typeof readNewFestivalDraft>;
const labels = {
  en: {
    title: "Onboard a new festival",
    identity: "Official festival name",
    slug: "Catalogue slug",
    country: "Country code",
    firstOfCountry: "Country code checked: first festival of this country in the catalogue",
    website: "Canonical organizer website",
    source: "Official announcement URL",
    excerpt: "Announcement excerpt naming the festival, country and edition year",
    stage: "Save reviewed festival identity",
    publish: "Publish new festival for tracking",
    pending: "Saved for editorial review. Publishing only adds a tracked edition.",
    failed:
      "Could not save or publish. Check the evidence, country and possible duplicate festival.",
  },
  de: {
    title: "Neues Festival anlegen",
    identity: "Offizieller Festivalname",
    slug: "Katalog-Kennung",
    country: "Ländercode",
    firstOfCountry: "Ländercode geprüft: erstes Festival dieses Landes im Katalog",
    website: "Offizielle Website des Veranstalters",
    source: "URL der offiziellen Ankündigung",
    excerpt: "Auszug aus der Ankündigung mit Festivalname, Land und Jahr",
    stage: "Geprüfte Festivalidentität speichern",
    publish: "Neues Festival zur Beobachtung veröffentlichen",
    pending:
      "Intern gespeichert. Die Veröffentlichung fügt nur eine Ausgabe zur Beobachtung hinzu.",
    failed:
      "Speichern oder Veröffentlichen fehlgeschlagen. Prüfe den Beleg, das Land und mögliche Duplikate.",
  },
  ru: {
    title: "Добавить новый фестиваль",
    identity: "Официальное название фестиваля",
    slug: "Идентификатор в каталоге",
    country: "Код страны",
    firstOfCountry: "Код страны проверен: это первый фестиваль этой страны в каталоге",
    website: "Официальный сайт организатора",
    source: "URL официального объявления",
    excerpt: "Отрывок объявления с названием фестиваля, страной и годом выпуска",
    stage: "Сохранить проверенные данные фестиваля",
    publish: "Опубликовать новый фестиваль для отслеживания",
    pending:
      "Данные сохранены для редакции. При публикации добавляется только отслеживаемый выпуск.",
    failed: "Не удалось сохранить или опубликовать. Проверьте источник, страну и возможный дубль.",
  },
};

export function SubmissionNewFestival({
  reference,
  year,
  suggestion,
  draft,
  onDraft,
  onLink,
}: {
  reference: string;
  year: number;
  suggestion?: FestivalSuggestion | null;
  draft?: NewFestivalDraft;
  onDraft: (value: NewFestivalDraft) => void;
  onLink: (link: SubmissionEditionLink) => void;
}) {
  const { language } = useLanguage();
  const t = labels[language];
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const initial =
    draft ??
    (suggestion && {
      ...suggestion.festival,
      evidenceUrl: suggestion.edition.url,
      excerpt: suggestion.edition.excerpt,
    });

  async function review(payload: object) {
    setBusy(true);
    setFailed(false);
    try {
      const response = await fetch(`/api/admin/submissions/${reference}/new-festival/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) throw new Error("Festival review failed");
      const result = await response.json();
      if (result.state === "linked") onLink(result.link);
      else onDraft(result.draft);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  function stage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const firstOfCountry = form.has("firstOfCountry") || undefined;
    // The form does not show the other names. They keep the festival recognizable as a duplicate.
    const aliases = initial?.aliases;
    void review({ action: "stage", ...Object.fromEntries(form), aliases, firstOfCountry });
  }

  return (
    <details open={Boolean(draft) || undefined}>
      <summary>{t.title}</summary>
      <form onSubmit={stage}>
        <label>
          {t.identity}
          <input name="name" defaultValue={initial?.name} minLength={2} maxLength={100} required />
        </label>
        <label>
          {t.slug}
          <input
            name="slug"
            defaultValue={initial?.slug}
            pattern="[a-z0-9]+(-[a-z0-9]+)*"
            maxLength={100}
            required
          />
        </label>
        <label>
          {t.country}
          <input
            name="countryCode"
            defaultValue={initial?.countryCode}
            pattern="[A-Z]{2}"
            maxLength={2}
            required
          />
        </label>
        <label>
          <input type="checkbox" name="firstOfCountry" defaultChecked={draft?.firstOfCountry} />{" "}
          {t.firstOfCountry}
        </label>
        <label>
          {t.website}
          <input
            type="url"
            name="officialUrl"
            defaultValue={initial?.officialUrl}
            maxLength={500}
            required
          />
        </label>
        <label>
          {t.source}
          <input
            type="url"
            name="evidenceUrl"
            defaultValue={initial?.evidenceUrl}
            maxLength={500}
            required
          />
        </label>
        <label>
          {t.excerpt}
          <textarea
            name="excerpt"
            defaultValue={initial?.excerpt}
            minLength={8}
            maxLength={500}
            required
          />
        </label>
        <button type="submit" disabled={busy}>
          {t.stage}
        </button>
      </form>
      {draft && (
        <>
          <p role="status">{t.pending}</p>
          <p>
            {draft.name} · {draft.slug} · {draft.countryCode} · {year}
          </p>
          <p>
            <a href={draft.officialUrl} target="_blank" rel="noreferrer">
              {draft.officialUrl}
            </a>
          </p>
          <p>
            <a href={draft.evidenceUrl} target="_blank" rel="noreferrer">
              {draft.evidenceUrl}
            </a>
          </p>
          <blockquote>{draft.excerpt}</blockquote>
          <button
            type="button"
            disabled={busy}
            onClick={() => void review({ action: "publish", draftId: draft.id })}
          >
            {t.publish}
          </button>
        </>
      )}
      {failed && <p role="alert">{t.failed}</p>}
    </details>
  );
}
