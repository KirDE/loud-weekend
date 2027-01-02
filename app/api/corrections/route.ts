import { readBoundedJson } from "@/lib/bounded-json";
import { database } from "@/lib/database";
import { correctionReportInput } from "@/lib/correction-report-input";
import { correctionReporterHash, submitCorrection } from "@/lib/correction-reports";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

const reply = (status: number) =>
  Response.json({ accepted: status === 202 }, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json" || !request.body)
    return reply(400);
  const secret = process.env.SUBMISSION_HASH_SALT || process.env.AUTH_SECRET;
  if (!secret) return reply(503);

  const body = await readBoundedJson(request, 4096);
  if (body.tooLarge) return reply(413);
  if (body.value === undefined) return reply(400);

  const input = correctionReportInput.safeParse(body.value);
  if (!input.success) return reply(422);
  try {
    const result = await submitCorrection(
      database,
      input.data,
      correctionReporterHash(request.headers, secret),
    );
    switch (result) {
      case "missing":
        return reply(404);
      case "source":
        return reply(422);
      case "limited":
        return reply(429);
      default:
        return reply(202);
    }
  } catch {
    return reply(503);
  }
}
