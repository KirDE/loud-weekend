import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AdminFestivalActs,
  AdminFestivalLink,
  AdminFestivalPlace,
  AdminRemovedActs,
} from "../components/AdminFestivalFields";
import { LanguageProvider, type Language } from "../components/LanguageProvider";
import type { FestivalLinkField } from "../lib/festival-input";
import { festival } from "./support/catalog";

const copy = {
  en: { invalid: "Enter a complete address", cleared: "clears the stored coordinates 50, 10." },
  de: { invalid: "Vollständige Adresse", cleared: "gespeicherten Koordinaten 50, 10 gelöscht" },
  ru: { invalid: "Введите полный адрес", cleared: "координаты 50, 10 будут удалены" },
};
const render = (language: Language, field: React.ReactNode) =>
  renderToStaticMarkup(<LanguageProvider initialLanguage={language}>{field}</LanguageProvider>);
const edited = () => undefined;

for (const language of ["en", "de", "ru"] as const)
  test(`the ${language} editor names an invalid link and coordinates that will be cleared`, () => {
    const { invalid, cleared } = copy[language];
    const link = (field: FestivalLinkField, value: string) =>
      render(language, <AdminFestivalLink field={field} value={value} onChange={edited} />);
    const refused = link("officialUrl", "www.festival.example.test");
    assert.match(refused, new RegExp(invalid));
    const [, description] = /aria-invalid="true" aria-describedby="([^"]+)"/.exec(refused) ?? [];
    assert.ok(description && refused.includes(`id="${description}"`));
    assert.match(link("setlistUrl", festival.officialUrl), /setlist\.fm\/festivals\/name-1a2b3c/);
    for (const accepted of [
      link("officialUrl", festival.officialUrl),
      link("ticketsUrl", ""),
      link("setlistUrl", ""),
    ])
      assert.doesNotMatch(accepted, /aria-invalid|aria-describedby/);

    const place = (draft: Record<string, string>, item = festival) =>
      render(language, <AdminFestivalPlace festival={item} draft={draft} onEdit={edited} />);
    for (const [field, value] of [
      ["city", "Vienna"],
      ["country", "AT"],
      ["coordinates", ""],
    ])
      assert.match(place({ [field]: value }), new RegExp(cleared));
    assert.match(place({ city: ` ${festival.city} `, country: "DE" }), /value="50, 10"/);
    assert.doesNotMatch(place({ city: "Vienna", coordinates: "48.2, 16.4" }), /class="risk"/);
    assert.doesNotMatch(place({ city: "Vienna" }, { ...festival, coordinates: undefined }), /risk/);
    assert.match(place({ coordinates: "Vienna" }), /aria-invalid="true"/);
    assert.match(place({ country: "AT" }), /<option value="AT" selected="">/);
  });

const acts = {
  en: ["Other acts, one per line", "Removed by this draft: Gone · One Act, One Billing."],
  de: ["Weitere Acts, einer pro Zeile", "Dieser Entwurf entfernt: Gone · One Act, One Billing."],
  ru: ["Остальные артисты, по одному в строке", "черновик удаляет: Gone · One Act, One Billing."],
};
for (const language of ["en", "de", "ru"] as const)
  test(`the ${language} editor asks for an official page when an act leaves its list`, () => {
    const [label, removed] = acts[language];
    const item = { ...festival, headliners: ["Gone"], lineup: ["Kept", "One Act, One Billing"] };
    const fields = (draft: Record<string, string>) =>
      render(language, <AdminFestivalActs festival={item} draft={draft} onEdit={edited} />);
    for (const page of [fields({}), fields({ lineup: "New\nOne Act, One Billing\nKept" })]) {
      assert.ok(page.includes(`<label>${label}<textarea`));
      assert.doesNotMatch(page, /<input/);
    }
    const draft = { headliners: "", lineup: "Kept" };
    const refused = fields(draft);
    const [, description] = /aria-invalid="true" aria-describedby="([^"]+)"/.exec(refused) ?? [];
    assert.ok(refused.includes(`id="${description}">`) && refused.includes(removed));
    const noticeUrl = `${festival.officialUrl}cancelled`;
    assert.doesNotMatch(fields({ ...draft, removalNotice: noticeUrl }), /aria-invalid/);
    const review = render(
      language,
      <AdminRemovedActs acts={[...item.headliners, item.lineup[1]]} noticeUrl={noticeUrl} />,
    );
    assert.ok(review.includes(removed) && review.includes(`href="${noticeUrl}"`));
  });
