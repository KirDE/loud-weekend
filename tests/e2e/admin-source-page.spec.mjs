import { randomUUID } from "node:crypto";
import { expect as baseExpect, test } from "@playwright/test";
import { LANGUAGE_PREFERENCE_KEY } from "../../lib/language-preference.ts";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { newSessionToken, SESSION_COOKIE, sessionTokenHash } from "../../lib/session-token.ts";
import { createCheckedSource } from "../support/checked-source.ts";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
// The development server answers late while it compiles a route or the machine is busy.
const expect = baseExpect.configure({ timeout: 30_000 });
const db = createPrismaClient();
const at = new Date(Date.now() - 3_600_000);
let failing;
let working;

test.beforeAll(async () => {
  failing = await createCheckedSource(db, `source-page-failing-${randomUUID()}`);
  working = await createCheckedSource(db, `source-page-working-${randomUUID()}`);
  for (const { sourceId, editionId, origin, select } of [failing, working]) {
    const binding = {
      version: 1,
      bindingId: "checked-page",
      revision: 1,
      origin,
      entryPath: "/",
      documentPaths: ["/"],
      editionYear: 2027,
    };
    const recipe = {
      version: 2,
      recipeId: "checked-page",
      revision: 1,
      engine: "quickjs-wasm-v1",
      source: "function parse() { return {}; }",
    };
    await db.importerRecipeDraft.create({
      data: { sourceId, editionId, revision: 1, binding, recipe },
    });
    await select(1, null, 1);
  }
  const { sourceId } = failing;
  await db.festivalSource.update({
    where: { id: working.sourceId },
    data: { lastAttemptAt: at, lastSuccessAt: at },
  });
  await db.festivalSource.update({
    where: { id: sourceId },
    data: {
      consecutiveFailures: 1,
      failureStartedAt: at,
      lastAttemptAt: at,
      lastError: "fetch_error",
    },
  });
  const pin = { sourceId, revision: 1 };
  const pinId = randomUUID();
  await db.recipeAttemptPin.create({ data: { ...pin, id: pinId, generation: 1, claimedAt: at } });
  await db.recipeAttemptCost.create({
    data: {
      attemptPinId: pinId,
      finishedAt: at,
      outcome: "failed",
      reason: "http",
      requests: 1,
      responseBytes: 1,
    },
  });
  await db.adminAuditEntry.create({
    data: {
      actorLabel: "runtime:recipe-importer",
      action: "ingestion.recipe.collection-failed",
      resourceKey: sourceId,
      createdAt: at,
      metadata: {
        attemptPinId: pinId,
        failures: [{ stepId: "entry", reason: "http", status: 404 }],
      },
    },
  });
});
test.afterAll(async () => {
  const own = [failing, working];
  // Recipe drafts are immutable, so the sources stay disabled in the disposable database.
  await db.festivalSource.updateMany({
    where: { id: { in: own.map(({ sourceId }) => sourceId) } },
    data: { enabled: false },
  });
  await db.festival.deleteMany({
    where: { id: { in: own.map(({ source }) => source.festivalId) } },
  });
  await db.$disconnect();
});

async function signIn(context, baseURL, email, role) {
  const user = await db.user.upsert({
    where: { email },
    create: { email, role },
    update: { role },
  });
  const token = newSessionToken();
  await db.session.create({
    data: {
      userId: user.id,
      tokenHash: sessionTokenHash(token),
      expiresAt: new Date(Date.now() + 600_000),
    },
  });
  await context.addCookies([{ name: SESSION_COOKIE, value: token, url: baseURL }]);
}

test("an editor opens a source from Parser diagnostics and returns with the keyboard", async ({
  context,
  page,
  baseURL,
}) => {
  test.slow();
  await signIn(context, baseURL, "browser-editor@example.test", "EDITOR");
  await page.goto("/admin/");
  await expect(page.locator(".adminRole")).toBeVisible();
  await page.getByRole("button", { name: "Parser diagnostics" }).press("Enter");
  // Editions without dates or acts name the address of their source too.
  const entry = page.locator(`#source-${failing.sourceId}`);
  await expect(entry).toContainText(failing.origin.slice(8));
  await expect(page.getByRole("listitem").filter({ has: entry })).toContainText(
    "Failing · The page could not be fetched · Failures: 1",
  );
  await entry.press("Enter");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Checked festival 2027");
  await expect(
    page.getByText("entry: The page had to answer 200, but answered 404."),
  ).toBeVisible();
  await expect(page.getByText("Use moveSource for the registered address.")).toBeVisible();
  const back = page.getByRole("link", { name: "Back to Parser diagnostics" });
  await back.press("Enter");
  await expect(entry).toBeFocused();

  // A source without a failure is in a closed group, which opens again for the return.
  const quiet = page.locator(`#source-${working.sourceId}`);
  await expect(quiet).toBeHidden();
  await page.getByText("Sources without a failure").press("Enter");
  await quiet.press("Enter");
  await expect(page.getByRole("heading", { name: "Last 20 checks" })).toBeVisible();
  await back.press("Enter");
  await expect(quiet).toBeFocused();
  expect((await page.goto("/admin/sources/unknown/")).status()).toBe(404);
});

for (const language of ["en", "de", "ru"])
  test(`the list and the page of a source fit narrow and wide screens (${language})`, async ({
    context,
    page,
    baseURL,
  }) => {
    await signIn(context, baseURL, "browser-editor@example.test", "EDITOR");
    await context.addCookies([{ name: LANGUAGE_PREFERENCE_KEY, value: language, url: baseURL }]);
    for (const [path, shown] of [
      ["/admin/?section=diagnostics", page.locator(`#source-${failing.sourceId}`)],
      [`/admin/sources/${failing.sourceId}/`, page.getByText("Checked festival 2027")],
    ]) {
      await page.goto(path);
      await expect(page.locator("html")).toHaveAttribute("lang", language);
      await expect(shown).toBeVisible();
      for (const width of [320, 375, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
        expect(scrollWidth, `${path} ${width}`).toBeLessThanOrEqual(width);
      }
    }
  });

test("an ordinary user cannot open the page of a source", async ({ context, page, baseURL }) => {
  await signIn(context, baseURL, "browser-viewer@example.test", "USER");
  await page.goto(`/admin/sources/${failing.sourceId}/`);
  await expect(page).toHaveURL(/\/\?admin=forbidden$/);
});
