"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import type { SourceDetail as Detail } from "@/lib/ingestion/source-detail";
import { useLanguage } from "./LanguageProvider";
import { codeText, sourceCopy } from "./sourceCopy";

type Row = [label: string, value: ReactNode] | false;

function Facts({ rows }: { rows: Row[] }) {
  return (
    <dl>
      {rows.map(
        (row) =>
          row && (
            <div key={row[0]}>
              <dt>{row[0]}</dt>
              <dd>
                <strong>{row[1]}</strong>
              </dd>
            </div>
          ),
      )}
    </dl>
  );
}

export function SourceDetail({ source }: { source: Detail }) {
  const { language, locale, ta } = useLanguage();
  const t = sourceCopy[language];
  const { recipe, selections, checks, rollbackRevision } = source;
  const stored = recipe?.stored;
  const checked = source.state !== "notChecked" && source.state !== "retired";
  const date = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  });
  const time = (value: Date | null) =>
    value ? <time dateTime={value.toISOString()}>{date.format(value)} UTC</time> : "—";
  const lineupPages = {
    full: ta("lineupPageFull"),
    excerpt: ta("lineupPageExcerpt"),
    unknown: ta("lineupPageUnknown"),
  };
  const part = ({ id, revision }: { id: string; revision: number }) =>
    `${id} · ${t.revision} ${revision}`;
  const sentence = (reason: string, status: number | null) =>
    reason === "http" && status === null
      ? t.otherStatus
      : codeText(t.reasons, reason).replace("{status}", String(status));
  const codes = (values: string[] | undefined) =>
    values ? values.join(", ") || t.none : t.notRecorded;

  return (
    <section className="correctionQueue">
      <Link
        className="correctionQueueLink"
        href={`/admin/?section=diagnostics#source-${source.id}`}
      >
        {t.back}
      </Link>
      <h1>
        {source.festival} {source.editionYear}
      </h1>
      <section className="adminPanel">
        <h2>{t.nextStep}</h2>
        <p>{t.actions[source.action]}</p>
        {source.action !== "none" && source.action !== "wait" && <p>{t.operations}</p>}
      </section>
      <section className="adminPanel">
        <h2>{t.source}</h2>
        <Facts
          rows={[
            [t.festival, source.festivalSlug],
            [
              t.edition,
              `${source.editionYear} · ` +
                (source.editionState ? t.editions[source.editionState] : t.none),
            ],
            [
              t.address,
              <a
                key="address"
                className="correctionQueueLink"
                href={source.url}
                rel="noreferrer"
                target="_blank"
              >
                {source.url}
              </a>,
            ],
          ]}
        />
      </section>
      <section className="adminPanel">
        <h2>{t.checks}</h2>
        <p>{t.checksHelp}</p>
        <Facts
          rows={[
            [t.state, t.states[source.state]],
            source.consecutiveFailures > 0 && [ta("failures"), source.consecutiveFailures],
            source.consecutiveFailures > 0 && [t.failingSince, time(source.failureStartedAt)],
            [t.lastSuccess, time(source.lastSuccessAt)],
            [ta("nextCheck"), time(checked ? source.nextRunAt : null)],
          ]}
        />
      </section>
      <section className="adminPanel">
        <h2>{t.selected}</h2>
        {!recipe && <p>{t.noRecipe}</p>}
        {recipe && !stored && <p>{t.invalidRecipe}</p>}
        {recipe && (
          <Facts
            rows={[
              [t.revision, recipe.revision],
              [t.generation, recipe.generation],
              !!stored && [t.binding, part(stored.binding)],
              !!stored && [t.recipe, part(stored.recipe)],
              !!stored && [t.engine, stored.engine ?? t.declarative],
              !!stored && [t.fields, codes(stored.authority?.fields)],
              !!stored && [t.effects, codes(stored.authority?.effects)],
              !!stored && [t.lineupPage, lineupPages[stored.lineupPage ?? "unknown"]],
            ]}
          />
        )}
        {stored && (
          <>
            <h3>{t.documents}</h3>
            <ul>
              {stored.documents.map(({ role, address }) => (
                <li key={`${role} ${address}`}>
                  {role}: {address}
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
      <section className="adminPanel">
        <h2>{t.selections}</h2>
        <Facts rows={[[t.rollback, rollbackRevision ?? "—"]]} />
        {rollbackRevision !== null && <p>{t.rollbackHelp}</p>}
        <ul>
          {selections.map((selection) => (
            <li key={selection.id}>
              {time(selection.at)} · {t.revision}: {selection.before ?? t.none} →{" "}
              {selection.after ?? t.none}
              {selection.reason && ` · ${selection.reason}`}
            </li>
          ))}
        </ul>
      </section>
      <section className="adminPanel">
        <h2>{t.lastChecks}</h2>
        {!checks.length && <p>{t.none}</p>}
        <ol>
          {checks.map((check) => (
            <li key={check.id}>
              {time(check.at)} · <strong>{codeText(t.outcomes, check.outcome)}</strong>
              {check.revision !== null && ` · ${t.revision} ${check.revision}`}
              {check.steps.map(({ role, reason, status, error }) => (
                <p key={`${role} ${reason}`}>
                  {role && <strong>{role}: </strong>}
                  {sentence(reason, status)}
                  {error && ` (${error})`}
                </p>
              ))}
              {check.capture && (
                <p>
                  {t.capture} {check.capture.id}, {t.expires} {time(check.capture.expiresAt)}
                </p>
              )}
              {check.candidateId && (
                <p>
                  {t.candidate} {check.candidateId}
                </p>
              )}
            </li>
          ))}
        </ol>
      </section>
    </section>
  );
}
