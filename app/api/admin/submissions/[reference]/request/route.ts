import { currentAdmin } from "@/lib/admin-access";
import { adminFailure, readAdminBody } from "@/lib/admin-responses";
import { error } from "@/lib/api";
import { database } from "@/lib/database";
import {
  decideFestivalRequest,
  readFestivalRequest,
  requestDecision,
} from "@/lib/festival-requests/decision";
import { prepareRequestedEdition } from "@/lib/festival-requests/next-edition";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

type Context = { params: Promise<{ reference: string }> };
const headers = { "Cache-Control": "private, no-store" };

/** The request of a visitor with the festivals of the catalogue that can be meant. */
export async function GET(_request: Request, { params }: Context) {
  if (!(await currentAdmin())) return error("Forbidden", 403);
  const request = await readFestivalRequest(database, (await params).reference);
  return request ? Response.json(request, { headers }) : error("No such submission", 404);
}

export async function POST(request: Request, { params }: Context) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const editor = await currentAdmin();
  if (!editor) return error("Forbidden", 403);
  try {
    const input = requestDecision.safeParse(await readAdminBody(request));
    if (!input.success) return error("A decision with its reason and evidence is required", 422);
    const { reference } = await params;
    const { data } = input;
    const result =
      data.decision === "prepareEdition"
        ? await prepareRequestedEdition(database, reference, data)
        : await decideFestivalRequest(database, reference, data, editor.id);
    if (!result) return error("No such submission", 404);
    return Response.json(result, { status: result.status === "refused" ? 409 : 200, headers });
  } catch (cause) {
    return adminFailure(cause, "submission.request");
  }
}
