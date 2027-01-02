"use client";

import { TicketOfferReviewQueue } from "./TicketOfferReviewQueue";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { correctionQueueLabel } from "./CorrectionQueue";

import { AdminBiographyReview } from "./AdminBiographyReview";
import { AdminLineupPages } from "./AdminLineupPages";
import { AdminMissingActs } from "./AdminMissingActs";
import { AdminMissingFacts } from "./AdminMissingFacts";
import { AdminPlaylistGaps } from "./AdminPlaylistGaps";
import { AdminSocialLinkReview } from "./AdminSocialLinkReview";
import { AdminSourceList } from "./AdminSourceList";
import { startTransition, useEffect, useMemo, useOptimistic, useRef, useState } from "react";
import type { Festival } from "@/lib/domain/festival";
import type { AuditEntry, ParserRun, ReviewChange } from "@/lib/admin";
import type { PlaylistGap } from "@/lib/catalog/playlist-gaps";
import {
  adminQueueHref,
  type AdminChangeView,
  type AdminQueuePage,
  type AdminQueueQuery,
} from "@/lib/admin-queue";
import { holdDecisionFocus } from "@/lib/decision-focus";
import type { LineupPageDiagnostics } from "@/lib/ingestion/lineup-pages";
import type { MissingActDiagnostics } from "@/lib/ingestion/missing-acts";
import type { MissingFactDiagnostics } from "@/lib/ingestion/missing-facts";
import type { SourceHealth } from "@/lib/ingestion/source-detail";
import {
  AdminFestivalActs,
  AdminFestivalLink,
  AdminFestivalPlace,
  AdminRemovedActs,
} from "./AdminFestivalFields";
import { AdminFestivalSearch } from "./AdminFestivalSearch";
import { AdminQueuePager } from "./AdminQueuePager";
import { FestivalSuggestion } from "./FestivalSuggestion";
import type { NewFestivalDraft } from "./SubmissionNewFestival";
import type { FollowOnDraft } from "./SubmissionFollowOnEdition";
import { SubmissionEditionLink } from "./SubmissionEditionLink";
import type { LastFestivalSearch } from "@/lib/festival-suggestions/last-search";
import type { FestivalSuggestion as Suggestion } from "@/lib/festival-suggestions/suggestion";
import type { SubmissionEditionLink as LinkedEdition } from "@/lib/submission-edition-link";
import { LanguagePicker } from "./LanguagePicker";
import { useLanguage, type AdminTranslationKey } from "./LanguageProvider";

import { LifecycleReviewQueue } from "./LifecycleReviewQueue";

/** Approving one of these fields alerts festival followers; see lib/catalog/admin-change-alerts.ts. */
const alertFields = ["startDate", "endDate", "ticketStatus", "headliners", "lineup"];

type Section = "content" | "review" | "submissions" | "assets" | "diagnostics" | "audit";
type Submission = {
  reference: string;
  name: string;
  year: number;
  officialUrl: string;
  notes: string | null;
  status: "pending" | "approved" | "rejected";
  submittedAt: string;
  editionLink?: LinkedEdition | null;
  followOnDraft?: FollowOnDraft;
  newFestivalDraft?: NewFestivalDraft;
  suggestion?: Suggestion | null;
  audit: { action: string; at: string }[];
};
type Notice = { key: AdminTranslationKey; values?: Record<string, string | number> };

function failureKey(status: number, fallback: AdminTranslationKey): AdminTranslationKey {
  if ([401, 403].includes(status)) return "accessDenied";
  if ([400, 422].includes(status)) return "invalidRequest";
  return fallback;
}

type EditableArtist = {
  slug: string;
  name: string;
  officialUrl?: string;
  biography?: string;
  verifiedOfficialSite: boolean;
  siteCandidates: string[];
  socialCandidates: string[];
};
type Operator = { email: string; role: "USER" | "EDITOR" | "ADMIN" };

