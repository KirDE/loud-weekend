import { Prisma, type PrismaClient } from "@prisma/client";
import { importedEditionSql } from "../catalog/new-edition.ts";
import { submissionEditionLinked } from "../submission-edition-link.ts";

/** The audit entry of a message to the agent. */
export const agentAsked = "AGENT_ASKED";

/** What a visitor's request waits for: a decision, or the rest of an accepted festival. */
export type RequestStep = "decide" | "finish";
type OpenRequest = { id: string; reference: string; step: RequestStep; asked: number };
type Database = PrismaClient | Prisma.TransactionClient;

/**
 * The requests of the public form that need the agent, oldest first. An accepted request is open until it is
 * linked to an edition that is public or that an active recipe is about to publish. The importer reports the
 * problems of such a recipe itself.
 */
export function readOpenRequests(
  db: Database,
  { reference, due, limit = 1 }: { reference?: string; due?: Date; limit?: number },
) {
  return db.$queryRaw<OpenRequest[]>`
    SELECT * FROM (
      SELECT request.id, request."publicReference" AS reference, request."submittedAt", state.step,
        (SELECT count(*)::int FROM "FestivalSubmissionAudit" asked
          WHERE asked."submissionId" = request.id AND asked.action = ${agentAsked}
            AND asked.detail->>'step' = state.step) AS asked,
        (SELECT max(asked."createdAt") FROM "FestivalSubmissionAudit" asked
          WHERE asked."submissionId" = request.id AND asked.action = ${agentAsked}
            AND asked.detail->>'step' = state.step) AS "askedAt"
      FROM "FestivalSubmission" request
      CROSS JOIN LATERAL (
        SELECT CASE request.status WHEN 'PENDING' THEN 'decide' ELSE 'finish' END AS step
      ) state
      WHERE request.status IN ('PENDING', 'APPROVED')
        ${reference === undefined ? Prisma.empty : Prisma.sql`AND request."publicReference" = ${reference}`}
        AND EXISTS (SELECT 1 FROM "FestivalSubmissionAudit" origin
          WHERE origin."submissionId" = request.id AND origin.action = 'SUBMITTED'
            AND origin.detail->>'source' = 'public-form')
        AND NOT EXISTS (SELECT 1 FROM "FestivalSubmissionAudit" link
          JOIN "FestivalEdition" edition ON edition.id = link.detail->>'editionId'
          WHERE link."submissionId" = request.id AND link.action = ${submissionEditionLinked}
            AND (edition."recordState" = 'CURRENT' OR NOT ${importedEditionSql("edition")}
              OR EXISTS (SELECT 1 FROM "FestivalSource" source
                JOIN "ImporterRecipeActivation" active ON active."sourceId" = source.id
                WHERE source."editionId" = edition.id AND source.enabled AND active.revision IS NOT NULL)))
    ) open
    ${
      due === undefined
        ? Prisma.empty
        : // The agent hears of an open request again after one day, then after two days, and so on.
          Prisma.sql`WHERE open."askedAt" IS NULL
            OR open."askedAt" + open.asked * interval '1 day' <= ${due}::timestamptz AT TIME ZONE 'UTC'`
    }
    ORDER BY open."submittedAt", open.id LIMIT ${limit}
  `;
}
