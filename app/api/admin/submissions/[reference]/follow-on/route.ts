import { currentAdmin } from "@/lib/admin-access";
import { adminFailure } from "@/lib/admin-responses";
import { error } from "@/lib/api";
import { rejectUntrustedOrigin } from "@/lib/request-origin";
import { followOnAction, reviewFollowOnEdition } from "@/lib/submission-follow-on-edition";
import { database } from "@/lib/database";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ reference: string }> },
) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const editor = await currentAdmin();
  if (!editor) return error("Forbidden", 403);
  const input = followOnAction.safeParse(await request.json().catch(() => null));
  if (!input.success) return error("Valid reviewed edition evidence is required", 422);
  try {
    const result = await reviewFollowOnEdition(
      database,
      (await params).reference,
      input.data,
      editor.id,
    );
    if (!result) return error("No eligible approved submission or review draft", 409);
    return Response.json(result, { headers: { "Cache-Control": "private, no-store" } });
  } catch (cause) {
    return adminFailure(cause, "submission.follow-on");
  }
}
