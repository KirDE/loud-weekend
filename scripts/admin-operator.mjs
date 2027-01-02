import { request as requestLoopback } from "undici";
import { fstatSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  isOperatorIdentity,
  OPERATOR_COOKIE,
  OPERATOR_EMAIL,
  OPERATOR_ID,
  OPERATOR_SESSION_MS,
  operatorTokenHash,
} from "../lib/admin-operator-identity.ts";
import {
  RECIPE_REQUEST_BYTES,
  PROGRAM_HTTP_MS,
  REPAIR_HTTP_MS,
  REPAIR_RESPONSE_BYTES,
} from "../lib/ingestion/program-budgets.ts";
import { newSessionToken } from "../lib/session-token.ts";

const requestTimeout = 45_000;

async function readBytes(source, limit) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of source) {
    bytes += chunk.length;
    if (bytes > limit) throw new Error("Operator payload limit exceeded.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function expectedRelease() {
  const configured = process.env.DEPLOYED_COMMIT;
  const marker = await readFile(new URL("../DEPLOYED_COMMIT", import.meta.url), "utf8").catch(
    (error) => {
      if (error.code !== "ENOENT" || process.env.NODE_ENV === "production") throw error;
      return null;
    },
  );
  if (marker === null) return configured;
  const commit = marker.trim();
  if (!/^[0-9a-f]{40}$/.test(commit) || commit !== configured)
    throw new Error("The operator release differs from the configured release.");
  return commit;
}

function command([method, target, ...extra]) {
  if (extra.length) throw new Error("Too many arguments.");
  if (["enable", "disable", "shadow-program"].includes(method) && target === undefined)
    return { method };
  if (!["GET", "POST", "PATCH", "PUT", "DELETE"].includes(method) || !target?.startsWith("/"))
    throw new Error("Invalid operator request.");
  if (/[#\s\\]/.test(target)) throw new Error("Invalid operator path.");
  const [path] = target.split("?");
  const segments = path.split("/").map(decodeURIComponent);
  if (segments.some((part) => part === "." || part === ".." || /[/\\\p{Cc}]/u.test(part)))
    throw new Error("Invalid path segment.");
  const adminApi = /^\/api\/admin(?:\/|$)/.test(path);
  const adminPages = method === "GET" && /^\/admin(?:\/|$)/.test(path);
  if (!adminApi && !adminPages) throw new Error("Only administrative routes are supported.");
  const query = target.slice(path.length);
  const pathname = path.endsWith("/") ? path : `${path}/`;
  return { method, pathname, query };
}

function audit(tx, action, actorId, detail) {
  return tx.orm.public.AdminAuditEntry.create({
    actorId,
    actorLabel: OPERATOR_ID,
    action: `admin.operator.${action}`,
    detail,
  });
}

async function locked({ database, lockInTransaction }, operation) {
  return database.transaction(async (tx) => {
    await lockInTransaction(tx, OPERATOR_ID);
    const user = await tx.orm.public.User.where({ id: OPERATOR_ID }).first();
    if (user && !isOperatorIdentity(user)) throw new Error("Operator identity conflict.");
    return operation(tx, user);
  });
}

async function setOperatorEnabled(connection, enabled) {
  return locked(connection, async (tx, user) => {
    const { Session, User } = tx.orm.public;
    if (!user && !enabled) return;
    if (user?.role === "ADMIN" && enabled) return;
    if (user && !["ADMIN", "USER"].includes(user.role)) throw new Error("Operator role conflict.");
    if (!user) {
      await User.create({ id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" });
    } else {
      await User.where({ id: OPERATOR_ID }).updateFirst({ role: enabled ? "ADMIN" : "USER" });
      await Session.where({ userId: OPERATOR_ID }).deleteAndCount();
    }
    if (enabled || user?.role === "ADMIN")
      await audit(tx, enabled ? "enabled" : "disabled", OPERATOR_ID, { enabled });
  });
}

async function runningRelease() {
  const port = Number(process.env.PORT ?? 3100);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid local port.");
  const loopback = `http://127.0.0.1:${port}`;
  const deployment = await expectedRelease();
  if (deployment !== undefined) {
    const health = await fetch(`${loopback}/api/health/deployment/`, {
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (!health.ok || (await health.json()).commit !== deployment)
      throw new Error("The running web release differs from the operator release.");
  }

  return { loopback, deployment };
}

async function shadowProgram(connection) {
  if (process.stdout.isTTY || fstatSync(1).isFile())
    throw new Error("A private output pipe is required.");
  const { inspectProgramShadow, programShadowInput } =
    await import("../lib/ingestion/recipes/shadow.ts");
  const bytes = await readBytes(process.stdin, 4096);
  const { release, ...input } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const pins = programShadowInput.parse(input);
  const { deployment } = await runningRelease();
  if (!/^[0-9a-f]{40}$/.test(deployment) || deployment !== release)
    throw new Error("The release pin does not match.");
  const detail = {
    method: "shadow-program",
    sourceId: pins.sourceId,
    revision: pins.revision,
    deployment,
  };
  await locked(connection, async (tx, user) => {
    if (user?.role !== "ADMIN") throw new Error("The automation administrator is disabled.");
    await audit(tx, "dispatched", user.id, detail);
  });
  let result;
  let enabled;
  try {
    const shadow = await inspectProgramShadow(connection.database, OPERATOR_ID, pins);
    if ((await runningRelease()).deployment !== deployment) throw new Error("The release changed.");
    result = shadow;
  } finally {
    enabled = await locked(connection, async (tx, user) => {
      const status = user?.role === "ADMIN" ? (result?.status ?? "failed") : "revoked";
      await audit(tx, "finished", OPERATOR_ID, { ...detail, status });
      return user?.role === "ADMIN";
    });
  }
  if (!enabled) throw new Error("The automation administrator is disabled.");
  process.stdout.write(JSON.stringify({ deployment, ...result }) + "\n");
  if (result.status !== "captured") process.exitCode = 3;
}

async function sendAdminRequest(connection, { method, pathname, query }) {
  const origin = new URL(process.env.APP_URL).origin;
  if (!/^https?:\/\//.test(origin)) throw new Error("Invalid application origin.");
  const recipe = method === "POST" && pathname === "/api/admin/importer-recipes/";
  const limit = recipe ? RECIPE_REQUEST_BYTES : 5 * 1024 * 1024;
  const bytes = method === "GET" ? undefined : await readBytes(process.stdin, limit);
  const body = bytes?.length ? bytes : undefined;
  const command = body && JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  const repair =
    recipe &&
    (command?.operation === "inspectProgramRepairEvent" ||
      command?.operation === "applyProgramRepairEvent" ||
      command?.operation === "inspectProgramRevision" ||
      command?.operation === "applyProgramRevision" ||
      (command?.operation === "select" && typeof command.reviewedPageRepairCaseId === "string"));
  const responseLimit =
    recipe && ["inspectProgramRepairEvent", "inspectProgramRevision"].includes(command?.operation)
      ? REPAIR_RESPONSE_BYTES
      : 32 * 1024 * 1024;
  const { loopback } = await runningRelease();
  const token = newSessionToken();
  const { id } = await locked(connection, async (tx, user) => {
    if (user?.role !== "ADMIN") throw new Error("The automation administrator is disabled.");
    const now = new Date();
    const { Session } = tx.orm.public;
    await Session.where({ userId: OPERATOR_ID })
      .where((session) => session.expiresAt.lte(now))
      .deleteAndCount();
    await audit(tx, "dispatched", user.id, { method, pathname });
    return Session.select("id").create({
      userId: user.id,
      tokenHash: operatorTokenHash(token),
      createdAt: now,
      expiresAt: new Date(now.getTime() + OPERATOR_SESSION_MS),
    });
  });
  let status = null;
  try {
    const headers = { origin, cookie: `${OPERATOR_COOKIE}=${token}` };
    if (body) headers["content-type"] = "application/json";
    const timeout = repair ? REPAIR_HTTP_MS : recipe ? PROGRAM_HTTP_MS : requestTimeout;
    const url = loopback + pathname + query;
    const options = { method, headers, body, signal: AbortSignal.timeout(timeout) };
    // Repair can exceed fetch's default header deadline. Keep the loopback redirect prohibition.
    const response = repair
      ? await requestLoopback(url, { ...options, headersTimeout: timeout, bodyTimeout: timeout })
      : await fetch(url, { ...options, redirect: "error" });
    status = response.statusCode ?? response.status;
    if (repair && status >= 300 && status < 400) {
      response.body.destroy();
      throw new Error("Unexpected operator redirect");
    }
    const output = response.body
      ? (await readBytes(response.body, responseLimit)).toString("utf8")
      : "";
    return { status, output };
  } finally {
    await connection.database.transaction(async (tx) => {
      await tx.orm.public.Session.where({ id, userId: OPERATOR_ID }).deleteAndCount();
      await audit(tx, "finished", OPERATOR_ID, { method, pathname, status });
    });
  }
}

let connection;
function fail() {
  console.error(
    "Automation administrator command failed. Before retrying a write, check its receipt.",
  );
  process.exitCode = 1;
}

try {
  const request = command(process.argv.slice(2));
  // Loading Prisma takes about half a second, so an invalid command ends before it.
  connection = await import("../lib/database.ts");
  if (request.method === "shadow-program") {
    await shadowProgram(connection);
  } else if (request.pathname) {
    const { status, output } = await sendAdminRequest(connection, request);
    if (output) console.log(output);
    process.exitCode = status >= 200 && status < 300 ? 0 : 3;
  } else {
    const enabled = request.method === "enable";
    if (enabled) await expectedRelease();
    await setOperatorEnabled(connection, enabled);
    console.log(JSON.stringify({ actor: OPERATOR_ID, enabled }));
  }
} catch {
  fail();
} finally {
  try {
    await connection?.closeDatabase();
  } catch {
    fail();
  }
}
