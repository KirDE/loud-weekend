const prefix = "festival-radar-offline-trip:v1:";
const maximumBytes = 192 * 1024;
const shortText = (value) => typeof value === "string" && value.length > 0 && value.length <= 300;
const isoDate = (value) =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 10) === value;
const instant = (value) =>
  typeof value === "string" &&
  value.length === 24 &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;

export const offlineTripCopy = {
  en: {
    heading: "Offline trip details",
    save: "Save trip offline",
    update: "Update offline copy",
    remove: "Remove offline copy",
    open: "Open offline trips",
    saved: "Trip details saved on this device.",
    removed: "Offline copy removed.",
    pending: "Downloading…",
    unavailable: "Could not download the trip. The previous copy, if any, was kept.",
    withdrawn: "This festival edition is no longer published. The previous copy, if any, was kept.",
    storage: "Could not change the offline copy. Check browser storage or remove an older trip.",
    stale: "Offline copy. Verify dates, travel details and times when you reconnect.",
    savedAt: "Downloaded",
    checkedAt: "Catalogue last updated",
    performanceChecked: "Schedule checked",
    dates: "No confirmed dates yet",
    place: "Festival location",
    timetable: "No verified timetable in this copy",
    cancelled: "Cancelled",
    empty: "No trip details saved on this device.",
  },
  de: {
    heading: "Offline-Reisedetails",
    save: "Reise offline speichern",
    update: "Offline-Kopie aktualisieren",
    remove: "Offline-Kopie entfernen",
    open: "Offline-Reisen öffnen",
    saved: "Reisedetails wurden auf diesem Gerät gespeichert.",
    removed: "Offline-Kopie entfernt.",
    pending: "Wird heruntergeladen…",
    unavailable: "Reisedetails nicht verfügbar. Eine vorhandene Kopie wurde behalten.",
    withdrawn:
      "Diese Festivalausgabe ist nicht mehr veröffentlicht. Eine vorhandene Kopie wurde behalten.",
    storage:
      "Offline-Kopie konnte nicht geändert werden. Browserspeicher prüfen oder eine ältere Reise entfernen.",
    stale: "Offline-Kopie. Termine, Anreise und Uhrzeiten nach dem Verbinden prüfen.",
    savedAt: "Heruntergeladen",
    checkedAt: "Katalog zuletzt aktualisiert",
    performanceChecked: "Spielplan geprüft",
    dates: "Termine offen",
    place: "Festivalort",
    timetable: "Kein geprüfter Spielplan in dieser Kopie",
    cancelled: "Abgesagt",
    empty: "Auf diesem Gerät wurden keine Reisedetails gespeichert.",
  },
  ru: {
    heading: "Данные поездки офлайн",
    save: "Сохранить поездку офлайн",
    update: "Обновить офлайн-копию",
    remove: "Удалить офлайн-копию",
    open: "Открыть поездки офлайн",
    saved: "Данные поездки сохранены на этом устройстве.",
    removed: "Офлайн-копия удалена.",
    pending: "Загрузка…",
    unavailable: "Не удалось загрузить поездку. Прежняя копия, если она есть, сохранена.",
    withdrawn:
      "Этот выпуск фестиваля больше не опубликован. Прежняя копия, если она есть, сохранена.",
    storage:
      "Не удалось изменить офлайн-копию. Проверьте хранилище браузера или удалите старую поездку.",
    stale: "Офлайн-копия. После подключения проверьте даты, проезд и время выступлений.",
    savedAt: "Загружено",
    checkedAt: "Каталог обновлён",
    performanceChecked: "Расписание проверено",
    dates: "Даты уточняются",
    place: "Место фестиваля",
    timetable: "В этой копии нет проверенного расписания",
    cancelled: "Отменено",
    empty: "На этом устройстве нет сохранённых поездок.",
  },
};

