import { and } from "@prisma/orm-postgres/orm-client";
import { z } from "zod";
import { readBoundedJson } from "@/lib/bounded-json";
import { requireUser } from "@/lib/api";
import { database } from "@/lib/database";
import { listValues } from "@/lib/database-values";
import { isDuplicate } from "@/lib/database-errors";
import { rejectUntrustedOrigin } from "@/lib/request-origin";
import { maxPerformanceSelections, performanceSelectionId } from "@/lib/timetable-plan";

type Context = { params: Promise<{ slug: string; year: string }> };
// The longest valid selection stays below this size.
const maxBodyBytes = 256 * 1024;
const input = z
  .object({
    accountId: z.string().min(1).max(100),
    revision: z.number().int().min(0).max(2_147_483_646),
    performanceIds: z
      .array(z.string().regex(performanceSelectionId))
      .max(maxPerformanceSelections)
      .refine((ids) => new Set(ids).size === ids.length),
  })
  .strict();

function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "private, no-store" } });
}

async function findEdition({ params }: Context) {
  const { slug, year } = await params;
  if (!/^[a-z0-9][a-z0-9-]{0,179}$/.test(slug) || !/^\d{4}$/.test(year)) return null;
  return database.orm.public.FestivalEdition.where({ year: Number(year) })
    .where((edition) => edition.festival.some({ slug }))
    .select("id")
    .first();
}

export async function GET(_: Request, context: Context) {
  const user = await requireUser();
  if (!user) return json({ error: "Authentication required." }, 401);
  const edition = await findEdition(context);
  if (!edition) return json({ error: "Edition not found." }, 404);
  const key = { userId: user.id, editionId: edition.id };
  const copy = await database.orm.public.RunningOrder.where(key).first();
  return json({
    account: { id: user.id, email: user.email },
    copy: {
      performanceIds: listValues(copy?.performanceIds ?? null),
      revision: copy?.revision ?? 0,
    },
  });
}

export async function PUT(request: Request, context: Context) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return json({ error: "Untrusted request origin." }, 403);
  const user = await requireUser();
  if (!user) return json({ error: "Authentication required." }, 401);
  const parsed = input.safeParse((await readBoundedJson(request, maxBodyBytes)).value);
  if (!parsed.success) return json({ error: "Invalid running order." }, 400);
  const { accountId, revision, performanceIds } = parsed.data;
  const conflict = () =>
    json({ error: "The account or saved copy changed. Check the latest copy." }, 409);
  if (accountId !== user.id) return conflict();
  const edition = await findEdition(context);
  if (!edition) return json({ error: "Edition not found." }, 404);
  const key = { userId: user.id, editionId: edition.id };
  try {
    const result = await database.transaction(async ({ orm }) => {
      const { RunningOrder, TimetablePerformance } = orm.public;
      const { verifiedCount } = await TimetablePerformance.where({ editionId: edition.id })
        .where((act) =>
          and(
            act.sourcePerformanceId.in(performanceIds),
            act.observedAt.isNotNull(),
            act.sourceUrl.isNotNull(),
          ),
        )
        .aggregate((acts) => ({ verifiedCount: acts.count() }));
      if (verifiedCount !== performanceIds.length) return { invalid: true } as const;
      if (revision === 0) {
        await RunningOrder.create({ ...key, performanceIds });
        return { copy: { performanceIds, revision: 1 } };
      }
      const updated = await RunningOrder.where({ ...key, revision }).updateAndCount({
        performanceIds,
        revision: revision + 1,
      });
      if (!updated) return null;
      return { copy: { performanceIds, revision: revision + 1 } };
    });
    if (!result) return conflict();
    if ("invalid" in result) return json({ error: "Unknown performance for this edition." }, 400);
    return json(result);
  } catch (cause) {
    if (isDuplicate(cause)) return conflict();
    throw cause;
  }
}
