"use client";

import { useEffect, useRef, useState } from "react";
import { holdDecisionFocus } from "../lib/decision-focus";
import type { TicketOfferReview } from "../lib/domain/ticket-offer-review";
import { loadTicketOfferReview, submitTicketOfferReview } from "../lib/ticket-offer-review-client";
import { FestivalTicketOffers } from "./FestivalTicketOffers";

const copy = {
  en: {
    title: "Ticket category review",
    help:
      "Review the categories and their source evidence. " +
      "Approval publishes these categories only, not an overall ticket status.",
    helpWithResale:
      "Approval publishes these categories and the official resale link shown below, not an overall ticket status.",
    refresh: "Load latest proposal",
    pending: "Pending review — not published",
    approved: "Approved",
    rejected: "Rejected",
    approve: "Approve categories",
    approveWithResale: "Approve categories and resale link",
    reject: "Reject proposal",
    empty: "No proposal collected",
    error:
      "Could not confirm the proposal or decision. Reload before reviewing; do not assume it was saved.",
    busy: "Loading…",
    evidence: "Source evidence",
    stock: "On-sale statement",
    hash: "Exact revision",
    stale: "Observation expired or future-dated; collect a fresh proposal.",
  },
  de: {
    title: "Ticketkategorien prüfen",
    help:
      "Kategorien und Quellenbelege prüfen. " +
      "Die Freigabe veröffentlicht nur diese Kategorien, keinen allgemeinen Ticketstatus.",
    helpWithResale:
      "Die Freigabe veröffentlicht diese Kategorien und den unten gezeigten offiziellen " +
      "Weiterverkaufslink. Der allgemeine Ticketstatus bleibt unverändert.",
    refresh: "Aktuellen Vorschlag laden",
    pending: "Prüfung ausstehend — nicht veröffentlicht",
    approved: "Freigegeben",
    rejected: "Abgelehnt",
    approve: "Kategorien freigeben",
    approveWithResale: "Kategorien und Weiterverkaufslink freigeben",
    reject: "Vorschlag ablehnen",
    empty: "Kein Vorschlag erfasst",
    error:
      "Vorschlag oder Entscheidung nicht bestätigt. Vor der Prüfung neu laden; Speicherung nicht voraussetzen.",
    busy: "Laden…",
    evidence: "Quellenbeleg",
    stock: "Aussage zum Verkauf",
    hash: "Exakte Revision",
    stale: "Beobachtung abgelaufen oder in der Zukunft; neuen Vorschlag erfassen.",
  },
  ru: {
    title: "Проверка категорий билетов",
    help:
      "Проверьте категории и доказательства источника. " +
      "Одобрение публикует только эти категории, не общий статус билетов.",
    helpWithResale:
      "Одобрение публикует эти категории и указанную ниже официальную ссылку на перепродажу. Общий " +
      "статус билетов не меняется.",
    refresh: "Загрузить свежий снимок",
    pending: "Ожидает проверки — не опубликовано",
    approved: "Одобрено",
    rejected: "Отклонено",
    approve: "Одобрить категории",
    approveWithResale: "Одобрить категории и ссылку на перепродажу",
    reject: "Отклонить снимок",
    empty: "Снимок ещё не собран",
    error:
      "Не удалось подтвердить снимок или решение. Загрузите заново перед проверкой; сохранение не подтверждено.",
    busy: "Загрузка…",
    evidence: "Доказательство источника",
    stock: "Сведения о продаже",
    hash: "Точная ревизия",
    stale: "Наблюдение устарело или датировано будущим; соберите свежий снимок.",
  },
} as const;

/** Existing admin review section; API/session authorization is always authoritative. */
export function TicketOfferReviewQueue({
  editionId,
  year,
  locale,
}: {
  editionId: string;
  year: number;
  locale: keyof typeof copy;
}) {
  const t = copy[locale];
  const [snapshot, setSnapshot] = useState<TicketOfferReview | null>(null);
  const [state, setState] = useState<"idle" | "busy" | "ready" | "error">("idle");
  const active = useRef<AbortController | null>(null);
  const card = useRef<HTMLElement>(null);
  useEffect(() => () => active.current?.abort(), []);
  const run = async (decision?: "approve" | "reject") => {
    // Only this ref stops a repeated press: a disabled button would lose the keyboard focus.
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const moveFocus = holdDecisionFocus(card.current);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    setState("busy");
    try {
      if (decision) {
        if (!snapshot || snapshot.reviewState !== "pending") throw new Error("No pending revision");
        await submitTicketOfferReview(snapshot, decision, signal);
      }
      const latest = await loadTicketOfferReview(editionId, signal);
      if (latest && latest.proposal.editionYear !== year) throw new Error("Edition mismatch");
      if (!controller.signal.aborted) {
        moveFocus();
        setSnapshot(latest);
        setState("ready");
      }
    } catch {
      if (!controller.signal.aborted) {
        moveFocus();
        setSnapshot(null);
        setState("error");
      }
    } finally {
      active.current = null;
    }
  };
  const age = snapshot ? Date.now() - Date.parse(snapshot.proposal.observedAt) : 0;
  const expired = age > 86_400_000 || age < -60_000;
  const title = `${t.title} · ${year}`;
  return (
    <article className="reviewCard ticketOfferReview" ref={card} tabIndex={-1} aria-label={title}>
      <h3>{title}</h3>
      <p>{snapshot?.proposal.resale ? t.helpWithResale : t.help}</p>
      <button
        type="button"
        className="secondary"
        aria-disabled={state === "busy"}
        onClick={() => run()}
      >
        {state === "busy" ? t.busy : t.refresh}
      </button>
      <div role="status" aria-live="polite">
        {state === "error" ? t.error : state === "ready" && !snapshot ? t.empty : ""}
        {snapshot && (
          <p>
            <strong>{t[snapshot.reviewState]}</strong>
          </p>
        )}
      </div>
      {snapshot && (
        <>
          <FestivalTicketOffers value={snapshot.proposal} locale={locale} />
          <details>
            <summary>{t.evidence}</summary>
            {snapshot.proposal.offers.map((offer) => (
              <blockquote key={offer.key}>
                {offer.label}: {offer.excerpt}
                {offer.stockText && (
                  <p>
                    {t.stock}: {offer.stockText}
                  </p>
                )}
              </blockquote>
            ))}
            <p>
              {t.hash}: <code style={{ overflowWrap: "anywhere" }}>{snapshot.contentHash}</code>
            </p>
          </details>
          {expired && <p role="alert">{t.stale}</p>}
          {snapshot.reviewState === "pending" && (
            <div className="reviewActions">
              <button
                type="button"
                className="secondary"
                disabled={state !== "busy" && expired}
                aria-disabled={state === "busy"}
                onClick={() => run("reject")}
              >
                {t.reject}
              </button>
              <button
                className="primaryButton"
                type="button"
                disabled={state !== "busy" && expired}
                aria-disabled={state === "busy"}
                onClick={() => run("approve")}
              >
                {snapshot.proposal.resale ? t.approveWithResale : t.approve}
              </button>
            </div>
          )}
        </>
      )}
    </article>
  );
}
