import type { Language } from "./language-preference.ts";

type NamedArtists = (names: string[]) => string;
type AlertCopy = {
  added: NamedArtists;
  cancelled: NamedArtists;
  datesAnnounced: (dates: string) => string;
  datesMoved: (dates: string) => string;
  onSale: string;
  low: string;
  soldOut: string;
  timetable: string;
  more: (count: number) => string;
  moreElsewhere: (count: number) => string;
  severalFestivals: (count: number) => string;
  settings: string;
  test: { title: string; message: string };
};

const artists =
  (one: string, several: string): NamedArtists =>
  (names) =>
    names.length === 1
      ? `${one}: ${names[0]}`
      : `${several} (${names.length}): ${names.join(", ")}`;

export const alertCopy: Record<Language, AlertCopy> = {
  en: {
    added: artists("New artist", "New artists"),
    cancelled: artists("Cancelled", "Cancelled"),
    datesAnnounced: (dates) => `Dates announced: ${dates}`,
    datesMoved: (dates) => `New dates: ${dates}`,
    onSale: "Tickets are on sale.",
    low: "Only a few tickets are left.",
    soldOut: "The festival pass is sold out.",
    timetable: "The timetable is published.",
    more: (count) => `and ${count} more ${count === 1 ? "change" : "changes"}`,
    moreElsewhere: (count) =>
      `and ${count} more ${count === 1 ? "change" : "changes"} at other festivals`,
    severalFestivals: (count) => `Loud Weekend: news from ${count} festivals`,
    settings: "Change or stop alerts",
    test: { title: "Loud Weekend test", message: "Your notification channel is connected." },
  },
  de: {
    added: artists("Neu im Line-up", "Neu im Line-up"),
    cancelled: artists("Abgesagt", "Abgesagt"),
    datesAnnounced: (dates) => `Termin steht fest: ${dates}`,
    datesMoved: (dates) => `Neuer Termin: ${dates}`,
    onSale: "Tickets sind im Verkauf.",
    low: "Es gibt nur noch wenige Tickets.",
    soldOut: "Der Festivalpass ist ausverkauft.",
    timetable: "Der Zeitplan ist veröffentlicht.",
    more: (count) => `und ${count} weitere ${count === 1 ? "Änderung" : "Änderungen"}`,
    moreElsewhere: (count) =>
      `und ${count} weitere ${count === 1 ? "Änderung" : "Änderungen"} bei anderen Festivals`,
    severalFestivals: (count) => `Loud Weekend: Neues von ${count} Festivals`,
    settings: "Benachrichtigungen ändern oder beenden",
    test: { title: "Loud Weekend Test", message: "Dein Benachrichtigungskanal ist verbunden." },
  },
  ru: {
    added: artists("Новый артист", "Новые артисты"),
    cancelled: artists("Отменено выступление", "Отменены выступления"),
    datesAnnounced: (dates) => `Объявлены даты: ${dates}`,
    datesMoved: (dates) => `Новые даты: ${dates}`,
    onSale: "Билеты в продаже.",
    low: "Билеты заканчиваются.",
    soldOut: "Абонементы распроданы.",
    timetable: "Расписание опубликовано.",
    more: (count) => `и ещё изменений: ${count}`,
    moreElsewhere: (count) => `и ещё изменений на других фестивалях: ${count}`,
    severalFestivals: (count) => `Loud Weekend: новости фестивалей (${count})`,
    settings: "Изменить или отключить уведомления",
    test: { title: "Проверка Loud Weekend", message: "Канал уведомлений подключён." },
  },
};
