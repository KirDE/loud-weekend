import { createHash, timingSafeEqual } from "node:crypto";

export function agentAuthorized(request: Request, secret = process.env.IMPORT_AGENT_SECRET) {
  const value = request.headers.get("authorization") ?? "";
  if (!secret || secret.length < 32 || !value.startsWith("Bearer ")) return false;
  const actual = Buffer.from(value.slice(7)),
    expected = Buffer.from(secret);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function fingerprint(value: unknown): string {
  const canonical = (v: unknown): unknown =>
    v instanceof Date
      ? v.toISOString()
      : Array.isArray(v)
        ? v.map(canonical)
        : v && typeof v === "object"
          ? Object.fromEntries(
              Object.entries(v)
                .sort(([a], [b]) => a.localeCompare(b, "en-US"))
                .map(([k, x]) => [k, canonical(x)]),
            )
          : v;
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}
