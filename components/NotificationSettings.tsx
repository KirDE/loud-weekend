"use client";

import { sendProductEvent } from "@/lib/product-events";
import { enableAfterEnds } from "@/lib/browser-push";
import type { DeliveryReason } from "@/lib/notifications";
import type { AlertCatalogue } from "@/lib/saved-alerts";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLanguage } from "./LanguageProvider";
import { SavedAlerts } from "./SavedAlerts";
import { StopBrowserPush } from "./StopBrowserPush";

/** Only the types that a catalogue publication can create today; see docs/notifications.md. */
const events = [
  "ARTIST_ADDED",
  "ARTIST_CANCELLED",
  "FESTIVAL_DATE_MOVED",
  "TICKETS_ON_SALE",
  "TICKETS_LOW",
  "TICKETS_SOLD_OUT",
  "TIMETABLE_PUBLISHED",
] as const;
const channels = ["EMAIL", "TELEGRAM", "WEB_PUSH"] as const;
const frequencies = ["IMMEDIATE", "DAILY", "WEEKLY"] as const;
type Channel = (typeof channels)[number];
type Preference = {
  id: string;
  festivalId: string | null;
  artistId: string | null;
  artist?: { name: string; slug: string; origin: string | null } | null;
  eventType: string;
  channel: Channel;
  frequency: string;
  enabled: boolean;
};
type Subscription = {
  id: string;
  channel: Channel;
  chat?: string;
  enabled: boolean;
  updatedAt: string;
};
type DeliveryStatus = "PENDING" | "CLAIMED" | "SENT" | "FAILED" | "SKIPPED";
type Delivery = {
  channel: Channel;
  status: DeliveryStatus;
  attempts: number;
  sentAt: string | null;
  updatedAt: string;
  reason: DeliveryReason | null;
};
type Copy = {
  eyebrow: string;
  title: string;
  intro: string;
  signIn: string;
  loading: string;
  scope: string;
  artistWatch: string;
  watchSave: string;
  artistHelp: string;
  artistSearch: string;
  artistChoice: string;
  artistEmpty: string;
  global: string;
  event: string;
  channel: string;
  frequency: string;
  save: string;
  channels: string;
  telegram: string;
  telegramHelp: string;
  telegramReady: string;
  telegramOpen: string;
  telegramConnected: string;
  webpush: string;
  emailVerified: string;
  emailUnverified: string;
  notConnected: string;
  connectFirst: string;
  verifyEmail: string;
  verificationSent: string;
  verificationUnconfirmed: string;
  test: string;
  remove: string;
  enabled: string;
  disabled: string;
  health: string;
  noItems: string;
  saved: string;
  queued: string;
  failed: string;
  tooSoon: string;
  pushUnsupported: string;
  pushUnavailable: string;
  pushHomeScreen: string;
  pushDenied: string;
  pushEnabled: string;
  pushHelp: string;
  providerReady: string;
  providerUnavailable: string;
  unavailable: Record<Channel, string>;
  attempts: string;
  statusNames: Record<DeliveryStatus, string>;
  reasons: Record<DeliveryReason, string>;
  eventNames: Record<(typeof events)[number], string>;
  channelNames: Record<Channel, string>;
  subscriptionNames: Record<Channel, string>;
  frequencyNames: Record<(typeof frequencies)[number], string>;
};
const copy: Record<string, Copy> = {
  en: {
    eyebrow: "ACCOUNT",
    title: "Notification settings",
    intro: "Choose what Loud Weekend sends, where, and how often.",
    signIn: "Sign in to manage notifications.",
    loading: "Loading…",
    scope: "Festival scope",
    artistWatch: "Follow an artist across festivals",
    watchSave: "Follow artist",
    artistHelp:
      "Get lineup additions even for festivals you have not saved. Choose a verified artist, not just a name.",
    artistSearch: "Search artists (at least 2 characters)",
    artistChoice: "Choose an artist",
    artistEmpty: "No verified matches. Refine your search.",
    global: "All festivals",
    event: "Event type",
    channel: "Channel",
    frequency: "Frequency",
    save: "Save preference",
    channels: "Channel enrollment",
    telegram: "Connect Telegram",
    telegramHelp:
      "Create a link, open it and start the bot in Telegram. The link works once and for 10 minutes. " +
      "To end the alerts, send /stop in the chat or delete the chat here.",
    telegramReady: "The link is ready. Open the bot in Telegram and start it.",
    telegramOpen: "Open the bot in Telegram",
    telegramConnected: "Telegram is connected.",
    webpush: "Enable browser push",
    emailVerified: "Your account email is verified for delivery.",
    emailUnverified: "Verify your account email before enabling email delivery.",
    notConnected: "This channel is not connected.",
    connectFirst: "Alerts arrive only after you connect it:",
    verifyEmail: "Send verification email",
    verificationSent: "Verification email sent.",
    verificationUnconfirmed:
      "The mail service did not confirm sending. The email may still arrive. If not, request a new one in a minute.",
    test: "Send test",
    remove: "Delete",
    enabled: "Enabled",
    disabled: "Disabled",
    health: "Delivery health",
    noItems: "Nothing configured yet.",
    saved: "Saved.",
    queued: "Test queued.",
    failed: "Request failed.",
    tooSoon: "Please wait a minute, then try again.",
    pushUnsupported: "Web push is not supported by this browser.",
    pushUnavailable: "Web push is not configured on the server.",
    pushHomeScreen:
      "On an iPhone or iPad, first add Loud Weekend to the home screen. " +
      "Then open it from there and enable browser push.",
    pushDenied:
      "The browser blocks notifications from this site. Allow them in the browser's site settings and try again.",
    pushEnabled: "Browser push is enabled in this browser.",
    pushHelp:
      "Until you sign out, the message appears on this device, also when the site is closed. " +
      "Enable every browser on its own. " +
      "The push service of your browser delivers the encrypted message.",
    providerReady: "Provider ready",
    providerUnavailable: "Provider unavailable",
    unavailable: {
      EMAIL: "Email alerts are not available at the moment.",
      TELEGRAM: "Telegram alerts are not available at the moment.",
      WEB_PUSH: "Browser push is not available at the moment.",
    },
    attempts: "attempt(s)",
    statusNames: {
      PENDING: "Waiting",
      CLAIMED: "Being sent",
      SENT: "Sent",
      FAILED: "Not delivered",
      SKIPPED: "Not sent",
    },
    reasons: {
      emailUnverified: "The email address was not verified.",
      artistAlertOff: "You no longer followed this artist.",
      festivalAlertOff: "The alert was turned off.",
      noChannel: "The channel was not connected.",
      provider: "The delivery service did not accept the message.",
    },
    eventNames: {
      ARTIST_ADDED: "Artist added",
      ARTIST_CANCELLED: "Artist cancelled",
      FESTIVAL_DATE_MOVED: "Festival dates announced or moved",
      TICKETS_ON_SALE: "Tickets on sale",
      TICKETS_LOW: "Tickets low",
      TICKETS_SOLD_OUT: "Festival pass sold out",
      TIMETABLE_PUBLISHED: "Timetable published",
    },
    channelNames: { EMAIL: "Email", TELEGRAM: "Telegram", WEB_PUSH: "Browser push" },
    subscriptionNames: {
      EMAIL: "account email",
      TELEGRAM: "chat",
      WEB_PUSH: "browser subscription",
    },
    frequencyNames: { IMMEDIATE: "Immediate", DAILY: "Daily", WEEKLY: "Weekly" },
  },
  de: {
    eyebrow: "KONTO",
    title: "Benachrichtigungen",
    intro: "Lege fest, was Loud Weekend wohin und wie oft sendet.",
    signIn: "Melde dich an, um Benachrichtigungen zu verwalten.",
    loading: "Wird geladen…",
    scope: "Festival-Auswahl",
    artistWatch: "Künstler bei allen Festivals verfolgen",
    watchSave: "Künstler folgen",
    artistHelp:
      "Lineup-Neuzugänge auch für nicht gespeicherte Festivals. Wähle einen verifizierten Künstler.",
    artistSearch: "Künstler suchen (mindestens 2 Zeichen)",
    artistChoice: "Künstler auswählen",
    artistEmpty: "Keine verifizierten Treffer. Suche eingrenzen.",
    global: "Alle Festivals",
    event: "Ereignis",
    channel: "Kanal",
    frequency: "Häufigkeit",
    save: "Einstellung speichern",
    channels: "Kanäle verbinden",
    telegram: "Telegram verbinden",
    telegramHelp:
      "Erstelle einen Link, öffne ihn und starte den Bot in Telegram. " +
      "Der Link gilt 10 Minuten und nur ein einziges Mal. " +
      "Um die Meldungen zu beenden, sende /stop im Chat oder lösche den Chat hier.",
    telegramReady: "Der Link ist bereit. Öffne den Bot in Telegram und starte ihn.",
    telegramOpen: "Bot in Telegram öffnen",
    telegramConnected: "Telegram ist verbunden.",
    webpush: "Browser-Push aktivieren",
    emailVerified: "Deine Konto-Adresse ist für die Zustellung bestätigt.",
    emailUnverified: "Bestätige deine Konto-Adresse, bevor du E-Mail-Zustellung aktivierst.",
    notConnected: "Dieser Kanal ist nicht verbunden.",
    connectFirst: "Benachrichtigungen kommen erst an, wenn du ihn verbindest:",
    verifyEmail: "Bestätigungs-E-Mail senden",
    verificationSent: "Bestätigungs-E-Mail wurde gesendet.",
    verificationUnconfirmed:
      "Der E-Mail-Dienst hat den Versand nicht bestätigt. Die E-Mail kann trotzdem noch ankommen. " +
      "Falls nicht, fordere in einer Minute eine neue an.",
    test: "Test senden",
    remove: "Löschen",
    enabled: "Aktiv",
    disabled: "Inaktiv",
    health: "Zustellstatus",
    noItems: "Noch nichts eingerichtet.",
    saved: "Gespeichert.",
    queued: "Test eingeplant.",
    failed: "Anfrage fehlgeschlagen.",
    tooSoon: "Bitte warte eine Minute und versuche es dann erneut.",
    pushUnsupported: "Browser-Push wird von diesem Browser nicht unterstützt.",
    pushUnavailable: "Browser-Push ist auf dem Server nicht konfiguriert.",
    pushHomeScreen:
      "Füge Loud Weekend auf dem iPhone oder iPad zuerst zum Home-Bildschirm hinzu. " +
      "Öffne es dann von dort und aktiviere Browser-Push.",
    pushDenied:
      "Der Browser blockiert Benachrichtigungen dieser Website. Erlaube sie in den Website-Einstellungen " +
      "des Browsers und versuche es erneut.",
    pushEnabled: "Browser-Push ist in diesem Browser aktiv.",
    pushHelp:
      "Bis du dich abmeldest, erscheint die Nachricht auf diesem Gerät, auch wenn die Website geschlossen ist. " +
      "Aktiviere jeden Browser einzeln. " +
      "Der Push-Dienst deines Browsers stellt die verschlüsselte Nachricht zu.",
    providerReady: "Anbieter bereit",
    providerUnavailable: "Anbieter nicht verfügbar",
    unavailable: {
      EMAIL: "Benachrichtigungen per E-Mail sind derzeit nicht verfügbar.",
      TELEGRAM: "Benachrichtigungen über Telegram sind derzeit nicht verfügbar.",
      WEB_PUSH: "Browser-Push ist derzeit nicht verfügbar.",
    },
    attempts: "Versuch(e)",
    statusNames: {
      PENDING: "Wartet",
      CLAIMED: "Wird gesendet",
      SENT: "Gesendet",
      FAILED: "Nicht zugestellt",
      SKIPPED: "Nicht gesendet",
    },
    reasons: {
      emailUnverified: "Die E-Mail-Adresse war nicht bestätigt.",
      artistAlertOff: "Du bist diesem Künstler nicht mehr gefolgt.",
      festivalAlertOff: "Der Hinweis war ausgeschaltet.",
      noChannel: "Der Kanal war nicht verbunden.",
      provider: "Der Versanddienst hat die Nachricht nicht angenommen.",
    },
    eventNames: {
      ARTIST_ADDED: "Künstler hinzugefügt",
      ARTIST_CANCELLED: "Künstler abgesagt",
      FESTIVAL_DATE_MOVED: "Festivaltermin bekannt gegeben oder verschoben",
      TICKETS_ON_SALE: "Ticketverkauf gestartet",
      TICKETS_LOW: "Wenige Tickets",
      TICKETS_SOLD_OUT: "Festivalpass ausverkauft",
      TIMETABLE_PUBLISHED: "Zeitplan veröffentlicht",
    },
    channelNames: { EMAIL: "E-Mail", TELEGRAM: "Telegram", WEB_PUSH: "Browser-Push" },
    subscriptionNames: { EMAIL: "Konto-Adresse", TELEGRAM: "Chat", WEB_PUSH: "Browser-Abonnement" },
    frequencyNames: { IMMEDIATE: "Sofort", DAILY: "Täglich", WEEKLY: "Wöchentlich" },
  },
  ru: {
    eyebrow: "АККАУНТ",
    title: "Настройки уведомлений",
    intro: "Выберите, что, куда и как часто будет отправлять Loud Weekend.",
    signIn: "Войдите, чтобы управлять уведомлениями.",
    loading: "Загрузка…",
    scope: "Фестивали",
    artistWatch: "Следить за артистом на всех фестивалях",
    watchSave: "Следить за артистом",
    artistHelp:
      "Пополнения лайнапа даже на несохранённых фестивалях. Выберите проверенного артиста, а не просто имя.",
    artistSearch: "Поиск артистов (не менее 2 символов)",
    artistChoice: "Выберите артиста",
    artistEmpty: "Проверенных совпадений нет. Уточните поиск.",
    global: "Все фестивали",
    event: "Событие",
    channel: "Канал",
    frequency: "Частота",
    save: "Сохранить",
    channels: "Подключение каналов",
    telegram: "Подключить Telegram",
    telegramHelp:
      "Создайте ссылку, откройте её и запустите бота в Telegram. Ссылка одноразовая и действует 10 минут. " +
      "Чтобы отключить уведомления, отправьте /stop в чате или удалите чат здесь.",
    telegramReady: "Ссылка готова. Откройте бота в Telegram и запустите его.",
    telegramOpen: "Открыть бота в Telegram",
    telegramConnected: "Telegram подключён.",
    webpush: "Включить push в браузере",
    emailVerified: "Адрес аккаунта подтверждён для доставки.",
    emailUnverified: "Подтвердите адрес аккаунта перед включением email-доставки.",
    notConnected: "Этот канал не подключён.",
    connectFirst: "Уведомления начнут приходить только после подключения:",
    verifyEmail: "Отправить письмо для подтверждения",
    verificationSent: "Письмо для подтверждения отправлено.",
    verificationUnconfirmed:
      "Почтовый сервис не подтвердил отправку. Письмо ещё может прийти. " +
      "Если его не будет, запросите новое через минуту.",
    test: "Отправить тест",
    remove: "Удалить",
    enabled: "Включено",
    disabled: "Отключено",
    health: "Состояние доставки",
    noItems: "Пока ничего не настроено.",
    saved: "Сохранено.",
    queued: "Тест поставлен в очередь.",
    failed: "Не удалось выполнить запрос.",
    tooSoon: "Подождите минуту и попробуйте ещё раз.",
    pushUnsupported: "Этот браузер не поддерживает push-уведомления.",
    pushUnavailable: "Push-уведомления не настроены на сервере.",
    pushHomeScreen:
      "На iPhone или iPad сначала добавьте Loud Weekend на экран «Домой». " +
      "Затем откройте сайт оттуда и включите push.",
    pushDenied:
      "Браузер блокирует уведомления этого сайта. Разрешите их в настройках сайта в браузере " +
      "и попробуйте ещё раз.",
    pushEnabled: "Push-уведомления включены в этом браузере.",
    pushHelp:
      "Пока вы не выйдете из аккаунта, сообщения появляются на этом устройстве, даже если сайт закрыт. " +
      "Каждый браузер включается отдельно. " +
      "Зашифрованное сообщение доставляет push-служба вашего браузера.",
    providerReady: "Провайдер готов",
    providerUnavailable: "Провайдер недоступен",
    unavailable: {
      EMAIL: "Уведомления по email сейчас недоступны.",
      TELEGRAM: "Уведомления в Telegram сейчас недоступны.",
      WEB_PUSH: "Push-уведомления в браузере сейчас недоступны.",
    },
    attempts: "попыток",
    statusNames: {
      PENDING: "Ожидает",
      CLAIMED: "Отправляется",
      SENT: "Отправлено",
      FAILED: "Не доставлено",
      SKIPPED: "Не отправлено",
    },
    reasons: {
      emailUnverified: "Адрес почты не был подтверждён.",
      artistAlertOff: "Вы больше не следили за этим артистом.",
      festivalAlertOff: "Уведомление было выключено.",
      noChannel: "Канал не был подключён.",
      provider: "Служба отправки не приняла сообщение.",
    },
    eventNames: {
      ARTIST_ADDED: "Артист добавлен",
      ARTIST_CANCELLED: "Артист отменён",
      FESTIVAL_DATE_MOVED: "Даты фестиваля объявлены или перенесены",
      TICKETS_ON_SALE: "Билеты поступили в продажу",
      TICKETS_LOW: "Билеты заканчиваются",
      TICKETS_SOLD_OUT: "Абонементы на фестиваль распроданы",
      TIMETABLE_PUBLISHED: "Расписание опубликовано",
    },
    channelNames: { EMAIL: "Email", TELEGRAM: "Telegram", WEB_PUSH: "Push в браузере" },
    subscriptionNames: { EMAIL: "адрес аккаунта", TELEGRAM: "чат", WEB_PUSH: "подписка браузера" },
    frequencyNames: { IMMEDIATE: "Сразу", DAILY: "Ежедневно", WEEKLY: "Еженедельно" },
  },
};

