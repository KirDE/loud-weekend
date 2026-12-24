"use client";

import { useEffect, useRef, useState, type ComponentProps, type FormEvent } from "react";
import Link from "./CatalogLink";
import { GroupTripFestival } from "./GroupTripFestival";
import { useLanguage } from "./LanguageProvider";

type Choice = "GOING" | "MAYBE" | "NOT_GOING";
type Role = "OWNER" | "VIEWER" | "VOTER";
type Summary = { id: string; title: string };
type Index = { trips: Summary[]; editions: { id: string; name: string; year: number }[] };
type Trip = Summary & {
  role: Role;
  options: (ComponentProps<typeof GroupTripFestival>["festival"] & {
    editionId: string;
    ownVote: Choice | null;
    tally: Partial<Record<Choice, number>>;
    comments: { id: string; body: string; createdAt: string; own: boolean; canRemove: boolean }[];
  })[];
  invites?: {
    id: string;
    role: Exclude<Role, "OWNER">;
    expiresAt: string;
    claimedAt: string | null;
  }[];
  audit?: { action: "CREATED" | "INVITED" | "JOINED" | "REVOKED"; createdAt: string }[];
};

const choices: readonly Choice[] = ["GOING", "MAYBE", "NOT_GOING"];
const labels = {
  en: {
    refreshFailed: "The change was saved, but the trip could not be refreshed.",
    uncertain: "The change may have been saved. Refresh and check before repeating it.",
    checked: "Check the updated trip before repeating the change.",
    retry: "Retry refresh",
    title: "Group trips",
    intro:
      "Plan with invited accounts. Group trips do not share your private plan, favorites or connected accounts.",
    back: "Personal plan",
    auth: "Sign in to create or join a group trip.",
    load: "Loading…",
    error: "Could not complete that action. Check access and try again.",
    create: "Create trip",
    name: "Trip name",
    editions: "Choose up to 12 editions",
    join: "Join trip",
    code: "Invitation code",
    open: "Open group trip",
    refresh: "Refresh trip",
    votes: "Votes",
    none: "No vote",
    GOING: "Going",
    MAYBE: "Maybe",
    NOT_GOING: "Not going",
    VIEWER: "View only",
    VOTER: "Can vote",
    OWNER: "Owner",
    invite: "Create invitation",
    role: "Invitation role",
    secret: "Copy this one-time code to share privately. It expires after seven days.",
    expiry: "Expires",
    joined: "Accepted",
    revoke: "Revoke",
    invitations: "Invitations",
    audit: "Recent activity",
    CREATED: "Trip created",
    INVITED: "Invitation created",
    JOINED: "Invitation accepted",
    REVOKED: "Access revoked",
    comments: "Comments",
    addComment: "Post comment",
    comment: "Write a comment",
    removeComment: "Remove comment",
    mine: "Your comment",
    leave: "Leave trip",
    remove: "Delete trip",
    removePrompt:
      "Delete this trip for everyone? This removes all invitations, votes and comments.",
  },
  de: {
    refreshFailed:
      "Die Änderung wurde gespeichert, aber die Reise konnte nicht aktualisiert werden.",
    uncertain:
      "Die Änderung wurde möglicherweise gespeichert. Prüfe die Reise, bevor du sie wiederholst.",
    checked: "Prüfe die aktualisierte Reise, bevor du die Änderung wiederholst.",
    retry: "Aktualisierung wiederholen",
    title: "Gruppenreisen",
    intro:
      "Plane mit eingeladenen Konten. Dein privater Plan, deine Favoriten und verbundenen Konten bleiben privat.",
    back: "Persönlicher Plan",
    auth: "Melde dich an, um eine Gruppenreise zu erstellen oder ihr beizutreten.",
    load: "Wird geladen…",
    error:
      "Die Aktion konnte nicht abgeschlossen werden. Prüfe den Zugriff und versuche es erneut.",
    create: "Reise erstellen",
    name: "Name der Reise",
    editions: "Bis zu 12 Ausgaben auswählen",
    join: "Reise beitreten",
    code: "Einladungscode",
    open: "Gruppenreise öffnen",
    refresh: "Reise aktualisieren",
    votes: "Stimmen",
    none: "Keine Stimme",
    GOING: "Dabei",
    MAYBE: "Vielleicht",
    NOT_GOING: "Nicht dabei",
    VIEWER: "Nur ansehen",
    VOTER: "Darf abstimmen",
    OWNER: "Verantwortlich",
    invite: "Einladung erstellen",
    role: "Berechtigung",
    secret: "Kopiere diesen einmaligen Code und teile ihn privat. Er läuft nach sieben Tagen ab.",
    expiry: "Läuft ab",
    joined: "Angenommen",
    revoke: "Widerrufen",
    invitations: "Einladungen",
    audit: "Letzte Aktivitäten",
    CREATED: "Reise erstellt",
    INVITED: "Einladung erstellt",
    JOINED: "Einladung angenommen",
    REVOKED: "Zugriff widerrufen",
    comments: "Kommentare",
    addComment: "Kommentar senden",
    comment: "Kommentar schreiben",
    removeComment: "Kommentar entfernen",
    mine: "Dein Kommentar",
    leave: "Reise verlassen",
    remove: "Reise löschen",
    removePrompt:
      "Diese Reise für alle löschen? Einladungen, Stimmen und Kommentare werden entfernt.",
  },
  ru: {
    refreshFailed: "Изменение сохранено, но поездку не удалось обновить.",
    uncertain: "Возможно, изменение сохранено. Обновите поездку и проверьте её перед повтором.",
    checked: "Проверьте обновлённую поездку перед повтором изменения.",
    retry: "Повторить обновление",
    title: "Групповые поездки",
    intro:
      "Планируйте с приглашёнными участниками. Личный план, избранное и подключённые аккаунты не раскрываются.",
    back: "Личный план",
    auth: "Войдите, чтобы создать поездку или присоединиться к ней.",
    load: "Загрузка…",
    error: "Не удалось выполнить действие. Проверьте доступ и повторите попытку.",
    create: "Создать поездку",
    name: "Название поездки",
    editions: "Выберите не более 12 выпусков",
    join: "Присоединиться",
    code: "Код приглашения",
    open: "Открыть поездку",
    refresh: "Обновить поездку",
    votes: "Голоса",
    none: "Без голоса",
    GOING: "Пойду",
    MAYBE: "Возможно",
    NOT_GOING: "Не пойду",
    VIEWER: "Только просмотр",
    VOTER: "Может голосовать",
    OWNER: "Владелец",
    invite: "Создать приглашение",
    role: "Роль приглашённого",
    secret: "Скопируйте одноразовый код и передайте его лично. Срок действия — семь дней.",
    expiry: "Действует до",
    joined: "Принято",
    revoke: "Отозвать",
    invitations: "Приглашения",
    audit: "Последние действия",
    CREATED: "Поездка создана",
    INVITED: "Приглашение создано",
    JOINED: "Приглашение принято",
    REVOKED: "Доступ отозван",
    comments: "Комментарии",
    addComment: "Отправить комментарий",
    comment: "Написать комментарий",
    removeComment: "Удалить комментарий",
    mine: "Ваш комментарий",
    leave: "Покинуть поездку",
    remove: "Удалить поездку",
    removePrompt: "Удалить поездку для всех? Все приглашения, голоса и комментарии будут удалены.",
  },
} as const;