export const offlinePageCopy = {
  en: {
    title: "Offline trips",
    help: "Reconnect to refresh festival and timetable data. Saved data may be outdated.",
    home: "Open the festival list",
    loading: "Loading festival data…",
    catalog: "Festivals",
    timetable: "No verified timetable",
    empty: "No scheduled festivals in the catalogue. Reconnect to check for updates.",
    available: "Saved public festival and timetable data. Reconnect to check for updates.",
    unsaved:
      "This festival and timetable data was not saved on this device. It will not be available offline.",
    unavailable:
      "No saved festival data is available. Open Loud Weekend online to save it for your next visit.",
    failed: "No saved festival data: the download failed. Try again before you go offline.",
    stale: "Could not check for updates. This saved copy may be outdated. Last checked:",
    retry: "Load festival data again",
  },
  de: {
    title: "Offline-Reisen",
    help: "Gehe online, um Festivaldaten und Spielpläne zu aktualisieren. Gespeicherte Daten können veraltet sein.",
    home: "Festivalliste öffnen",
    loading: "Festivaldaten werden geladen…",
    catalog: "Festivals",
    timetable: "Kein geprüfter Spielplan",
    empty: "Keine geplanten Festivals im Katalog. Gehe online, um nach Updates zu suchen.",
    available:
      "Gespeicherte öffentliche Festivaldaten und Spielpläne. Gehe online, um nach Updates zu suchen.",
    unsaved:
      "Diese Festivaldaten und Spielpläne wurden nicht auf diesem Gerät gespeichert. Offline sind sie nicht verfügbar.",
    unavailable:
      "Keine gespeicherten Festivaldaten. Öffne Loud Weekend online, um sie für später zu speichern.",
    failed:
      "Keine gespeicherten Festivaldaten: Der Download ist fehlgeschlagen. Versuche es erneut, bevor du offline gehst.",
    stale:
      "Die Suche nach Updates ist fehlgeschlagen. Diese gespeicherte Kopie kann veraltet sein. Zuletzt geprüft:",
    retry: "Festivaldaten erneut laden",
  },
  ru: {
    title: "Поездки офлайн",
    help: "Подключитесь к интернету, чтобы обновить данные фестивалей и расписания. Сохранённые данные могли устареть.",
    home: "Открыть список фестивалей",
    loading: "Загрузка данных фестивалей…",
    catalog: "Фестивали",
    timetable: "Нет проверенного расписания",
    empty: "В каталоге нет запланированных фестивалей. Подключитесь к интернету для обновления.",
    available:
      "Сохранённые общедоступные данные фестивалей и расписания. Подключитесь к интернету, чтобы проверить обновления.",
    unsaved:
      "Эти данные фестивалей и расписания не сохранены на этом устройстве. Без интернета они будут недоступны.",
    unavailable:
      "Нет сохранённых данных фестивалей. Откройте Loud Weekend онлайн, чтобы сохранить данные на будущее.",
    failed:
      "Нет сохранённых данных фестивалей: загрузка не удалась. Повторите попытку, пока есть интернет.",
    stale:
      "Не удалось проверить обновления. Эта сохранённая копия могла устареть. Последняя проверка:",
    retry: "Загрузить данные фестивалей ещё раз",
  },
};

export async function showOfflineCatalog(document, fetchCatalog, base, language) {
  const copy = offlinePageCopy[language];
  const status = document.getElementById("catalog-status");
  const retry = document.createElement("button");
  retry.type = "button";
  retry.hidden = true;
  retry.textContent = copy.retry;
  status.after(retry);
  const load = async () => {
    const refreshed = await renderOfflineCatalog(document, fetchCatalog, base, language);
    if (refreshed && document.activeElement === retry) {
      // The button is about to disappear: keep the keyboard position at the loaded festivals.
      const catalog = document.getElementById("catalog");
      catalog.tabIndex = -1;
      catalog.focus();
    }
    retry.hidden = refreshed;
  };
  retry.addEventListener("click", async () => {
    if (retry.getAttribute("aria-disabled") === "true") return;
    retry.setAttribute("aria-disabled", "true");
    status.textContent = copy.loading;
    await load();
    retry.removeAttribute("aria-disabled");
  });
  await load();
}

