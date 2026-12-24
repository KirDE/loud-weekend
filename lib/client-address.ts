import { isIP } from "node:net";

/** Only the trusted proxy sets X-Real-IP. X-Forwarded-For can start with any value the client sent. */
export function clientAddress(headers: Headers) {
  const candidate = headers.get("x-real-ip")?.trim() ?? "";
  return isIP(candidate) ? candidate.toLowerCase() : "unknown";
}
