import { NextResponse } from "next/server";
import { currentAdmin } from "@/lib/admin-access";
import { AdminRequestError } from "@/lib/admin-request-error";
import { adminFailure, readAdminBody } from "@/lib/admin-responses";
import { decideSubmission } from "@/lib/admin-store";
import { error } from "@/lib/api";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ reference: string }> },
) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const admin = await currentAdmin();
  if (!admin) return error("Forbidden", 403);
  try {
    const body = await readAdminBody(request);
    if (
      !["approve", "reject"].includes(body?.decision) ||
      (body.reviewNote && typeof body.reviewNote !== "string")
    )
      throw new AdminRequestError("invalid_values", "Invalid decision");
    return NextResponse.json(
      await decideSubmission(
        (await params).reference,
        body.decision,
        (body.reviewNote ?? "").trim().slice(0, 1000),
        admin,
      ),
    );
  } catch (cause) {
    return adminFailure(cause, "submission.decide");
  }
}