function publicKey(value: string) {
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const raw = atob((value + padding).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

export function NotificationSettings({ catalogue }: { catalogue: AlertCatalogue }) {
  const { festivals } = catalogue;
  const { language } = useLanguage();
  const t = copy[language];
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [preferences, setPreferences] = useState<Preference[]>([]);
  const [subscriptions, setSubscriptions] = useState<Subscription[]>([]);
  const [emailVerified, setEmailVerified] = useState(false);
  const [recent, setRecent] = useState<Delivery[]>([]);
  const [providers, setProviders] = useState<Record<Channel, boolean>>({
    EMAIL: false,
    TELEGRAM: false,
    WEB_PUSH: false,
  });
  const [vapid, setVapid] = useState<string | null>(null);
  const [scope, setScope] = useState("");
  const [artistQuery, setArtistQuery] = useState("");
  const [artistId, setArtistId] = useState("");
  const [artistResults, setArtistResults] = useState<
    {
      id: string;
      name: string;
      slug: string;
      origin: string | null;
    }[]
  >([]);
  const [artistLoading, setArtistLoading] = useState(false);
  const [artistError, setArtistError] = useState(false);
  const [eventType, setEventType] = useState(events[0]);
  const [channelChoice, setChannelChoice] = useState<Channel>();
  const [frequency, setFrequency] = useState("IMMEDIATE");
  const [telegramLink, setTelegramLink] = useState<string>();
  const telegramButton = useRef<HTMLButtonElement>(null);
  const [message, setMessage] = useState<ReactNode>("");
  const [busy, setBusy] = useState(false);
  /** Push is being enabled or ended in this browser. Both change the same subscription, so only one may run. */
  const [pushBusy, setPushBusy] = useState(false);
  const result = useRef<HTMLParagraphElement>(null);
  const focusResult = useRef(false);
  async function load() {
    const me = await fetch("/api/auth/me");
    if (!me.ok) {
      setAuthenticated(false);
      return;
    }
    const md = await me.json();
    setEmailVerified(md.user?.emailVerified === true);
    const [p, s] = await Promise.all([
      fetch("/api/notifications/preferences"),
      fetch("/api/notifications/status"),
    ]);
    const pd = await p.json();
    const sd = await s.json();
    setPreferences(pd.preferences || []);
    setSubscriptions(sd.subscriptions || []);
    setRecent(sd.recent || []);
    setProviders(sd.providers || {});
    setVapid(sd.webPushPublicKey);
    // The page calls no channel unavailable or not connected before it knows the state.
    setAuthenticated(true);
    if (sd.telegramLinkUnused === false) setTelegramLink(undefined);
    return sd;
  }
  useEffect(() => {
    load().catch(() => setMessage(t.failed));
  }, []);
  // The two forms next to the message disable or remove the pressed button. The result then
  // receives the focus, which also scrolls it into view.
  useEffect(() => {
    if (busy || !focusResult.current) return;
    focusResult.current = false;
    result.current?.focus();
  }, [busy]);
  useEffect(() => {
    if (!telegramLink) return;
    // The chat is confirmed in Telegram, so its state is read again on the way back.
    const refresh = async () => {
      if (document.hidden) return;
      const linkFocused = document.activeElement?.getAttribute("href") === telegramLink;
      const status = await load();
      if (status?.telegramLinkUnused !== false) return;
      const connected = status.subscriptions.some(
        (s: Subscription) => s.channel === "TELEGRAM" && s.enabled,
      );
      setMessage(connected ? t.telegramConnected : "");
      if (linkFocused) telegramButton.current?.focus();
    };
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, [telegramLink, t]);
  useEffect(() => {
    const controller = new AbortController();
    setArtistId("");
    setArtistResults([]);
    setArtistError(false);
    setArtistLoading(false);
    if (!authenticated || artistQuery.trim().length < 2) return () => controller.abort();
    setArtistLoading(true);
    // Each search reads all linked artists. After an abort, fetch rejects without a request.
    void new Promise((resolve) => window.setTimeout(resolve, 250))
      .then(() =>
        fetch(`/api/notifications/artists?q=${encodeURIComponent(artistQuery.trim())}`, {
          signal: controller.signal,
        }),
      )
      .then(async (response) => {
        if (!response.ok) throw new Error("Artist search failed");
        const data = await response.json();
        if (!controller.signal.aborted) setArtistResults(data.artists);
      })
      .catch(() => {
        if (!controller.signal.aborted) setArtistError(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setArtistLoading(false);
      });
    return () => controller.abort();
  }, [authenticated, artistQuery]);
  async function call(
    url: string,
    method: string,
    body: unknown,
    successMessage?: ReactNode,
    recordOptIn = false,
    failures: Record<number, string> = {},
  ) {
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(url, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await response.json();
      if (response.status === 429) return setMessage(t.tooSoon);
      if (!response.ok) return setMessage(failures[response.status] ?? t.failed);
      if (recordOptIn) sendProductEvent("NOTIFICATIONS_OPT_IN", language);
      setMessage(successMessage ?? (response.status === 202 ? t.queued : t.saved));
      await load();
      return data;
    } catch {
      setMessage(t.failed);
    } finally {
      setBusy(false);
    }
  }
  async function connectTelegram() {
    const link = await call("/api/notifications/telegram", "POST", {}, t.telegramReady);
    if (link) setTelegramLink(link.url);
  }
  async function enrollPush() {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      // Safari on iOS offers push only to a site that was opened from the home screen. An iPad calls itself a Mac.
      const isAppleMobile =
        /iPhone|iPad/.test(navigator.userAgent) ||
        (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
      setMessage(isAppleMobile ? t.pushHomeScreen : t.pushUnsupported);
      return;
    }
    if (!vapid) {
      setMessage(t.pushUnavailable);
      return;
    }
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setMessage(t.pushDenied);
        return;
      }
      const applicationServerKey = publicKey(vapid);
      // Another tab can end push only after the new subscription is saved.
      await enableAfterEnds(async () => {
        const { pushManager } = await navigator.serviceWorker.ready;
        const existing = await pushManager.getSubscription();
        const usedKey = new Uint8Array(existing?.options.applicationServerKey ?? []);
        // The browser refuses a new subscription while it holds one for an earlier key of this site.
        if (existing && usedKey.join() !== applicationServerKey.join())
          await existing.unsubscribe();
        const push = await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
        await call(
          "/api/notifications/subscriptions",
          "PUT",
          {
            channel: "WEB_PUSH",
            endpoint: push.endpoint,
            metadata: push.toJSON(),
            enabled: true,
          },
          t.pushEnabled,
          false,
          { 422: t.pushUnsupported },
        );
      });
    } catch {
      setMessage(t.failed);
    }
  }
  if (authenticated === null)
    return (
      <section className="notificationPage" aria-busy={!message}>
        {message ? <p role="alert">{message}</p> : t.loading}
      </section>
    );
  if (!authenticated)
    return (
      <section className="notificationPage">
        <h1>{t.title}</h1>
        <p role="alert">{t.signIn}</p>
        <StopBrowserPush />
      </section>
    );
  /** Why this channel delivers nothing to the account, or null if it does. */
  const channelProblem = (value: Channel) => {
    if (!providers[value]) return t.unavailable[value];
    if (value === "EMAIL") return emailVerified ? null : t.emailUnverified;
    const connected = subscriptions.some((s) => s.channel === value && s.enabled);
    return connected ? null : t.notConnected;
  };
  const channelHint = (value: Channel) => {
    const problem = channelProblem(value);
    if (!problem || !providers[value]) return problem;
    return (
      <>
        {problem} {value !== "EMAIL" && t.connectFirst}{" "}
        <a className="textLink" href="#notification-channels">
          {t.channels}
        </a>
      </>
    );
  };
  /** Alerts can be saved before a chat or browser is connected, but not for an unverified address. */
  const usable = (value: Channel) => providers[value] && (value !== "EMAIL" || emailVerified);
  const defaultChannel =
    channels.find((value) => !channelProblem(value)) ?? channels.find(usable) ?? channels[0];
  const channel = channelChoice ?? defaultChannel;
  const hint = channelHint(channel);
  const savedMessage = (value: Channel) =>
    channelProblem(value) ? (
      <>
        {t.saved} {channelHint(value)}
      </>
    ) : undefined;
  return (
    <section className="notificationPage">
      <header>
        <span className="eyebrow">{t.eyebrow}</span>
        <h1>{t.title}</h1>
        <p>{t.intro}</p>
      </header>
      <SavedAlerts
        catalogue={catalogue}
        preferences={preferences}
        providers={providers}
        defaultChannel={defaultChannel}
        usable={usable}
        channelHint={channelHint}
        busy={busy}
        labels={t}
        kinds={events}
        send={(method, body, savedChannel) => {
          focusResult.current = true;
          void call(
            "/api/notifications/preferences/batch/",
            method,
            body,
            savedChannel && savedMessage(savedChannel),
            method === "PUT",
          );
        }}
      />
      {message && (
        <p className="notificationMessage" role="status" tabIndex={-1} ref={result}>
          {message}
        </p>
      )}
      <form
        className="notificationForm"
        onSubmit={(e) => {
          e.preventDefault();
          focusResult.current = true;
          void call(
            "/api/notifications/preferences",
            "PUT",
            { festivalId: scope || null, eventType, channel, frequency, enabled: true },
            savedMessage(channel),
            true,
          );
        }}
      >
        <label>
          {t.scope}
          <select value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="">{t.global}</option>
            {festivals.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t.event}
          <select
            value={eventType}
            onChange={(e) => setEventType(e.target.value as typeof eventType)}
          >
            {events.map((v) => (
              <option key={v} value={v}>
                {t.eventNames[v]}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t.channel}
          <select value={channel} onChange={(e) => setChannelChoice(e.target.value as Channel)}>
            {channels.map((v) => (
              <option key={v} value={v} disabled={!providers[v]}>
                {t.channelNames[v]}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t.frequency}
          <select value={frequency} onChange={(e) => setFrequency(e.target.value)}>
            {frequencies.map((v) => (
              <option key={v} value={v}>
                {t.frequencyNames[v]}
              </option>
            ))}
          </select>
        </label>
        {hint && <p id="channel-hint">{hint}</p>}
        <button
          className="primaryButton"
          aria-describedby="channel-hint"
          disabled={busy || !usable(channel)}
        >
          {t.save}
        </button>
      </form>
      <form
        className="artistWatchForm"
        aria-label={t.artistWatch}
        onSubmit={(e) => {
          e.preventDefault();
          void call(
            "/api/notifications/preferences",
            "PUT",
            {
              artistId,
              festivalId: null,
              eventType: "ARTIST_ADDED",
              channel,
              frequency,
              enabled: true,
            },
            savedMessage(channel),
            true,
          );
        }}
      >
        <h2>{t.artistWatch}</h2>
        <p>{t.artistHelp}</p>
        <label>
          {t.artistSearch}
          <input
            value={artistQuery}
            maxLength={100}
            onChange={(e) => setArtistQuery(e.target.value)}
          />
        </label>
        <label>
          {t.artistChoice}
          <select
            value={artistId}
            onChange={(e) => setArtistId(e.target.value)}
            disabled={artistLoading || !artistResults.length}
          >
            <option value="">{t.artistChoice}</option>
            {artistResults.map((artist) => (
              <option key={artist.id} value={artist.id}>
                {artist.name} · {artist.origin ? `${artist.origin} · ` : ""}
                {artist.slug}
              </option>
            ))}
          </select>
        </label>
        {artistLoading && <p role="status">{t.loading}</p>}
        {artistError && <p role="alert">{t.failed}</p>}
        {!artistLoading &&
          !artistError &&
          artistQuery.trim().length >= 2 &&
          !artistResults.length && <p role="status">{t.artistEmpty}</p>}
        <p>
          {t.channel}: {t.channelNames[channel]} · {t.frequency}:{" "}
          {t.frequencyNames[frequency as (typeof frequencies)[number]]}
        </p>
        {hint && <p>{hint}</p>}
        <button aria-describedby="channel-hint" disabled={busy || !artistId || !usable(channel)}>
          {t.watchSave}
        </button>
      </form>
      <div className="notificationGrid">
        <section>
          <h2 id="notification-channels" tabIndex={-1}>
            {t.channels}
          </h2>
          <p id="email-help">{channelProblem("EMAIL") ?? t.emailVerified}</p>
          {providers.EMAIL && !emailVerified && (
            <button
              disabled={busy}
              onClick={() =>
                void call(
                  "/api/auth/email-verification/request",
                  "POST",
                  {},
                  t.verificationSent,
                  false,
                  { 502: t.verificationUnconfirmed },
                )
              }
            >
              {t.verifyEmail}
            </button>
          )}
          <div className="channelRow">
            <strong>{t.channelNames.EMAIL}</strong>
            <span>{providers.EMAIL && emailVerified ? t.enabled : t.disabled}</span>
            <button
              disabled={busy || !usable("EMAIL")}
              aria-describedby="email-help"
              onClick={() => void call("/api/notifications/status", "POST", { channel: "EMAIL" })}
            >
              {t.test}
            </button>
          </div>
          <p id="telegram-help">{providers.TELEGRAM ? t.telegramHelp : t.unavailable.TELEGRAM}</p>
          <button
            ref={telegramButton}
            disabled={busy || !providers.TELEGRAM}
            aria-describedby="telegram-help"
            onClick={() => void connectTelegram()}
          >
            {t.telegram}
          </button>
          {telegramLink && (
            <p>
              <a className="outlineButton" href={telegramLink} target="_blank" rel="noreferrer">
                {t.telegramOpen}
              </a>
            </p>
          )}
          <p id="push-help">{providers.WEB_PUSH ? t.pushHelp : t.unavailable.WEB_PUSH}</p>
          <button
            disabled={busy || pushBusy || !providers.WEB_PUSH || !vapid}
            aria-describedby="push-help"
            onClick={() => {
              setPushBusy(true);
              void enrollPush().finally(() => setPushBusy(false));
            }}
          >
            {t.webpush}
          </button>
          {providers.WEB_PUSH && !subscriptions.some((s) => s.channel === "WEB_PUSH") && (
            <StopBrowserPush locked={pushBusy} onBusy={setPushBusy} />
          )}
        </section>
        <section>
          <h2>{t.health}</h2>
          {channels.map((value) => (
            <div className="channelRow" key={`provider-${value}`}>
              <strong>{t.channelNames[value]}</strong>
              <span>{providers[value] ? t.providerReady : t.providerUnavailable}</span>
            </div>
          ))}
          {subscriptions.length ? (
            subscriptions.map((s) => (
              <div className="channelRow" key={s.id}>
                <span>
                  <strong>{t.channelNames[s.channel]}</strong>
                  <small>
                    {t.subscriptionNames[s.channel]}
                    {s.chat && ` …${s.chat}`} · {s.enabled ? t.enabled : t.disabled}
                  </small>
                </span>
                <button
                  disabled={busy || !providers[s.channel] || !s.enabled}
                  onClick={() =>
                    void call("/api/notifications/status", "POST", { channel: s.channel })
                  }
                >
                  {t.test}
                </button>
                <button
                  onClick={() =>
                    void call("/api/notifications/subscriptions", "DELETE", { id: s.id })
                  }
                >
                  {t.remove}
                </button>
              </div>
            ))
          ) : (
            <p>{t.noItems}</p>
          )}
          {recent.map((delivery, index) => (
            <div className="channelRow" key={`${delivery.channel}-${delivery.updatedAt}-${index}`}>
              <span>
                <strong>
                  {t.channelNames[delivery.channel]} · {t.statusNames[delivery.status]}
                </strong>
                <small>
                  {new Date(delivery.sentAt ?? delivery.updatedAt).toLocaleString(language, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                  {delivery.reason && ` · ${t.reasons[delivery.reason]}`}
                </small>
              </span>
              <span>
                {delivery.attempts} {t.attempts}
              </span>
            </div>
          ))}
        </section>
      </div>
      <section>
        <h2>{t.title}</h2>
        {preferences.length ? (
          preferences.map((p) => (
            <div className="preferenceRow" key={p.id}>
              <span>
                <strong>
                  {t.eventNames[p.eventType as keyof Copy["eventNames"]] || p.eventType}
                </strong>
                <small>
                  {p.artistId
                    ? `${p.artist?.name ?? p.artistId} · ${p.artist?.slug ?? ""}`
                    : p.festivalId
                      ? festivals.find((f) => f.id === p.festivalId)?.name || p.festivalId
                      : t.global}{" "}
                  · {t.channelNames[p.channel]} ·{" "}
                  {t.frequencyNames[p.frequency as (typeof frequencies)[number]] || p.frequency}
                </small>
                {p.enabled && channelProblem(p.channel) && (
                  <small>{channelProblem(p.channel)}</small>
                )}
              </span>
              <button
                onClick={() =>
                  void call("/api/notifications/preferences", "PUT", {
                    festivalId: p.festivalId,
                    artistId: p.artistId,
                    eventType: p.eventType,
                    channel: p.channel,
                    frequency: p.frequency,
                    enabled: !p.enabled,
                  })
                }
              >
                {p.enabled ? t.disabled : t.enabled}
              </button>
              <button
                onClick={() => void call("/api/notifications/preferences", "DELETE", { id: p.id })}
              >
                {t.remove}
              </button>
            </div>
          ))
        ) : (
          <p>{t.noItems}</p>
        )}
      </section>
    </section>
  );
}
