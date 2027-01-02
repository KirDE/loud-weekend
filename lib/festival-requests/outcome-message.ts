import type { z } from "zod";
import type { Language } from "../language-preference.ts";
import type { declineCause } from "./decision.ts";

type Cause = z.infer<typeof declineCause>;
export type RequestOutcome =
  | { kind: "listed"; festival: string; year: number; url: string }
  /** Without a cause an editor declined the request in the review queue. */
  | { kind: "declined"; cause: Cause | null };

type Copy = {
  listed: (festival: string) => string;
  listedText: (festival: string) => string;
  declined: string;
  causes: Record<Cause | "other", string>;
  reference: (reference: string, date: string) => string;
  privacy: string;
};

const copy: Record<Language, Copy> = {
  en: {
    listed: (festival) => `${festival} is on Loud Weekend`,
    listedText: (festival) => `The festival you asked for is on Loud Weekend: ${festival}.`,
    declined: "Your festival request to Loud Weekend",
    causes: {
      noFestival: "We could not add your request, because we found no festival that fits it.",
      noOfficialSource:
        "We could not add the festival, because we found no official page of the organizer with its dates.",
      editionNotAnnounced:
        "We could not add the festival yet, because the organizer has not announced this edition. " +
        "Please ask again after the announcement.",
      editionOver: "We did not add the festival, because this edition is already over.",
      cancelled: "We did not add the festival, because the organizer has cancelled this edition.",
      outOfScope:
        "We did not add the festival. Loud Weekend lists European festivals with rock, metal, punk and " +
        "related music.",
      other: "We checked the festival and did not add it.",
    },
    reference: (reference, date) => `Your request of ${date}, reference ${reference}.`,
    privacy:
      "We used your address only for this message and have deleted it. " +
      "If you did not ask for a festival, you can ignore this email.",
  },
  de: {
    listed: (festival) => `${festival} ist auf Loud Weekend`,
    listedText: (festival) => `Das gewünschte Festival ist auf Loud Weekend: ${festival}.`,
    declined: "Dein Festivalwunsch an Loud Weekend",
    causes: {
      noFestival:
        "Wir konnten deinen Wunsch nicht erfüllen, weil wir kein passendes Festival gefunden haben.",
      noOfficialSource:
        "Wir konnten das Festival nicht aufnehmen, weil wir keine offizielle Seite des Veranstalters " +
        "mit den Terminen gefunden haben.",
      editionNotAnnounced:
        "Wir konnten das Festival noch nicht aufnehmen, weil der Veranstalter diese Ausgabe noch nicht " +
        "angekündigt hat. Frag bitte nach der Ankündigung noch einmal.",
      editionOver: "Wir haben das Festival nicht aufgenommen, weil diese Ausgabe schon vorbei ist.",
      cancelled:
        "Wir haben das Festival nicht aufgenommen, weil der Veranstalter diese Ausgabe abgesagt hat.",
      outOfScope:
        "Wir haben das Festival nicht aufgenommen. Loud Weekend zeigt europäische Festivals mit Rock, " +
        "Metal, Punk und verwandter Musik.",
      other: "Wir haben das Festival geprüft und nicht aufgenommen.",
    },
    reference: (reference, date) => `Deine Anfrage vom ${date}, Kennung ${reference}.`,
    privacy:
      "Wir haben deine Adresse nur für diese Nachricht benutzt und gelöscht. " +
      "Falls du kein Festival vorgeschlagen hast, ignoriere diese E-Mail.",
  },
  ru: {
    listed: (festival) => `${festival} теперь на Loud Weekend`,
    listedText: (festival) => `Фестиваль, о котором вы просили, есть на Loud Weekend: ${festival}.`,
    declined: "Ваша заявка на фестиваль в Loud Weekend",
    causes: {
      noFestival: "Мы не смогли выполнить заявку: подходящий фестиваль не нашёлся.",
      noOfficialSource:
        "Мы не смогли добавить фестиваль: не нашли официальную страницу организатора с датами.",
      editionNotAnnounced:
        "Мы пока не смогли добавить фестиваль: организатор ещё не объявил его в этом году. " +
        "Напишите нам снова после анонса.",
      editionOver: "Мы не добавили фестиваль: он в этом году уже прошёл.",
      cancelled: "Мы не добавили фестиваль: организатор его отменил.",
      outOfScope:
        "Мы не добавили фестиваль. На Loud Weekend есть европейские фестивали рока, метала, панка и " +
        "близкой музыки.",
      other: "Мы проверили фестиваль и не добавили его.",
    },
    reference: (reference, date) => `Ваша заявка от ${date}, номер ${reference}.`,
    privacy:
      "Мы использовали ваш адрес только для этого письма и удалили его. " +
      "Если вы не отправляли заявку, не обращайте внимания на это письмо.",
  },
};

/**
 * The mail to one requester. Anybody can enter a foreign address in the form, so the mail repeats nothing
 * that the visitor wrote.
 */
export function outcomeMessage(
  language: Language,
  outcome: RequestOutcome,
  request: { reference: string; submittedAt: Date },
) {
  const text = copy[language];
  const date = new Intl.DateTimeFormat(language, { dateStyle: "long", timeZone: "UTC" }).format(
    request.submittedAt,
  );
  const listed = outcome.kind === "listed" && `${outcome.festival} ${outcome.year}`;
  const body =
    outcome.kind === "listed"
      ? `${text.listedText(`${outcome.festival} ${outcome.year}`)}\n${outcome.url}`
      : text.causes[outcome.cause ?? "other"];
  return {
    subject: listed ? text.listed(listed) : text.declined,
    text: [body, text.reference(request.reference, date), text.privacy].join("\n\n"),
  };
}
