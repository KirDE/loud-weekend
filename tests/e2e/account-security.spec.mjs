import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { expect as defaultExpect, test } from "@playwright/test";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { newSessionToken, SESSION_COOKIE, sessionTokenHash } from "../../lib/session-token.ts";
import { chooseLanguage } from "../support/browser-language.mjs";

// The development server compiles every route on its first request.
const expect = defaultExpect.configure({ timeout: 20_000 });
const db = createPrismaClient();
const origin = "http://localhost:3245";
const password = "Synthetic account password";
const prefix = "account-security-";
const recentSignIn = "Sign out and sign in again before you change how you sign in.";

test.beforeAll(() => {
  if (!/(?:test|integration)/i.test(new URL(process.env.DATABASE_URL ?? "none:").pathname))
    throw new Error("A test DATABASE_URL is required");
});
test.afterAll(async () => {
  await db.user.deleteMany({ where: { email: { startsWith: prefix } } });
  await db.$disconnect();
});

const createAccount = (data) =>
  db.user.create({ data: { email: `${prefix}${randomUUID()}@example.test`, ...data } });

const passkey = () => ({
  id: randomUUID(),
  userHandle: "synthetic-user-handle",
  publicKey: Buffer.from("synthetic"),
  transports: [],
  deviceType: "singleDevice",
});

async function signIn(context, userId, minutesAgo = 0) {
  const token = newSessionToken();
  const now = Date.now();
  await context.addCookies([{ name: SESSION_COOKIE, value: token, url: origin }]);
  return db.session.create({
    data: {
      userId,
      tokenHash: sessionTokenHash(token),
      createdAt: new Date(now - minutesAgo * 60_000),
      expiresAt: new Date(now + 3600_000),
    },
  });
}

const send = (context, method, path, data, from = origin) =>
  context.request.fetch(`/api/auth/${path}/`, { method, data, headers: { origin: from } });

test("an account owner adds and removes a passkey, changes the password and ends sessions", async ({
  browser,
  context,
  page,
}) => {
  test.slow();
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  const user = await createAccount({ passwordHash: bcrypt.hashSync(password, 4) });
  const other = await browser.newContext({ baseURL: origin });
  const session = await signIn(context, user.id);
  await signIn(other, user.id);

  // The first compilation of the route may take longer than the menu waits for the session.
  expect((await context.request.get("/api/auth/me/")).status()).toBe(200);
  await page.goto("/about/");
  await page.getByRole("button", { name: user.email }).click();
  await page.getByRole("link", { name: "Sign-in and security" }).click();
  const security = page.getByRole("region", { name: "Sign-in and security" });
  const outcome = security.getByRole("status");

  await security.getByRole("button", { name: "Sign out all other devices" }).click();
  await expect(outcome).toHaveText("All other devices are signed out.");
  await expect(outcome).toBeFocused();
  expect((await other.request.get("/api/auth/me/")).status()).toBe(401);
  expect((await context.request.get("/api/auth/me/")).status()).toBe(200);

  const add = security.getByRole("button", { name: "Add a passkey" });
  const remove = security.getByRole("button", { name: "Remove passkey 1" });
  await add.click();
  await expect(outcome).toHaveText("The passkey is added.");
  await expect(remove).toBeVisible();
  await add.click();
  await expect(security.getByRole("alert")).toHaveText(
    "This device already has a passkey for your account.",
  );
  await context.clearCookies();
  await page.reload();
  await page.getByRole("main").getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Sign in with passkey" }).click();
  await expect(page.locator(".accountButton")).toHaveText(user.email);

  await signIn(other, user.id);
  const newPassword = `${password}, second edition`;
  await security.getByLabel("New password").fill(newPassword);
  await security.getByRole("button", { name: "Save new password" }).click();
  await expect(outcome).toHaveText("Your new password is saved. All other devices are signed out.");
  expect((await other.request.get("/api/auth/me/")).status()).toBe(401);
  const credentials = { email: user.email, password };
  expect((await send(other, "POST", "login", credentials)).status()).toBe(401);
  credentials.password = newPassword;
  expect((await send(other, "POST", "login", credentials)).status()).toBe(200);
  expect(await db.session.count({ where: { id: session.id } })).toBe(0);

  await remove.click();
  await expect(outcome).toHaveText("The passkey is removed.");
  await expect(remove).toHaveCount(0);
  expect(await db.passkey.count({ where: { userId: user.id } })).toBe(0);
  await other.close();
});