async function response<T>(query = "", body?: object): Promise<T> {
  const res = await fetch("/api/group-trips/" + query, {
    signal: AbortSignal.timeout(15_000),
    cache: "no-store",
    credentials: "same-origin",
    ...(body && {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
  if (!res.ok) throw res.status;
  return res.json();
}

type Readback = { tripId?: string; reloadIndex: boolean; acknowledged: boolean };

export function GroupTrips() {
  const { language, locale } = useLanguage();
  const t = labels[language];
  const [index, setIndex] = useState<Index | null>(null);
  const [trip, setTrip] = useState<Trip | null>(null);
  const [secret, setSecret] = useState("");
  const [status, setStatus] = useState<"busy" | "auth" | "error" | "ready">("busy");
  const [readback, setReadback] = useState<Readback | null>(null);
  const [checkBeforeRepeating, setCheckBeforeRepeating] = useState(false);
  const authRevision = useRef(0);
  const busy = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const controls = useRef<HTMLFieldSetElement>(null);
  const pendingFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (status === "busy" || !pendingFocus.current) return;
    const previous = pendingFocus.current;
    pendingFocus.current = null;
    if (document.activeElement !== document.body) return;
    const destination = previous.isConnected ? previous : heading.current;
    destination?.focus();
  }, [status]);
  const date = (iso: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
      new Date(iso),
    );

  useEffect(() => {
    async function load() {
      pendingFocus.current = null;
      const revision = ++authRevision.current;
      setIndex(null);
      setTrip(null);
      setSecret("");
      setReadback(null);
      setCheckBeforeRepeating(false);
      busy.current = true;
      setStatus("busy");
      try {
        const next = await response<Index>();
        if (authRevision.current !== revision) return;
        setIndex(next);
        setStatus("ready");
      } catch (error) {
        if (authRevision.current === revision) setStatus(error === 401 ? "auth" : "error");
      } finally {
        if (authRevision.current === revision) busy.current = false;
      }
    }
    void load();
    window.addEventListener("loud-weekend-authenticated", load);
    window.addEventListener("loud-weekend-signed-out", load);
    return () => {
      ++authRevision.current;
      window.removeEventListener("loud-weekend-authenticated", load);
      window.removeEventListener("loud-weekend-signed-out", load);
    };
  }, []);

  async function perform(
    body: object | undefined,
    nextTripId: string | undefined,
    reloadIndex = false,
    retry?: Readback,
  ) {
    if (busy.current || (readback && !retry)) return;
    busy.current = true;
    const active = document.activeElement;
    pendingFocus.current =
      active instanceof HTMLElement && controls.current?.contains(active) ? active : null;
    const revision = authRevision.current;
    const current = () => authRevision.current === revision;
    setStatus("busy");
    setCheckBeforeRepeating(false);
    if (body || (!retry && nextTripId !== trip?.id)) setSecret("");
    let followup = retry ?? { tripId: nextTripId, reloadIndex, acknowledged: false };
    let reading = !body;
    try {
      if (body) {
        const result = await response<{ id?: string; secret?: string }>("", body);
        if (!current()) return;
        const kind = "kind" in body ? body.kind : undefined;
        if (
          ((kind === "create" || kind === "accept") && typeof result.id !== "string") ||
          (kind === "invite" &&
            (typeof result.secret !== "string" || !/^[\w-]{43}$/.test(result.secret)))
        ) {
          throw new Error("Mutation receipt incomplete");
        }
        followup = { ...followup, tripId: nextTripId ?? result.id, acknowledged: true };
        if (typeof result.secret === "string" && kind === "invite" && trip?.role === "OWNER") {
          setSecret(result.secret);
        }
      }
      reading = true;
      if (followup.reloadIndex) {
        const updated = await response<Index>();
        if (!current()) return;
        setIndex(updated);
      }
      const selected = followup.tripId
        ? await response<Trip>(`?trip=${encodeURIComponent(followup.tripId)}`)
        : null;
      if (!current()) return;
      setTrip(selected);
      if (selected?.role !== "OWNER") setSecret("");
      setStatus("ready");
      setReadback(null);
      setCheckBeforeRepeating(Boolean(retry && !retry.acknowledged));
    } catch (error) {
      if (!current()) return;
      if (error === 401 || error === 403 || error === 404) {
        if (error === 401 || error === 403) setIndex(null);
        setTrip(null);
        setSecret("");
        setReadback(null);
        setStatus(error === 401 ? "auth" : "error");
        return followup.acknowledged;
      }
      const uncertain = !reading && body && (typeof error !== "number" || error >= 500);
      if (retry || followup.acknowledged || uncertain) {
        setReadback(followup);
        setStatus("ready");
      } else {
        if (nextTripId !== trip?.id) setTrip(null);
        setStatus("error");
      }
    } finally {
      if (current()) busy.current = false;
    }
    return followup.acknowledged;
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void perform(
      { kind: "create", title: data.get("title"), editionIds: data.getAll("edition") },
      undefined,
      true,
    );
  }

  function join(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = event.currentTarget;
    const code = new FormData(input).get("code")?.toString().trim();
    input.reset();
    void perform({ kind: "accept", secret: code }, undefined, true);
  }

  const waiting = status === "busy" || readback !== null;
  const invitationCode =
    secret && trip?.role === "OWNER" ? (
      <label>
        {t.secret}
        <input
          aria-label={t.code}
          value={secret}
          readOnly
          onFocus={(event) => event.currentTarget.select()}
        />
      </label>
    ) : null;

  return (
    <div className="directoryPage groupTrips">
      <Link className="back" href={`/${language}/planner/`}>
        {t.back}
      </Link>
      <h1 ref={heading} tabIndex={-1}>
        {t.title}
      </h1>
      <p>{t.intro}</p>
      <p role="status">
        {status === "auth"
          ? t.auth
          : status === "error"
            ? t.error
            : status === "busy"
              ? t.load
              : readback?.acknowledged
                ? t.refreshFailed
                : readback
                  ? t.uncertain
                  : checkBeforeRepeating
                    ? t.checked
                    : ""}
      </p>
      {waiting && invitationCode}
      {readback && (
        <button
          type="button"
          disabled={status === "busy"}
          onClick={() => void perform(undefined, undefined, false, readback)}
        >
          {t.retry}
        </button>
      )}
      {index && (
        <fieldset ref={controls} disabled={waiting}>
          <label>
            {t.open}
            <select
              value={trip?.id ?? ""}
              onChange={({ target }) => void perform(undefined, target.value || undefined)}
            >
              <option value="">—</option>
              {index.trips.map(({ id, title }) => (
                <option key={id} value={id}>
                  {title}
                </option>
              ))}
            </select>
          </label>
          {trip && (
            <section key={trip.id} aria-label={trip.title}>
              <h2>{trip.title}</h2>
              <p>{t[trip.role]}</p>
              <button type="button" onClick={() => void perform(undefined, trip.id)}>
                {t.refresh}
              </button>
              <ul className="groupTripOptions">
                {trip.options.map((option) => (
                  <li key={option.editionId}>
                    <GroupTripFestival festival={option} />
                    {trip.role !== "VIEWER" && (
                      <label>
                        {t.votes}
                        <select
                          aria-label={`${t.votes}: ${option.name} ${option.year}`}
                          value={option.ownVote ?? ""}
                          onChange={({ target }) =>
                            void perform(
                              {
                                kind: "vote",
                                tripId: trip.id,
                                editionId: option.editionId,
                                choice: target.value || null,
                              },
                              trip.id,
                            )
                          }
                        >
                          <option value="">{t.none}</option>
                          {choices.map((choice) => (
                            <option key={choice} value={choice}>
                              {t[choice]}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <p>
                      {choices
                        .map((choice) => `${t[choice]}: ${option.tally[choice] ?? 0}`)
                        .join(" · ")}
                    </p>
                    <details>
                      <summary>
                        {t.comments} ({option.comments.length})
                      </summary>
                      <ul>
                        {option.comments.map((comment) => (
                          <li key={comment.id}>
                            <p className="groupTripComment">{comment.body}</p>
                            <time dateTime={comment.createdAt}>{date(comment.createdAt)}</time>
                            {comment.own && <> · {t.mine}</>}{" "}
                            {comment.canRemove && (
                              <button
                                type="button"
                                onClick={() =>
                                  void perform(
                                    {
                                      kind: "remove-comment",
                                      tripId: trip.id,
                                      commentId: comment.id,
                                    },
                                    trip.id,
                                  )
                                }
                              >
                                {t.removeComment}
                              </button>
                            )}
                          </li>
                        ))}
                      </ul>
                      {trip.role !== "VIEWER" && (
                        <form
                          onSubmit={async (event) => {
                            event.preventDefault();
                            const form = event.currentTarget;
                            const body = new FormData(form).get("comment");
                            if (
                              await perform(
                                {
                                  kind: "comment",
                                  tripId: trip.id,
                                  editionId: option.editionId,
                                  body,
                                },
                                trip.id,
                              )
                            )
                              form.reset();
                          }}
                        >
                          <label>
                            {t.comment}
                            <textarea name="comment" maxLength={500} required rows={3} />
                          </label>
                          <button type="submit">{t.addComment}</button>
                        </form>
                      )}
                    </details>
                  </li>
                ))}
              </ul>
              {trip.role === "OWNER" ? (
                <>
                  <h3>{t.invitations}</h3>
                  <form
                    onSubmit={(event) => {
                      event.preventDefault();
                      void perform(
                        {
                          kind: "invite",
                          tripId: trip.id,
                          role: new FormData(event.currentTarget).get("role"),
                        },
                        trip.id,
                      );
                    }}
                  >
                    <label>
                      {t.role}
                      <select name="role" aria-label={t.role}>
                        <option value="VOTER">{t.VOTER}</option>
                        <option value="VIEWER">{t.VIEWER}</option>
                      </select>
                    </label>
                    <button type="submit">{t.invite}</button>
                  </form>
                  {!waiting && invitationCode}
                  <ul>
                    {trip.invites?.map((invite) => (
                      <li key={invite.id}>
                        {t[invite.role]} ·{" "}
                        {invite.claimedAt ? t.joined : `${t.expiry}: ${date(invite.expiresAt)}`}{" "}
                        <button
                          type="button"
                          onClick={() =>
                            void perform(
                              { kind: "revoke", tripId: trip.id, inviteId: invite.id },
                              trip.id,
                            )
                          }
                        >
                          {t.revoke}
                        </button>
                      </li>
                    ))}
                  </ul>
                  <details>
                    <summary>{t.audit}</summary>
                    <ul>
                      {trip.audit?.map((event, i) => (
                        <li key={i}>
                          {date(event.createdAt)} · {t[event.action]}
                        </li>
                      ))}
                    </ul>
                  </details>
                  <button
                    type="button"
                    onClick={() => {
                      if (window.confirm(t.removePrompt))
                        void perform({ kind: "delete", tripId: trip.id }, undefined, true);
                    }}
                  >
                    {t.remove}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => void perform({ kind: "leave", tripId: trip.id }, undefined, true)}
                >
                  {t.leave}
                </button>
              )}
            </section>
          )}
          <form onSubmit={join}>
            <label>
              {t.code}
              <input name="code" maxLength={43} required autoComplete="off" />
            </label>
            <button type="submit">{t.join}</button>
          </form>
          <form onSubmit={create}>
            <label>
              {t.name}
              <input name="title" maxLength={80} required />
            </label>
            <label>
              {t.editions}
              <select
                name="edition"
                aria-label={t.editions}
                size={Math.min(6, index.editions.length || 1)}
                multiple
                required
              >
                {index.editions.map(({ id, name, year }) => (
                  <option key={id} value={id}>
                    {name} {year}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit">{t.create}</button>
          </form>
        </fieldset>
      )}
    </div>
  );
}
