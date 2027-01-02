import { randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { readBoundedJson } from "@/lib/bounded-json";
import { clientAddress } from "@/lib/client-address";
import { db } from "@/lib/db";
import {
  forgetSentReply,
  repliesLimited,
  replyAddress,
  requestReply,
  requestsPerHour,
} from "@/lib/festival-requests/replies";
import { publicRequest, repeatRequest } from "@/lib/festival-requests/repeated-request";
import { notificationProviderState } from "@/lib/notification-providers";
import { submissionDigest, submissionFingerprint } from "@/lib/submission-fingerprint";

const reply = (body: object, status: number) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(request: Request) {
  const body = await readBoundedJson(request, 8192);
  if (body.tooLarge) return reply({ error: "The submission is too large." }, 413);
  if (!body.value) return reply({ error: "Invalid JSON request." }, 400);
  const data = body.value as Record<string, unknown>;
  if (data.website) return reply({ error: "Invalid submission." }, 400);
  const name = typeof data.name === "string" ? data.name.trim().replace(/\s+/g, " ") : "";
  const notes = typeof data.notes === "string" ? data.notes.trim() : "";
  const editionYear = Number(data.year);
  let url: URL;
  try {
    url = new URL(String(data.officialUrl));
  } catch {
    return reply({ error: "A valid official URL is required." }, 422);
  }
  url.hash = "";
  url.hostname = url.hostname.toLowerCase();
  if (
    name.length < 2 ||
    name.length > 100 ||
    notes.length > 1000 ||
    url.href.length > 2048 ||
    !Number.isInteger(editionYear) ||
    editionYear < 2027 ||
    editionYear > 2100 ||
    !["http:", "https:"].includes(url.protocol)
  )
    return reply({ error: "Check the festival name, year, official URL, and notes." }, 422);
  const replyEmail = replyAddress.safeParse(data.replyEmail);
  if (!replyEmail.success || (replyEmail.data && !notificationProviderState().EMAIL))
    return reply({ error: "The reply address is not valid or replies are not available." }, 422);
  const salt = process.env.SUBMISSION_HASH_SALT || process.env.AUTH_SECRET;
  if (!salt) return reply({ error: "Submission service is not configured." }, 503);
  const submitterHash = submissionDigest(`${salt}:${clientAddress(request.headers)}`);
  const requester = replyEmail.data
    ? { email: replyEmail.data, language: data.language, salt, submitterHash }
    : undefined;
  const fingerprint = submissionFingerprint(name, editionYear, url.href);
  try {
    const result = await db.$transaction(
      async (tx) => {
        // One lock for all visitors: the counts below include every submission accepted before.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('loud-weekend-submission-intake'))`;
        const since = new Date(Date.now() - 3_600_000);
        const recent = { submittedAt: { gte: since } };
        if (
          (await tx.festivalSubmission.count({ where: recent })) >= requestsPerHour.all ||
          (await tx.festivalSubmission.count({ where: { ...recent, submitterHash } })) >=
            requestsPerHour.visitor
        )
          return { limited: true } as const;
        const existing = await tx.festivalSubmission.findUnique({ where: { fingerprint } });
        if (requester && (await repliesLimited(tx, existing?.id, requester, since)))
          return { limited: true } as const;
        if (existing) {
          const reopened = await repeatRequest(tx, existing.id);
          if (requester && reopened) await forgetSentReply(tx, existing.id, requester);
          if (requester) await requestReply(tx, existing.id, requester);
          return { submission: existing, duplicate: true } as const;
        }
        const submission = await tx.festivalSubmission.create({
          data: {
            publicReference: randomBytes(18).toString("base64url"),
            fingerprint,
            name,
            editionYear,
            officialUrl: url.toString(),
            notes: notes || null,
            submitterHash,
            audit: { create: publicRequest },
          },
        });
        if (requester) await requestReply(tx, submission.id, requester);
        return { submission, duplicate: false } as const;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
    if ("limited" in result) return reply({ error: "Too many submissions. Try again later." }, 429);
    return reply(
      { accepted: true, reference: result.submission.publicReference, duplicate: result.duplicate },
      result.duplicate ? 200 : 201,
    );
  } catch {
    return reply({ error: "The submission could not be saved. Please try again." }, 503);
  }
}
