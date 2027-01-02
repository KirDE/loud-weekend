import { z } from "zod";
import { destroySession } from "@/lib/auth";
import { readSmallJson } from "@/lib/bounded-json";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

const input = z.object({ pushEndpoint: z.string().optional() });

export async function POST(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const { data } = input.safeParse(await readSmallJson(request));
  await destroySession(data?.pushEndpoint);
  return new Response(null, { status: 204 });
}
