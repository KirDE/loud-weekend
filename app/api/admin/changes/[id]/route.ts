import { NextResponse } from "next/server";
import { currentAdmin } from "@/lib/admin-access";
import { decideChange, SpotifyIdentityReviewForbiddenError } from "@/lib/admin-store";
import { error } from "@/lib/api";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const admin = await currentAdmin();
  if (!admin) return error("Forbidden", 403);
  const body = await request.json();
  if (body.decision !== "approve" && body.decision !== "reject") return error("Invalid decision");
  try {
    const outcome = await decideChange((await params).id, body.decision, admin);
    if ("conflict" in outcome) return NextResponse.json(outcome.conflict, { status: 409 });
    return NextResponse.json(outcome.decided);
  } catch (cause) {
    if (cause instanceof SpotifyIdentityReviewForbiddenError) return error("Forbidden", 403);
    return error(cause instanceof Error ? cause.message : "Decision failed", 409);
  }
}
