import { requireAdminActor, rejectUntrustedOrigin } from "@/lib/admin-auth";
import { adminFailure, readAdminBody } from "@/lib/admin-responses";
import { invalidValues } from "@/lib/admin-request-error";
import { officialLogoInput, publishOfficialLogo } from "@/lib/catalog/official-logo";
import { database } from "@/lib/database";

/** Publish the logo of a festival from its official site: docs/db-logo-serving.md. */
export async function POST(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const { response, actor } = await requireAdminActor(["ADMIN"]);
  if (response) return response;
  try {
    const input = officialLogoInput.safeParse(await readAdminBody(request));
    if (!input.success)
      throw invalidValues(`Check these fields: ${input.error.issues.map(({ path }) => path[0])}`);
    const result = await publishOfficialLogo(database, input.data, actor);
    return Response.json(result, {
      status: result.status === "published" ? 201 : 200,
      headers: { "cache-control": "private, no-store" },
    });
  } catch (cause) {
    return adminFailure(cause, "logo.publish");
  }
}