// Resolves to true only for a current catalogue, not for a saved copy after a failed refresh.
async function renderOfflineCatalog(document, fetchCatalog, base, language) {
  const copy = offlinePageCopy[language];
  const status = document.getElementById("catalog-status");
  const catalog = document.getElementById("catalog");
  try {
    const response = await fetchCatalog(`${base}api/offline/catalog/`, {
      credentials: "omit",
      cache: "no-cache",
    });
    // The worker sends the saved copy with this header when a refresh fails, also with an error status.
    const stale = response.headers.has("x-catalog-stale");
    if (!response.ok && !stale) throw new Error("Catalogue unavailable");
    const data = await response.json();
    if (
      data.schemaVersion !== 1 ||
      !Array.isArray(data.festivals) ||
      (!data.festivals.length &&
        (!Number.isInteger(data.editionYear) ||
          data.editionYear < 1000 ||
          data.editionYear > 9999 ||
          data.dataVersion !== `festivals-${data.editionYear}-v1` ||
          data.generatedAt !== null ||
          data.timetableStatus !== "not-published"))
    )
      throw new Error("Catalogue unavailable");
    const fragment = document.createDocumentFragment();
    for (const festival of data.festivals) {
      const heading = document.createElement("h2");
      heading.textContent = festival.name;
      fragment.append(heading);
      const dates = document.createElement("p");
      dates.textContent =
        [festival.startDate, festival.endDate].filter(Boolean).join(" – ") ||
        offlineTripCopy[language].dates;
      fragment.append(dates);
      const timetable = document.createElement("ul");
      for (const entry of festival.timetable) {
        const item = document.createElement("li");
        const details = [
          entry.date,
          `${entry.start} (${entry.timeZone})`,
          entry.stage,
          entry.artist,
        ];
        if (entry.status === "cancelled") details.push(offlineTripCopy[language].cancelled);
        item.textContent = details.join(" · ");
        timetable.append(item);
      }
      if (festival.timetable.length) fragment.append(timetable);
      else {
        const empty = document.createElement("p");
        empty.textContent = copy.timetable;
        fragment.append(empty);
      }
    }
    catalog.replaceChildren(fragment);
    const messages = data.festivals.length ? [] : [copy.empty];
    // Only the worker sets this stamp, and only on a body that it stored.
    const checkedAt = Number(response.headers.get("x-festival-radar-cached-at"));
    if (stale) {
      const format = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" });
      messages.push(`${copy.stale} ${format.format(checkedAt)}`);
    } else if (!checkedAt) messages.push(copy.unsaved);
    status.textContent = messages.join(" ") || copy.available;
    return !stale;
  } catch {
    catalog.replaceChildren();
    status.textContent = navigator.onLine === false ? copy.unavailable : copy.failed;
    return false;
  }
}

class WithdrawnTrip extends Error {}

// The copy key for a failed fetchOfflineTrip().
export const offlineTripFailure = (error) =>
  error instanceof WithdrawnTrip ? "withdrawn" : "unavailable";

