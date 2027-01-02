// Calls the real API handlers of the site in the test process, as a browser with its own cookies. Only Next itself
// is missing: the browser tests cover it with a build of the site. A test sets further variables before its first
// request, because that request loads the handler.
import type { Prisma } from "@prisma/client";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { globSync } from "node:fs";
import { registerHooks } from "node:module";
import { RequestCookies, ResponseCookies } from "next/dist/compiled/@edge-runtime/cookies/index.js";
import {
  OPERATOR_COOKIE,
  OPERATOR_EMAIL,
  OPERATOR_ID,
  operatorTokenHash,
} from "../../lib/admin-operator-identity.ts";
import type { UserRole } from "../../lib/admin-policy.ts";
import { db } from "../../lib/db.ts";
import { newSessionToken, SESSION_COOKIE, sessionTokenHash } from "../../lib/session-token.ts";

export const origin = "https://app.example.test";
process.env.APP_URL = origin;
process.env.AUTH_SECRET ??= randomUUID();

type Options = { method?: string; headers?: HeadersInit; body?: string };
type Handler = (request: Request, context: object) => Promise<Response>;

// What `cookies()` and `headers()` give to a handler outside Next.
const requests = new AsyncLocalStorage<{ headers: Headers; cookies: object }>();
Object.assign(globalThis, { handledRequest: () => requests.getStore()! });
const headersModule = `data:text/javascript,
  export const cookies = async () => globalThis.handledRequest().cookies;
  export const headers = async () => globalThis.handledRequest().headers;`;
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "next/headers"
      ? { url: headersModule, format: "module", shortCircuit: true }
      : next(specifier, context),
});

const parameters = /\[(?:\.\.\.)?(\w+)\]/g;
const routes = globSync("app/api/**/route.{ts,tsx}")
  .map((file) => {
    const path = file.replaceAll("\\", "/");
    const pattern = path
      .replace(/^app(.*)\/route\.tsx?$/, "$1")
      .replaceAll(".", "\\.")
      .replace(/\[\\\.\\\.\\\.(\w+)\]/g, "(?<$1>.+)")
      .replace(/\[(\w+)\]/g, "(?<$1>[^/]+)");
    return { path, pattern: new RegExp(`^${pattern}/?$`) };
  })
  // A fixed address counts before one with a parameter.
  .sort(
    (a, b) => (a.path.match(parameters)?.length ?? 0) - (b.path.match(parameters)?.length ?? 0),
  );

/** Runs code of the site as a part of one request. Returns its result and the cookies that it sets. */
async function within<Result>(headers: Headers, action: () => Promise<Result>) {
  const sent = new RequestCookies(headers);
  const added = new Headers();
  const answered = new ResponseCookies(added);
  const cookies = {
    get: (name: string) => sent.get(name),
    set(...values: Parameters<typeof answered.set>) {
      answered.set(...values);
      const [name] = values;
      if (typeof name === "string") sent.set(answered.get(name)!);
    },
    delete(cookie: string | { name: string; path?: string }) {
      const options = typeof cookie === "string" ? { name: cookie } : cookie;
      answered.delete(options);
      sent.delete(options.name);
    },
  };
  const result = await requests.run({ headers, cookies }, action);
  return { result, cookies: added.getSetCookie() };
}

/** The answer of the handler for the address, with the cookies that it sets. */
export async function callRoute(path: string, { method = "GET", headers, body }: Options = {}) {
  const url = new URL(path, origin);
  const route = routes.find(({ pattern }) => pattern.test(url.pathname));
  if (!route) return new Response(null, { status: 404 });
  const handlers = (await import(`../../${route.path}`)) as Record<string, Handler | undefined>;
  const handler = handlers[method] ?? (method === "HEAD" ? handlers.GET : undefined);
  if (!handler) return new Response(null, { status: 405 });
  const request = new Request(url, { method, headers, body });
  const params = Object.fromEntries(
    Object.entries(route.pattern.exec(url.pathname)!.groups ?? {}).map(([name, value]) => [
      name,
      decodeURIComponent(value),
    ]),
  );
  const { result: response, cookies } = await within(request.headers, () =>
    handler(request, { params: Promise.resolve(params) }),
  );
  const allHeaders = new Headers(response.headers);
  for (const cookie of cookies) allHeaders.append("set-cookie", cookie);
  return new Response(response.body, { status: response.status, headers: allHeaders });
}

export class SiteClient {
  cookies = new Map<string, string>();

  cookieHeader() {
    return [...this.cookies].map(([key, value]) => `${key}=${value}`).join("; ");
  }

  /** The language in which the site shows its pages to this browser. */
  async language() {
    const { requestLanguage } = await import("../../lib/request-language.ts");
    const headers = new Headers({ cookie: this.cookieHeader() });
    return (await within(headers, requestLanguage)).result;
  }

  async request(path: string, options: Options = {}) {
    const headers = new Headers(options.headers);
    const method = options.method ?? "GET";
    if (method !== "GET" && method !== "HEAD" && !headers.has("origin"))
      headers.set("origin", origin);
    if (this.cookies.size) headers.set("cookie", this.cookieHeader());
    if (options.body && !headers.has("content-type"))
      headers.set("content-type", "application/json");
    const response = await callRoute(path, { ...options, headers });
    for (const { name, value } of new ResponseCookies(response.headers).getAll())
      if (value) this.cookies.set(name, value);
      else this.cookies.delete(name);
    return response;
  }

  json(path: string, method = "GET", body?: unknown, headers?: HeadersInit) {
    return this.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
}

/** A client that is signed in as a new user. Use the registration only where the password matters: it is slow. */
type NewUser = Omit<Prisma.UserCreateInput, "sessions">;
export async function signedInClient(data: NewUser) {
  const token = newSessionToken();
  const expiresAt = new Date(Date.now() + 86_400_000);
  const user = await db.user.create({
    data: { ...data, sessions: { create: { tokenHash: sessionTokenHash(token), expiresAt } } },
  });
  const client = new SiteClient();
  client.cookies.set(SESSION_COOKIE, token);
  return { client, user };
}

/** A client of a listed editor or administrator. */
export async function adminClient(role: UserRole = "ADMIN") {
  const email = `${role.toLowerCase()}-${randomUUID()}@example.test`;
  process.env.ADMIN_EMAILS = [process.env.ADMIN_EMAILS, email].filter(Boolean).join(",");
  return signedInClient({ email, role });
}

/** A client with a session of the automation administrator, as `scripts/admin-operator.mjs` opens it. */
export async function operatorClient() {
  const token = newSessionToken();
  const identity = { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" as const };
  const update = { role: identity.role };
  await db.user.upsert({ where: { id: OPERATOR_ID }, create: identity, update });
  const expiresAt = new Date(Date.now() + 30_000);
  const session = { userId: OPERATOR_ID, tokenHash: operatorTokenHash(token), expiresAt };
  await db.session.create({ data: session });
  const client = new SiteClient();
  client.cookies.set(OPERATOR_COOKIE, token);
  return client;
}
