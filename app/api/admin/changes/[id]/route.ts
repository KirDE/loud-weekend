import { NextResponse } from "next/server";
import { currentAdmin } from "@/lib/admin-access";
import { AdminRequestError } from "@/lib/admin-request-error";
import { adminFailure, readAdminBody } from "@/lib/admin-responses";
import { decideChange } from "@/lib/admin-store";
import { error } from "@/lib/api";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const admin = await currentAdmin();
  if (!admin) return error("Forbidden", 403);
  try {
    const { decision, correction = false } = (await readAdminBody(request)) ?? {};
    if ((decision !== "approve" && decision !== "reject") || typeof correction !== "boolean")
      throw new AdminRequestError("invalid_values", "Invalid decision");
    const outcome = await decideChange((await params).id, decision, admin, correction);
    if ("conflict" in outcome) return NextResponse.json(outcome.conflict, { status: 409 });
    return NextResponse.json(outcome.decided);
  } catch (cause) {
    return adminFailure(cause, "change.decide");
  }
}
