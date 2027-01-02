import { z } from "zod";
import { database } from "@/lib/database";
import { error, requireUser } from "@/lib/api";
import { readSmallJson } from "@/lib/bounded-json";
import { supportedLanguages } from "@/lib/language-preference";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

const language = z.enum(supportedLanguages);
const input = z.object({
  language,
  /** The setting that the page last saw. It is the revision of this single value. */
  previous: language.nullable(),
  accountId: z.string().min(1).max(100),
});

export async function PUT(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const user = await requireUser();
  if (!user) return error("Authentication required.", 401);
  const parsed = input.safeParse(await readSmallJson(request));
  if (!parsed.success) return error("Language, previous language and account are required.");
  const { language, previous, accountId } = parsed.data;
  if (accountId !== user.id) return error("The signed-in account changed.", 409);
  const count = await database.orm.public.User.where({
    id: user.id,
    language: previous,
  }).updateAndCount({ language });
  if (!count) return error("The language changed elsewhere. Nothing was overwritten.", 409);
  return new Response(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
}
