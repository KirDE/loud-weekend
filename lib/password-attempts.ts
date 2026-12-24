import { createHash } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";

// One web process serves the site, so counters live in its memory and no address is stored.
const WINDOW_MS = 15 * 60 * 1000;
const MAX_COUNTERS = 20_000;
const MAX_PENDING_HASHES = 20;
const MAX_PENDING_PER_NETWORK = 3;

type Limit = [scope: string, attempts: number];
type Counter = { used: number; resetAt: number };
const counters = new Map<string, Counter>();
const pendingHashes: (string | null)[] = [];
let lastHash: Promise<unknown> = Promise.resolve();

// Only the trusted proxy may set X-Real-IP. Without it, clients cannot be told apart:
// a shared limit would then lock everyone out, so there is no network limit at all.
function clientNetwork(headers: Headers) {
  const address = (headers.get("x-real-ip") ?? "")
    .trim()
    .toLowerCase()
    .replace(/^::ffff:/, "");
  if (isIPv4(address)) return address;
  if (!isIPv6(address)) return null;
  // One IPv6 subscriber usually controls a whole /64.
  const [left, right] = address.split("::").map((part) => (part ? part.split(":") : []));
  const zeros = right ? Array(8 - left.length - right.length).fill("0") : [];
  const prefix = [...left, ...zeros, ...(right ?? [])].slice(0, 4);
  return prefix.map((group) => parseInt(group, 16)).join(":");
}

function reserve(limits: Limit[]) {
  const now = Date.now();
  // All counters live equally long, so insertion order is also expiry order.
  for (const [key, counter] of counters) {
    if (counter.resetAt > now && counters.size <= MAX_COUNTERS) break;
    counters.delete(key);
  }
  const reserved = limits.map(([scope, attempts]) => {
    const key = createHash("sha256").update(scope).digest("base64url");
    const counter = counters.get(key) ?? { used: 0, resetAt: now + WINDOW_MS };
    return { key, attempts, counter };
  });
  const full = reserved.filter(({ attempts, counter }) => counter.used >= attempts);
  if (!full.length)
    for (const { key, counter } of reserved) {
      counter.used += 1;
      counters.set(key, counter);
    }
  return {
    retryAfter: Math.max(
      0,
      ...full.map(({ counter }) => Math.ceil((counter.resetAt - now) / 1000)),
    ),
    refund() {
      for (const { counter } of reserved) counter.used -= 1;
    },
  };
}

/** Counts a sign-in before any work. Refund it when the password was right or not checked. */
export function reserveLogin(headers: Headers, email: string) {
  const network = clientNetwork(headers);
  // Correct passwords cost hashing time too, so this count has no refund.
  const requests = reserve(network ? [[`sign-in ${network}`, 200]] : []);
  if (requests.retryAfter) return requests;
  const limits: Limit[] = [[`account ${email}`, 100]];
  if (network) limits.push([`network ${network}`, 50], [`both ${network} ${email}`, 10]);
  return reserve(limits);
}

export function reserveRegistration(headers: Headers) {
  const network = clientNetwork(headers);
  return reserve(network ? [[`registration ${network}`, 20]] : []);
}

export function reservePasswordChange(userId: string) {
  return reserve([[`password change ${userId}`, 10]]);
}

/**
 * Runs one hash at a time, because bcryptjs blocks the main thread.
 * Null means that the queue, or the part of it that one network may use, is full.
 */
export async function hashInTurn<T>(headers: Headers, hash: () => Promise<T>) {
  const network = clientNetwork(headers);
  const own = network ? pendingHashes.filter((pending) => pending === network).length : 0;
  if (pendingHashes.length >= MAX_PENDING_HASHES || own >= MAX_PENDING_PER_NETWORK) return null;
  pendingHashes.push(network);
  const result = lastHash.then(hash);
  lastHash = result.catch(() => {});
  try {
    return await result;
  } finally {
    pendingHashes.splice(pendingHashes.indexOf(network), 1);
  }
}

export function tooManyAttempts(retryAfter = 10) {
  return Response.json(
    { error: "Too many attempts. Please try again later." },
    { status: 429, headers: { "Retry-After": String(retryAfter) } },
  );
}