export async function fetchOfflineTrip(basePath, slug, year) {
  const response = await fetch(
    `${basePath}/api/offline/trips/${encodeURIComponent(slug)}/${year}/`,
    {
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (response.status === 404) throw new WithdrawnTrip("Trip no longer published");
  if (
    response.status !== 200 ||
    !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") || "")
  ) {
    throw new Error("Trip download unavailable");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Trip download unavailable");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let body = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximumBytes) throw new Error("Trip download too large");
      body += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const data = JSON.parse(body + decoder.decode());
  const trip = parseOfflineTrip(data);
  if (
    !trip ||
    trip.slug !== slug ||
    trip.year !== year ||
    trip.timetable.length !== data.timetable.length
  ) {
    throw new Error("Unexpected trip download");
  }
  return trip;
}

export function offlineTripKey(slug, year) {
  return `${prefix}${slug}:${year}`;
}

// Both the application and the offline shell consume this exact public projection.
export function parseOfflineTrip(value) {
  if (
    !value ||
    value.version !== 1 ||
    typeof value.slug !== "string" ||
    !/^[a-z0-9-]{1,160}$/.test(value.slug) ||
    !Number.isInteger(value.year) ||
    value.year < 2000 ||
    value.year > 2100 ||
    !shortText(value.name) ||
    !(value.startDate === null || isoDate(value.startDate)) ||
    !(value.endDate === null || isoDate(value.endDate)) ||
    (value.startDate !== null && value.endDate !== null && value.endDate < value.startDate) ||
    !(value.location === null || shortText(value.location)) ||
    !instant(value.updatedAt) ||
    !Array.isArray(value.timetable) ||
    value.timetable.length > 800
  )
    return null;
  const timetable = [];
  const validTimeZones = new Set();
  for (const row of value.timetable) {
    if (
      !row ||
      !isoDate(row.date) ||
      typeof row.start !== "string" ||
      !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(row.start) ||
      !shortText(row.stage) ||
      !shortText(row.artist) ||
      !shortText(row.timeZone) ||
      !instant(row.checkedAt) ||
      !["scheduled", "cancelled"].includes(row.status)
    )
      return null;
    // A set before 06:00 belongs to the previous festival day, as in lib/timetables.ts.
    const night = row.start < "06:00" ? 86_400_000 : 0;
    const day = new Date(Date.parse(row.date) - night).toISOString().slice(0, 10);
    if ((value.startDate && day < value.startDate) || (value.endDate && day > value.endDate))
      continue;
    if (!validTimeZones.has(row.timeZone)) {
      try {
        new Intl.DateTimeFormat("en", { timeZone: row.timeZone });
      } catch {
        // Keep legacy trip details, but never show a performance with an invalid time zone.
        continue;
      }
      validTimeZones.add(row.timeZone);
    }
    timetable.push({
      date: row.date,
      start: row.start,
      stage: row.stage,
      artist: row.artist,
      timeZone: row.timeZone,
      status: row.status,
      checkedAt: row.checkedAt,
    });
  }
  return {
    version: 1,
    slug: value.slug,
    year: value.year,
    name: value.name,
    startDate: value.startDate,
    endDate: value.endDate,
    location: value.location,
    updatedAt: value.updatedAt,
    timetable,
  };
}

function readStored(storage, key) {
  const raw = storage.getItem(key);
  if (!raw || raw.length > maximumBytes) return null;
  try {
    const record = JSON.parse(raw);
    const trip = parseOfflineTrip(record.trip);
    return trip && instant(record.savedAt) && key === offlineTripKey(trip.slug, trip.year)
      ? { trip, savedAt: record.savedAt }
      : null;
  } catch {
    return null;
  }
}

export function readOfflineTrip(storage, slug, year) {
  return readStored(storage, offlineTripKey(slug, year));
}

export function saveOfflineTrip(storage, value, savedAt = new Date().toISOString()) {
  const trip = parseOfflineTrip(value);
  if (!trip || !instant(savedAt)) throw new Error("Invalid trip download");
  const record = { trip, savedAt };
  const serialized = JSON.stringify(record);
  if (new TextEncoder().encode(serialized).length > maximumBytes)
    throw new Error("Trip download too large");
  storage.setItem(offlineTripKey(trip.slug, trip.year), serialized);
  return record;
}

export function listOfflineTrips(storage) {
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
  return keys
    .filter((key) => key?.startsWith(prefix))
    .map((key) => readStored(storage, key))
    .filter(Boolean)
    .sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}
