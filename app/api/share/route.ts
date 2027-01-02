import { randomBytes } from "node:crypto";
import { z } from "zod";
import { readSmallJson } from "@/lib/bounded-json";
import { database } from "@/lib/database";
import { requireUser } from "@/lib/api";
import { rejectUntrustedOrigin } from "@/lib/request-origin";
import {
  activePlanShare,
  maximumPlanShareAgeMs,
  planShareHeaders,
  planShareScope,
} from "@/lib/plan-share-policy";

const input = z.object({
  documentId: z.string().min(1),
  consent: z.literal(planShareScope),
  expiresAt: z.iso.datetime().nullable().optional(),
});
const respond = (body: object, status = 200) =>
  Response.json(body, { status, headers: planShareHeaders });

async function requester(request: Request) {
  const user = await requireUser();
  if (!user) return respond({ error: "Authentication required." }, 401);
  if (request.headers.get("X-Sync-Account") !== user.id)
    return respond({ error: "The signed-in account changed." }, 409);
  return user;
}

const planShares = (userId: string) =>
  database.orm.public.ShareLink.where({ userId }).where((link) =>
    link.document.some({ userId, kind: "FESTIVAL_PLANS" }),
  );

export async function GET(request: Request) {
  const user = await requester(request);
  if (user instanceof Response) return user;
  const link = await planShares(user.id).select("slug", "expiresAt").first();
  return respond({ share: link && activePlanShare(link, new Date()) ? link : null });
}

export async function POST(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const user = await requester(request);
  if (user instanceof Response) return user;
  const parsed = input.safeParse(await readSmallJson(request));
  if (!parsed.success)
    return respond({ error: "Plan document and attendance sharing consent required." }, 400);
  const { ShareLink, SyncDocument } = database.orm.public;
  const document = await SyncDocument.where({
    id: parsed.data.documentId,
    userId: user.id,
    kind: "FESTIVAL_PLANS",
  })
    .select("id")
    .first();
  if (!document) return respond({ error: "Document not found." }, 404);
  const now = Date.now();
  const maximum = now + maximumPlanShareAgeMs;
  const expiresAt = new Date(parsed.data.expiresAt ?? maximum);
  if (expiresAt.getTime() <= now || expiresAt.getTime() > maximum)
    return respond({ error: "Expiry must be within the next 30 days." }, 400);
  const slug = `plan2-${randomBytes(18).toString("base64url")}`;
  const link = await ShareLink.where({ userId: user.id })
    .select("slug", "expiresAt")
    .upsert({
      create: { documentId: document.id, userId: user.id, slug, expiresAt },
      update: { slug, expiresAt },
      conflictOn: ["documentId"],
    });
  return respond({ share: link }, 201);
}

export async function DELETE(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const user = await requester(request);
  if (user instanceof Response) return user;
  await planShares(user.id).deleteAndCount();
  return respond({ share: null });
}