test("changes of the sign-in methods need the own origin, a session and a recent sign-in", async ({
  browser,
  context,
  page,
}) => {
  const key = passkey();
  const user = await createAccount({
    passwordHash: "unchanged",
    passkeys: { create: key },
    googleIdentity: { create: { subject: randomUUID() } },
  });
  const changes = [
    ["PUT", "password", { password }],
    ["DELETE", "passkey", { id: key.id }],
    ["POST", "passkey/add/options"],
    ["DELETE", "google"],
  ];
  const others = ["DELETE", "sessions"];
  const guest = await browser.newContext({ baseURL: origin });
  const other = await browser.newContext({ baseURL: origin });
  await signIn(context, user.id, 11);
  await signIn(other, user.id);
  for (const change of [...changes, others]) {
    expect((await send(guest, ...change)).status(), change[1]).toBe(401);
    const [method, path, data] = change;
    const foreign = await send(context, method, path, data, "https://foreign.example");
    expect(foreign.status(), path).toBe(403);
  }
  for (const change of changes) {
    const response = await send(context, ...change);
    expect(response.status(), change[1]).toBe(403);
    expect(await response.json()).toEqual({ error: recentSignIn });
  }
  const stored = { include: { googleIdentity: true, passkeys: true, sessions: true } };
  const unchanged = await db.user.findUniqueOrThrow({ where: { id: user.id }, ...stored });
  expect(unchanged.passwordHash).toBe("unchanged");
  expect(unchanged.passkeys).toHaveLength(1);
  expect(unchanged.googleIdentity).not.toBeNull();
  expect(unchanged.sessions).toHaveLength(2);

  for (const [language, message] of [
    ["de", "Melde dich ab und erneut an, bevor du deine Anmeldung änderst."],
    ["ru", "Чтобы изменить способы входа, выйдите и войдите снова."],
  ]) {
    await chooseLanguage(page, language);
    await page.goto("/account-data/");
    await page.getByRole("button", { name: /Google/ }).click();
    await expect(page.getByRole("main").getByRole("alert")).toHaveText(message);
  }

  // Ending other sessions grants nothing, so an older session may do it.
  expect((await send(context, ...others)).status()).toBe(204);
  expect(await db.session.count({ where: { userId: user.id } })).toBe(1);

  // A passkey request belongs to the session that started it.
  await signIn(context, user.id);
  expect((await send(context, "POST", "passkey/add/options")).status()).toBe(200);
  await signIn(context, user.id);
  const moved = await send(context, "POST", "passkey/add/verify", { id: "synthetic" });
  expect(await moved.json()).toEqual({
    error: "Passkey registration expired. Please try again.",
  });
  await Promise.all([guest.close(), other.close()]);
});

test("the last usable sign-in method stays, also when two removals arrive together", async ({
  context,
}) => {
  const keys = [passkey(), passkey()];
  const user = await createAccount({
    passkeys: { create: keys },
    googleIdentity: { create: { subject: randomUUID() } },
  });
  const passkeys = () => db.passkey.findMany({ where: { userId: user.id } });
  await signIn(context, user.id);

  // Google sign-in is off here, so the Google link does not count.
  const removals = await Promise.all(
    keys.map(({ id }) => send(context, "DELETE", "passkey", { id })),
  );
  expect(removals.map((response) => response.status()).sort()).toEqual([204, 409]);
  const [last, ...none] = await passkeys();
  expect(none).toEqual([]);
  expect((await send(context, "DELETE", "google")).status()).toBe(204);
  expect(await db.googleIdentity.count({ where: { userId: user.id } })).toBe(0);

  const stranger = await createAccount({ passkeys: { create: [passkey(), passkey()] } });
  const [foreignKey] = await db.passkey.findMany({ where: { userId: stranger.id } });
  await send(context, "DELETE", "passkey", { id: foreignKey.id });
  expect(await db.passkey.count({ where: { userId: stranger.id } })).toBe(2);

  expect((await send(context, "PUT", "password", { password })).status()).toBe(204);
  expect((await send(context, "DELETE", "passkey", { id: last.id })).status()).toBe(204);
  expect(await passkeys()).toEqual([]);
});

test("registration refuses passwords over 72 bytes and says that a lost one cannot be reset", async ({
  context,
  page,
}) => {
  const email = `${prefix}${randomUUID()}@example.test`;
  await chooseLanguage(page, "ru");
  await page.goto("/about/");
  await page.getByRole("button", { name: "Аккаунт", exact: true }).click();
  await page.getByRole("tab", { name: "Создать аккаунт" }).click();
  await page.getByLabel("Эл. почта").fill(email);
  const field = page.getByLabel("Пароль");
  await expect(field).toHaveAccessibleDescription(/Забытый пароль нельзя сбросить/);
  await field.fill("я".repeat(37));
  await page.getByRole("button", { name: "Создать аккаунт", exact: true }).click();
  await expect(page.getByRole("region", { name: "Аккаунт" }).getByRole("alert")).toContainText(
    "Пароль слишком длинный",
  );
  expect(await db.user.count({ where: { email } })).toBe(0);
  const longest = { email, password: "я".repeat(36) };
  expect((await send(context, "POST", "register", longest)).status()).toBe(201);
  const change = await send(context, "PUT", "password", { password: "x".repeat(73) });
  expect(change.status()).toBe(400);

  const old = { password: "x".repeat(128) };
  const existing = await createAccount({ passwordHash: bcrypt.hashSync(old.password, 4) });
  const login = await send(context, "POST", "login", { ...old, email: existing.email });
  expect(login.status()).toBe(200);
});
