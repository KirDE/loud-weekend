// Commands of the automation administrator to the importer API, answered by its real handlers in the test process.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  OPERATOR_COOKIE,
  OPERATOR_ID,
  OPERATOR_SESSION_MS,
  operatorTokenHash,
} from "../../lib/admin-operator-identity.ts";
import { db } from "../../lib/db.ts";
import { newSessionToken } from "../../lib/session-token.ts";
import { callRoute, origin } from "./site-client.ts";

const secret = randomBytes(32).toString("hex");
process.env.IMPORT_AGENT_SECRET = secret;

/** One request to the importer recipes, with the given headers only. */
export const postRecipeCommand = (command: object, headers: Record<string, string> = {}) =>
  callRoute("/api/admin/importer-recipes/", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(command),
  });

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
  const query = new URLSearchParams({ mode: "event", event: JSON.stringify(event) });
  const response = await callRoute(`/api/ingestion/agent/?${query}`, {
    headers: { authorization: `Bearer ${secret}` },
  });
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