export function AdminConsole({
  initialSection = "review",
  festivals,
  artists,
  initialChanges,
  parserRuns,
  auditEntries,
  submissions: initialSubmissions,
  queueQuery,
  queues,
  editionOptions = [],
  sourceHealth = [],
  lineupPages,
  playlistGaps = [],
  missingFacts = [],
  missingActs = [],
  festivalSearch,
  lifecycleTargets = [],
  ticketOfferEditions = [],
}: {
  initialSection?: Section;
  lifecycleTargets?: {
    id: string;
    year: number;
    festival: { slug: string; officialUrl: string };
  }[];
  ticketOfferEditions?: { id: string; year: number }[];
  festivals: Festival[];
  artists: EditableArtist[];
  initialChanges: ReviewChange[];
  parserRuns: (ParserRun & { id: string })[];
  auditEntries: AuditEntry[];
  submissions: Submission[];
  queueQuery: AdminQueueQuery;
  queues: { changes: AdminQueuePage; submissions: AdminQueuePage };
  editionOptions?: { slug: string; name: string; year: number; current: boolean }[];
  sourceHealth?: SourceHealth[];
  lineupPages?: LineupPageDiagnostics;
  playlistGaps?: PlaylistGap[];
  missingFacts?: MissingFactDiagnostics;
  missingActs?: MissingActDiagnostics;
  festivalSearch?: LastFestivalSearch | null;
}) {
  const [section, setSection] = useState<Section>(initialSection);
  const [selectedSlug, setSelectedSlug] = useState(festivals[0]?.slug ?? "");
  const selected = festivals.find((item) => item.slug === selectedSlug) ?? festivals[0];
  const router = useRouter();
  const [decisions, setDecisions] = useState<Record<string, ReviewChange["status"]>>({});
  const [corrections, setCorrections] = useState<Record<string, boolean>>({});
  const changes = initialChanges.map((change) => {
    const status = decisions[change.id];
    return change.status === "pending" && status
      ? { ...change, status, conflict: status === "conflict" }
      : change;
  });
  // The server refuses a second decision, so an item ignores further presses until its answer.
  const [deciding, setDeciding] = useState<Record<string, boolean>>({});
  const markDeciding = (id: string, running: boolean) =>
    setDeciding((items) => ({ ...items, [id]: running }));
  const [changeView, setChangeView] = useOptimistic(queueQuery.view);
  const [submissionEdits, setSubmissionEdits] = useState<Record<string, Partial<Submission>>>({});
  const submissions = initialSubmissions.map((item) => ({
    ...item,
    ...submissionEdits[item.reference],
  }));
  const editSubmission = (reference: string, edit: Partial<Submission>) =>
    setSubmissionEdits((items) => ({ ...items, [reference]: { ...items[reference], ...edit } }));
  const main = useRef<HTMLElement>(null);
  const [notice, showNotice] = useState<(Notice & { id: number }) | null>(null);
  // Screen readers skip a repeated message unless it comes as a new element.
  const setNotice = (next: Notice | null) =>
    showNotice((shown) => next && { ...next, id: (shown?.id ?? 0) + 1 });
  const [refreshing, setRefreshing] = useState(false);
  const [artistQuery, setArtistQuery] = useState("");
  const [selectedArtistSlug, setSelectedArtistSlug] = useState("");
  const selectedArtist = artists.find(({ slug }) => slug === selectedArtistSlug);
  const [artistDraft, setArtistDraft] = useState<Record<string, string>>({});
  const [festivalDraft, setFestivalDraft] = useState<Record<string, string>>({});
  const [assetDraft, setAssetDraft] = useState<Record<string, string>>({});
  const [operator, setOperator] = useState<Operator | null>(null);
  const [playlistProvider, setPlaylistProvider] = useState<"spotify" | "youtube_music">("spotify");
  const [playlistDraft, setPlaylistDraft] = useState<string | undefined>();
  const reviewedPlaylistUrl = selected?.reviewedPlaylistLinks?.[playlistProvider];
  const [openLog, setOpenLog] = useState<string | null>(null);
  const { language, ta } = useLanguage();
  const matchingArtists = useMemo(
    () =>
      artists
        .filter(({ name }) => name.toLowerCase().includes(artistQuery.toLowerCase()))
        .slice(0, 12),
    [artists, artistQuery],
  );
  useEffect(() => {
    fetch("/api/auth/me", { headers: { accept: "application/json" } })
      .then((response) => (response.ok ? response.json() : null))
      .then((body) => {
        const user = body?.user;
        if (user && (user.role === "ADMIN" || user.role === "EDITOR" || user.role === "USER"))
          setOperator({ email: user.email, role: user.role });
      })
      .catch(() => undefined);
  }, []);

  // Both editor sections share the selection, and an unsaved edit belongs to one festival.
  const selectFestival = (slug: string) => {
    setSelectedSlug(slug);
    setFestivalDraft({});
    setAssetDraft({});
    setPlaylistDraft(undefined);
  };

  const decide = async (id: string, status: "approved" | "rejected") => {
    if (deciding[id]) return;
    markDeciding(id, true);
    const moveFocus = holdDecisionFocus(main.current);
    try {
      const response = await fetch(`/api/admin/changes/${id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          decision: status === "approved" ? "approve" : "reject",
          correction: corrections[id],
        }),
      });
      if (response.status === 409) {
        const body = await response.json();
        if (body?.status === "CONFLICT") {
          moveFocus();
          setDecisions((items) => ({ ...items, [id]: "conflict" }));
          return setNotice({ key: "conflict" });
        }
        if (body?.code === "pause_proposal_conflict") return setNotice({ key: "addressOfPause" });
        if (body?.code === "other_date_first") return setNotice({ key: "otherDateFirst" });
      }
      if (!response.ok) return setNotice({ key: failureKey(response.status, "decisionFailed") });
      moveFocus();
      setDecisions((items) => ({ ...items, [id]: status }));
      setNotice({ key: "decisionNotice" });
    } catch {
      setNotice({ key: "decisionFailed" });
    } finally {
      markDeciding(id, false);
    }
  };

  const decideSubmission = async (reference: string, status: "approved" | "rejected") => {
    if (deciding[reference]) return;
    markDeciding(reference, true);
    const moveFocus = holdDecisionFocus(main.current);
    try {
      const response = await fetch(`/api/admin/submissions/${reference}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: status === "approved" ? "approve" : "reject" }),
      });
      if (!response.ok) return setNotice({ key: failureKey(response.status, "submissionFailed") });
      moveFocus();
      editSubmission(reference, { status });
      setNotice({ key: "decisionNotice" });
    } catch {
      setNotice({ key: "submissionFailed" });
    } finally {
      markDeciding(reference, false);
    }
  };

  const refresh = async () => {
    if (!selected) return;
    setRefreshing(true);
    setNotice(null);
    try {
      const query = selected.editionYear ? `?year=${selected.editionYear}` : "";
      const response = await fetch(`/api/admin/refresh/${selected.slug}${query}`, {
        method: "POST",
      });
      // Deferred and failed runs can also append a diagnostic record.
      if (response.ok || response.status === 409 || response.status === 502) router.refresh();
      if (!response.ok) return setNotice({ key: failureKey(response.status, "refreshFailed") });
      const body = await response.json();
      setNotice({
        key: body.status === "PARTIAL" ? "refreshWarning" : "refreshResult",
        values: { festival: selected.name },
      });
    } catch {
      setNotice({ key: "refreshFailed" });
    } finally {
      setRefreshing(false);
    }
  };

  const save = async (
    resourceKind: "festival" | "artist" | "link" | "asset" | "playlist",
    resourceKey: string,
    values: Record<string, unknown>,
  ) => {
    let baseRevision: number;
    try {
      const resource = new URLSearchParams({ resourceKind, resourceKey });
      const response = await fetch(`/api/admin?${resource}`);
      if (!response.ok)
        return setNotice({ key: failureKey(response.status, "revisionLoadFailed") });
      baseRevision = (await response.json()).revision;
    } catch {
      return setNotice({ key: "revisionLoadFailed" });
    }

    try {
      const response = await fetch("/api/admin", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ resourceKind, resourceKey, baseRevision, values }),
      });
      if (response.status === 409 && (await response.json()).code === "pause_proposal_conflict")
        return setNotice({ key: "addressOfPause" });
      if (!response.ok) return setNotice({ key: failureKey(response.status, "draftSaveFailed") });
      const body = await response.json();
      setNotice({ key: "draftRevisionSaved", values: { revision: body.revision } });
    } catch {
      setNotice({ key: "draftSaveFailed" });
    }
  };

  const showChanges = (view: AdminChangeView) =>
    startTransition(() => {
      setChangeView(view);
      router.replace(adminQueueHref({ ...queueQuery, view, changes: 0 }), { scroll: false });
    });

  // The server counts every waiting row; decisions made on this page are not in that count yet.
  const waiting = (item: { status: string }) => item.status === "pending";
  const decidedChanges = initialChanges.filter(waiting).length - changes.filter(waiting).length;
  const decidedSubmissions =
    initialSubmissions.filter(waiting).length - submissions.filter(waiting).length;
  const pending = queues.changes.pending - decidedChanges;
  const pendingSubmissions = queues.submissions.pending - decidedSubmissions;
  return (
    <div className="adminShell">
      <nav className="adminNav" aria-label={ta("navigation")}>
        <div>
          <div className="eyebrow">Loud Weekend</div>
          <h1>{ta("console")}</h1>
          <p>{ta("subtitle")}</p>
        </div>
        {(["review", "submissions", "content", "assets", "diagnostics", "audit"] as Section[]).map(
          (id) => (
            <button
              type="button"
              key={id}
              className={section === id ? "active" : ""}
              aria-current={section === id ? "page" : undefined}
              onClick={() => setSection(id)}
            >
              {ta(id)}
              {id === "review" && <b aria-label={`${pending} ${ta("pendingCount")}`}>{pending}</b>}
              {id === "submissions" && <b>{pendingSubmissions}</b>}
            </button>
          ),
        )}
        <LanguagePicker className="adminLanguage" />
        <Link href="/admin/corrections/">{correctionQueueLabel[language]}</Link>
        <a href="/">← {ta("publicSite")}</a>
      </nav>
      <section className="adminMain" ref={main}>
        <header className="adminHeader">
          <div>
            <div className="eyebrow">{ta("operations")}</div>
            <h2 tabIndex={-1}>
              {section === "review"
                ? ta("detectedChanges")
                : section === "content"
                  ? ta("contentEditor")
                  : ta(section)}
            </h2>
          </div>
          {operator && (
            <span className="adminRole">
              <strong>
                {ta(
                  operator.role === "ADMIN"
                    ? "roleAdmin"
                    : operator.role === "EDITOR"
                      ? "roleEditor"
                      : "roleUser",
                )}
              </strong>
              <small>{operator.email}</small>
            </span>
          )}
        </header>
        <div role="status" aria-live="polite">
          {notice && (
            <div className="adminNotice" key={notice.id}>
              {ta(notice.key, notice.values)}
              <button
                onClick={() => {
                  main.current?.querySelector("h2")?.focus();
                  setNotice(null);
                }}
                aria-label={ta("dismiss")}
              >
                ×
              </button>
            </div>
          )}
        </div>

        {section === "review" && (
          <div className="reviewList">
            {lifecycleTargets.map((target) => (
              <LifecycleReviewQueue
                key={target.id}
                editionId={target.id}
                year={target.year}
                festivalSlug={target.festival.slug}
                sourceUrl={target.festival.officialUrl}
                locale={language}
              />
            ))}
            {ticketOfferEditions.map((edition) => (
              <TicketOfferReviewQueue
                key={edition.id}
                editionId={edition.id}
                year={edition.year}
                locale={language}
              />
            ))}
            <div className="adminToolbar">
              <p>{ta("reviewHelp")}</p>
              <select
                aria-label={ta("filter")}
                value={changeView}
                onChange={(event) => showChanges(event.target.value as AdminChangeView)}
              >
                <option value="pending">{ta("allPending")}</option>
                <option value="conflicts">{ta("conflicts")}</option>
                <option value="reviewed">{ta("reviewedChanges")}</option>
              </select>
            </div>
            <AdminQueuePager
              label={ta("review")}
              page={queues.changes}
              rows={changes.length}
              decided={decidedChanges}
              href={(start) => adminQueueHref({ ...queueQuery, changes: start })}
            />
            {!changes.length && <p>{ta("noChanges")}</p>}
            {changes.map((change) => (
              <article
                className={`reviewCard ${change.status}`}
                key={change.id}
                tabIndex={-1}
                aria-label={`${change.festival} · ${change.field}`}
              >
                <div className="reviewMeta">
                  <span className={change.conflict ? "risk" : "safe"}>
                    {change.conflict ? ta("conflict") : `${change.confidence}% ${ta("confidence")}`}
                  </span>
                  <small>
                    {change.id} · {change.source}
                  </small>
                </div>
                <h3>
                  {change.festival} <span>· {change.field}</span>
                </h3>
                <div className="diff">
                  <div>
                    <small>{ta("current")}</small>
                    <p>{change.current}</p>
                  </div>
                  <div>
                    <small>{ta("detected")}</small>
                    <p>{change.detected}</p>
                  </div>
                </div>
                {change.removal && <AdminRemovedActs {...change.removal} />}
                {change.field === "coordinates" &&
                  change.detected !== "null" &&
                  change.status === "pending" && <p>{ta("coordinatesReview")}</p>}
                {change.status === "pending" ? (
                  <div className="reviewActions">
                    {alertFields.includes(change.field) && (
                      <label>
                        <input
                          type="checkbox"
                          checked={corrections[change.id] ?? false}
                          onChange={(event) =>
                            setCorrections((v) => ({ ...v, [change.id]: event.target.checked }))
                          }
                        />{" "}
                        {ta("correctionMark")}
                      </label>
                    )}
                    <button
                      className="secondary"
                      aria-disabled={deciding[change.id]}
                      onClick={() => decide(change.id, "rejected")}
                    >
                      {ta("reject")}
                    </button>
                    <button
                      className="primaryButton"
                      aria-disabled={deciding[change.id]}
                      onClick={() => decide(change.id, "approved")}
                    >
                      {ta("approve")}
                    </button>
                  </div>
                ) : (
                  <strong className="decision">{ta(change.status)}</strong>
                )}
              </article>
            ))}
          </div>
        )}

        {section === "submissions" && (
          <div className="reviewList">
            <AdminQueuePager
              label={ta("submissions")}
              page={queues.submissions}
              rows={submissions.length}
              decided={decidedSubmissions}
              href={(start) => adminQueueHref({ ...queueQuery, submissions: start })}
            />
            {festivalSearch && <AdminFestivalSearch search={festivalSearch} />}
            {!submissions.length && <p>{ta("noSubmissions")}</p>}
            {submissions.map((item) => (
              <article
                className={`reviewCard ${item.status}`}
                key={item.reference}
                tabIndex={-1}
                aria-label={`${item.name} · ${item.year}`}
              >
                <div className="reviewMeta">
                  <span className={item.status === "pending" ? "risk" : "safe"}>
                    {ta(item.status)}
                  </span>
                  <small>
                    {item.reference} · {item.submittedAt}
                  </small>
                </div>
                <h3>
                  {item.name} <span>· {item.year}</span>
                </h3>
                <p>
                  <a href={item.officialUrl} rel="noreferrer" target="_blank">
                    {item.officialUrl}
                  </a>
                </p>
                {item.suggestion ? (
                  <FestivalSuggestion
                    suggestion={item.suggestion}
                    pending={item.status === "pending"}
                  />
                ) : (
                  <p>{item.notes || ta("noNotes")}</p>
                )}
                {item.audit.length > 0 && (
                  <p>
                    {ta("submissionHistory")}:{" "}
                    {item.audit.map((entry) => `${entry.action} ${entry.at}`).join(" · ")}
                  </p>
                )}
                {item.status === "pending" && (
                  <div className="reviewActions">
                    <button
                      className="secondary"
                      aria-disabled={deciding[item.reference]}
                      onClick={() => decideSubmission(item.reference, "rejected")}
                    >
                      {ta("reject")}
                    </button>
                    <button
                      className="primaryButton"
                      aria-disabled={deciding[item.reference]}
                      onClick={() => decideSubmission(item.reference, "approved")}
                    >
                      {ta("approveSubmission")}
                    </button>
                  </div>
                )}
                {item.status === "approved" && (
                  <SubmissionEditionLink
                    reference={item.reference}
                    year={item.year}
                    editions={editionOptions}
                    currentEditions={editionOptions.filter((entry) => entry.current)}
                    draft={item.followOnDraft}
                    onDraft={(followOnDraft) => editSubmission(item.reference, { followOnDraft })}
                    link={item.editionLink}
                    suggestion={item.suggestion}
                    newFestivalDraft={item.newFestivalDraft}
                    onNewFestivalDraft={(newFestivalDraft) =>
                      editSubmission(item.reference, { newFestivalDraft })
                    }
                    onLinked={(editionLink) => editSubmission(item.reference, { editionLink })}
                  />
                )}
              </article>
            ))}
          </div>
        )}

        {(section === "content" || section === "assets") && !selected && <p>{ta("noFestivals")}</p>}

        {section === "content" && selected && (
          <div className="editorGrid">
            <div className="adminPanel">
              {selected.sourceDeprecated && (
                <p className="risk">
                  {ta("deprecated")} · {selected.sourceDeprecatedAt} · {ta("diagnostics")}
                </p>
              )}
              <label>
                {ta("festival")}
                <select
                  value={selectedSlug}
                  onChange={(event) => selectFestival(event.target.value)}
                >
                  {festivals.map((item) => (
                    <option value={item.slug} key={item.slug}>
                      {item.name}
                      {item.sourceDeprecated ? ` · ${ta("deprecated")}` : ""}
                    </option>
                  ))}
                </select>
              </label>
              <div className="fieldPair">
                <label>
                  {ta("name")}
                  <input
                    value={festivalDraft.name ?? selected.name}
                    onChange={(e) => setFestivalDraft((v) => ({ ...v, name: e.target.value }))}
                  />
                </label>
                <label>
                  {ta("status")}
                  <select
                    value={festivalDraft.status ?? selected.status}
                    onChange={(e) => setFestivalDraft((v) => ({ ...v, status: e.target.value }))}
                  >
                    {(["confirmed", "partial", "tba"] as const).map((status) => (
                      <option value={status} key={status}>
                        {ta(status)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <AdminFestivalPlace
                festival={selected}
                draft={festivalDraft}
                onEdit={(values) => setFestivalDraft((v) => ({ ...v, ...values }))}
              />
              <div className="fieldPair">
                <label>
                  {ta("startDate")}
                  <input
                    type="date"
                    value={festivalDraft.startDate ?? selected.startDate ?? ""}
                    onChange={(e) => setFestivalDraft((v) => ({ ...v, startDate: e.target.value }))}
                  />
                </label>
                <label>
                  {ta("endDate")}
                  <input
                    type="date"
                    value={festivalDraft.endDate ?? selected.endDate ?? ""}
                    onChange={(e) => setFestivalDraft((v) => ({ ...v, endDate: e.target.value }))}
                  />
                </label>
              </div>
              <AdminFestivalActs
                festival={selected}
                draft={festivalDraft}
                onEdit={(values) => setFestivalDraft((v) => ({ ...v, ...values }))}
              />
              <button
                disabled={!Object.keys(festivalDraft).length}
                onClick={() => save("festival", selected.slug, festivalDraft)}
              >
                {ta("saveFestival")}
              </button>
            </div>
            <div>
              {operator?.role === "ADMIN" && (
                <div className="adminPanel">
                  <h3>{ta("manualRefresh")}</h3>
                  <p>{ta("refreshHelp")}</p>
                  <button onClick={refresh} disabled={refreshing}>
                    {refreshing
                      ? ta("refreshing")
                      : ta("refreshFestivalAction", { festival: selected.name })}
                  </button>
                </div>
              )}
              <div className="adminPanel">
                <h3>{ta("artistEditor")}</h3>
                <input
                  aria-label={ta("findArtist")}
                  placeholder={ta("findArtist")}
                  value={artistQuery}
                  onChange={(event) => setArtistQuery(event.target.value)}
                />
                {!artists.length && <p>{ta("noArtistsFound")}</p>}
                <ul className="artistAdminList">
                  {matchingArtists.map((artist) => (
                    <li key={artist.slug}>
                      <span>{artist.name}</span>
                      <button
                        className="textButton"
                        onClick={() => {
                          setSelectedArtistSlug(artist.slug);
                          setArtistDraft({});
                        }}
                      >
                        {ta("edit")}
                      </button>
                    </li>
                  ))}
                </ul>
                {selectedArtist && (
                  <div key={selectedArtist.slug}>
                    <strong>{selectedArtist.name}</strong>
                    <label>
                      {ta("canonicalName")}
                      <input
                        value={artistDraft.canonicalName ?? selectedArtist.name}
                        onChange={(event) =>
                          setArtistDraft((value) => ({
                            ...value,
                            canonicalName: event.target.value,
                          }))
                        }
                      />
                    </label>
                    <label>
                      {ta("officialUrl")}
                      <input
                        type="url"
                        value={artistDraft.officialUrl ?? selectedArtist.officialUrl ?? ""}
                        placeholder="https://…"
                        list="artist-site-candidates"
                        onChange={(event) =>
                          setArtistDraft((value) => ({ ...value, officialUrl: event.target.value }))
                        }
                      />
                      <datalist id="artist-site-candidates">
                        {selectedArtist.siteCandidates.map((url) => (
                          <option value={url} key={url} />
                        ))}
                      </datalist>
                    </label>
                    <button
                      disabled={!Object.keys(artistDraft).length}
                      onClick={() => save("artist", selectedArtist.slug, artistDraft)}
                    >
                      {ta("saveArtist")}
                    </button>
                    {selectedArtist.verifiedOfficialSite && (
                      <AdminBiographyReview
                        biography={selectedArtist.biography}
                        onSave={(proof) =>
                          save("artist", selectedArtist.slug, { biography: proof })
                        }
                      />
                    )}
                    {selectedArtist.socialCandidates.length > 0 && (
                      <AdminSocialLinkReview
                        key={selectedArtist.slug}
                        candidates={selectedArtist.socialCandidates}
                        onSave={(proof) =>
                          save("artist", selectedArtist.slug, { socialProfile: proof })
                        }
                      />
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {section === "assets" && selected && (
          <div className="editorGrid">
            <div className="adminPanel">
              {selected.sourceDeprecated && (
                <p className="risk">
                  {ta("deprecated")} · {selected.sourceDeprecatedAt} · {ta("diagnostics")}
                </p>
              )}
              <label>
                {ta("festival")}
                <select
                  value={selectedSlug}
                  onChange={(event) => selectFestival(event.target.value)}
                >
                  {festivals.map((item) => (
                    <option value={item.slug} key={item.slug}>
                      {item.name}
                      {item.sourceDeprecated ? ` · ${ta("deprecated")}` : ""}
                    </option>
                  ))}
                </select>
              </label>
              {(
                [
                  ["officialUrl", selected.officialUrl],
                  ["ticketsUrl", selected.ticketsUrl],
                  ["setlistUrl", selected.setlistUrl],
                ] as const
              ).map(([field, value]) => (
                <AdminFestivalLink
                  key={field}
                  field={field}
                  value={assetDraft[field] ?? value ?? ""}
                  onChange={(link) => setAssetDraft((v) => ({ ...v, [field]: link }))}
                />
              ))}
              <button
                disabled={!Object.keys(assetDraft).some((field) => field !== "logoAssetHash")}
                onClick={() =>
                  save(
                    "link",
                    selected.slug,
                    Object.fromEntries(
                      Object.entries(assetDraft).filter(([field]) => field !== "logoAssetHash"),
                    ),
                  )
                }
              >
                {ta("saveLinks")}
              </button>
              <label>
                {ta("reviewedLogoHash")}
                <input
                  key={selected.slug}
                  value={assetDraft.logoAssetHash ?? ""}
                  onChange={(event) =>
                    setAssetDraft((value) => ({ ...value, logoAssetHash: event.target.value }))
                  }
                />
              </label>
              <button
                disabled={!/^[a-f0-9]{64}$/.test(assetDraft.logoAssetHash ?? "")}
                onClick={() =>
                  save("asset", selected.slug, { logoAssetHash: assetDraft.logoAssetHash })
                }
              >
                {ta("saveLogoDraft")}
              </button>
            </div>
            <div>
              <div className="adminPanel">
                <h3>{ta("playlistEditor")}</h3>
                <p>{ta("playlistPublicationReview")}</p>
                <label>
                  {ta("platform")}
                  <select
                    value={playlistProvider}
                    onChange={(event) => {
                      setPlaylistProvider(
                        event.target.value === "youtube_music" ? "youtube_music" : "spotify",
                      );
                      setPlaylistDraft(undefined);
                    }}
                  >
                    <option value="spotify">Spotify</option>
                    <option value="youtube_music">YouTube Music</option>
                  </select>
                </label>
                <label>
                  {ta("playlistAddress")}
                  <input
                    type="url"
                    value={playlistDraft ?? reviewedPlaylistUrl ?? ""}
                    onChange={(event) => setPlaylistDraft(event.target.value)}
                  />
                </label>
                <button
                  disabled={!selected.editionYear || !playlistDraft?.trim()}
                  onClick={() =>
                    save(
                      "playlist",
                      `${selected.slug}:${selected.editionYear}:${playlistProvider}`,
                      { url: playlistDraft?.trim() ?? null },
                    )
                  }
                >
                  {ta("savePlaylist")}
                </button>
                {reviewedPlaylistUrl && selected.editionYear && (
                  <button
                    onClick={() =>
                      save(
                        "playlist",
                        `${selected.slug}:${selected.editionYear}:${playlistProvider}`,
                        { url: null },
                      )
                    }
                  >
                    {ta("removeReviewedPlaylist")}
                  </button>
                )}
              </div>
              <div className="adminPanel assetPreview">
                <h3>{ta("validation")}</h3>
                <p>{ta("assetReviewHelp")}</p>
              </div>
            </div>
          </div>
        )}

        {section === "diagnostics" && (
          <div className="diagnosticGrid">
            {!playlistGaps.length && !sourceHealth.length && !parserRuns.length && (
              <p>{ta("noDiagnostics")}</p>
            )}
            {sourceHealth.length > 0 && <AdminSourceList sources={sourceHealth} />}
            <AdminMissingFacts editions={missingFacts} />
            <AdminMissingActs editions={missingActs} />
            {lineupPages && <AdminLineupPages {...lineupPages} />}
            <AdminPlaylistGaps gaps={playlistGaps} />
            {parserRuns.map((run) => {
              const logId = `parser-log-${run.id}`;
              return (
                <article className="adminPanel" key={logId}>
                  <div className="reviewMeta">
                    <span className={run.status === "healthy" ? "safe" : "risk"}>
                      {ta(run.status)}
                    </span>
                    <small>{run.lastRun}</small>
                  </div>
                  <h3>{run.festival}</h3>
                  {run.message && (
                    <p>
                      {ta("parserOutput")}: {run.message}
                    </p>
                  )}
                  <dl>
                    <div>
                      <dt>{ta("adapter")}</dt>
                      <dd>{run.source}</dd>
                    </div>
                    <div>
                      <dt>{ta("duration")}</dt>
                      <dd>{run.durationMs} ms</dd>
                    </div>
                    <div>
                      <dt>{ta("records")}</dt>
                      <dd>{run.extracted}</dd>
                    </div>
                  </dl>
                  <button
                    className="secondary"
                    aria-expanded={openLog === logId}
                    aria-controls={logId}
                    onClick={() => setOpenLog((value) => (value === logId ? null : logId))}
                  >
                    {ta("viewLog")}
                  </button>
                  {openLog === logId && (
                    <pre
                      id={logId}
                      tabIndex={0}
                      aria-label={ta("parserLog", { festival: run.festival })}
                    >
                      {JSON.stringify(run.log, null, 2)}
                    </pre>
                  )}
                </article>
              );
            })}
          </div>
        )}

        {section === "audit" && (
          <div className="adminPanel auditTable">
            {!auditEntries.length && <p>{ta("noAudit")}</p>}
            {auditEntries.map((entry) => (
              <article key={entry.id}>
                <time>{entry.at}</time>
                <div>
                  <strong>{entry.action}</strong>
                  <p>
                    {entry.target} · {entry.detail}
                  </p>
                </div>
                <span>{entry.actor}</span>
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
