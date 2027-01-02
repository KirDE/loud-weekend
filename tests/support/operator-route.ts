// Calls the real handlers of the importer API in the test process, signed in as the automation administrator.
// Only Next itself is missing: tests/integration/ covers the same API and the operator script through HTTP.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import {
  OPERATOR_COOKIE,
  OPERATOR_ID,
  OPERATOR_SESSION_MS,
  operatorTokenHash,
} from "../../lib/admin-operator-identity.ts";
import { db } from "../../lib/db.ts";
import { newSessionToken } from "../../lib/session-token.ts";

const origin = "https://app.example.test";
const secret = randomBytes(32).toString("hex");
Object.assign(process.env, {
  APP_URL: origin,
  AUTH_SECRET: randomUUID(),
  IMPORT_AGENT_SECRET: secret,
});

// Outside Next, `cookies()` has no request. The handlers only read them.
const requests = new AsyncLocalStorage<Request>();
Object.assign(globalThis, {
  requestCookies: async () => ({
    get(name: string) {
      const pairs = requests.getStore()?.headers.get("cookie")?.split("; ") ?? [];
      const pair = pairs.find((entry) => entry.startsWith(`${name}=`));
      return pair && { name, value: pair.slice(name.length + 1) };
    },
  }),
});
const headersModule =
  "data:text/javascript,export const cookies = () => globalThis.requestCookies()";
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "next/headers"
      ? { url: headersModule, format: "module", shortCircuit: true }
      : next(specifier, context),
});
const recipes = await import("../../app/api/admin/importer-recipes/route.ts");
const agent = await import("../../app/api/ingestion/agent/route.ts");

/** One request to the importer recipes, with the given headers only. */
export function postRecipeCommand(command: object, headers: Record<string, string> = {}) {
  const request = new Request(`${origin}/api/admin/importer-recipes/`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(command),
  });
  return requests.run(request, () => recipes.POST(request));
}

/** The answer to a command of the operator. `expectedExit` is the exit code of the operator script. */
export async function operatorRequest(command: object, expectedExit = 0) {
  const token = newSessionToken();
  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + OPERATOR_SESSION_MS);
  const { id } = await db.session.create({
    data: { userId: OPERATOR_ID, tokenHash: operatorTokenHash(token), createdAt, expiresAt },
  });
  const response = await postRecipeCommand(command, {
    origin,
    cookie: `${OPERATOR_COOKIE}=${token}`,
  });
  await db.session.deleteMany({ where: { id } });
  const body = await response.json();
  assert.equal(response.ok ? 0 : 3, expectedExit, JSON.stringify(body));
  return body;
}

/** Whether the import agent may start the work of an event. */
export async function readiness(event: object) {
  const url = new URL("/api/ingestion/agent/", origin);
  url.searchParams.set("mode", "event");
  url.searchParams.set("event", JSON.stringify(event));
  const response = await agent.GET(
    new Request(url, { headers: { authorization: `Bearer ${secret}` } }),
  );
  assert.equal(response.status, 200);
  return response.json();
}

type Transport = (command: string, args: string[], options: { input: string }) => object;

/**
 * Runs a command line client of the import agent, which waits for its answer without giving up the thread.
 * The first run only records the request. The second one gets the real answer to it.
 */
export async function throughOperator<Result>(client: (transport: Transport) => Result) {
  let sent: string | undefined;
  const recorded = new Error("The request is recorded");
  try {
    client((_command, _args, { input }) => {
      sent = input;
      throw recorded;
    });
  } catch (error) {
    if (error !== recorded) throw error;
  }
  assert(sent, "The client sent no request");
  const stdout = JSON.stringify(await operatorRequest(JSON.parse(sent)));
  return client((_command, _args, { input }) => {
    assert.equal(input, sent);
    return { status: 0, stdout };
  });
}
