import { PROGRAM_PAGE_BYTES, REPAIR_RESPONSE_BYTES } from "./program-budgets.ts";

// Two samples can exceed V8's string limit after JSON escaping. Keep the existing wire format
// for ordinary payloads. For large samples encode only the artifact text, never the evidence vector.
export function repairResponseJson(result: unknown) {
  const json = JSON.stringify(result, (key, value) => {
    if (key !== "text" || typeof value !== "string" || value.length <= 1024) return value;
    // Count JSON escapes without allocating a temporary string up to six times the page size.
    let spare = Math.ceil(Buffer.byteLength(value) / 3);
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code === 34 || code === 92) spare--;
      else if (code < 32) spare -= [8, 9, 10, 12, 13].includes(code) ? 1 : 5;
      if (spare < 0) return { utf8Base64: Buffer.from(value).toString("base64") };
    }
    return value;
  });
  if (Buffer.byteLength(json) > REPAIR_RESPONSE_BYTES) throw new Error("Repair response too large");
  return json;
}

export function repairArtifactText(value: unknown, limit = PROGRAM_PAGE_BYTES) {
  if (typeof value === "string") return value;
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).length !== 1 ||
    !("utf8Base64" in value) ||
    typeof value.utf8Base64 !== "string" ||
    value.utf8Base64.length > 4 * Math.ceil(limit / 3)
  )
    throw new Error("Invalid repair encoding");
  const bytes = Buffer.from(value.utf8Base64, "base64");
  if (bytes.length > limit || bytes.toString("base64") !== value.utf8Base64)
    throw new Error("Invalid repair encoding");
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}
