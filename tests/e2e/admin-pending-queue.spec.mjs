import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { newSessionToken, SESSION_COOKIE, sessionTokenHash } from "../../lib/session-token.ts";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { storeEditionLifecycle } from "../support/stored-proposals.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const slug = "synthetic-fest";
const edition = { recordState: "CURRENT", festival: { slug } };
const email = "browser-onboarding-editor@example.test";
const minute = 60_000;
const newer = (index) => new Date(Date.UTC(2028, 0, 1) + index * minute);
const older = (index) => new Date(Date.UTC(2020, 0, 1) + index * minute);
const change = (afterValue, status, createdAt) => ({
  resourceKind: "ARTIST",
  resourceKey: "queue-artist",
  field: "biography",
  baseRevision: 0,
  beforeValue: "Stored text",
  afterValue,
  sourceEvidence: {},
  confidence: 100,
  status,
  createdAt,
});
const submission = (name, status, submittedAt) => ({
  publicReference: randomUUID(),
  fingerprint: randomUUID(),
  name,
  editionYear: 2027,
  officialUrl: "https://queue.example.test/",
  submitterHash: "queue-fixture",
  status,
  submittedAt,
});
const removeFixtures = async () => {
  await db.adminChange.deleteMany();
  await db.adminDraft.deleteMany();
  await db.adminResourceState.deleteMany();
  await db.festivalSubmission.deleteMany({ where: { submitterHash: "queue-fixture" } });
  await db.editionLifecycleProposalSnapshot.deleteMany({ where: { edition } });
};

test.beforeAll(removeFixtures);
test.afterAll(async () => {
  await removeFixtures();
  await db.$disconnect();
});

test.beforeEach(async ({ context, baseURL }) => {
  const user = await db.user.upsert({
    where: { email },
    create: { email, role: "EDITOR" },
    update: { role: "EDITOR" },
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
});

// The development server answers late while it compiles a route or the machine is busy.
const serverWait = { timeout: 30_000 };
const openAdmin = async (page) => {
  await page.goto("/admin/");
  await page.locator(".adminRole").waitFor(serverWait);
  await expect(page.locator(".adminRole")).toContainText(email);
};
const sectionButton = (page, name) => page.locator(".adminNav").getByRole("button", { name });

test("pending changes stay reachable behind newer decided and pending rows", async ({ page }) => {
  test.slow();
  await db.adminChange.createMany({
    data: [
      change("Oldest waiting text", "PENDING", older(0)),
      change("Oldest conflicting text", "CONFLICT", older(1)),
      ...Array.from({ length: 100 }, (_, i) => change(`Rejected ${i}`, "REJECTED", newer(i))),
    ],
  });
  await openAdmin(page);
  const badge = sectionButton(page, "Review queue").locator("b");
  const cards = page.locator("article.reviewCard");
  const filter = page.getByRole("combobox", { name: "Filter changes" });
  await expect(badge).toHaveText("1");
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText("Oldest waiting text");

  await filter.selectOption("Conflicts only");
  await expect(cards).toContainText("Oldest conflicting text", serverWait);
  await expect(cards).toHaveCount(1);
  await expect(badge).toHaveText("1");

  await filter.selectOption("Review history");
  await expect(cards).toHaveCount(100, serverWait);
  await expect(cards.first()).toContainText("Rejected 99");
  const pager = page.getByRole("navigation", { name: "Review queue" });
  await expect(pager).toContainText("1–100 / 101");
  await pager.getByRole("link", { name: "Next" }).press("Enter");
  await expect(cards).toHaveCount(1, serverWait);
  await expect(cards).toContainText("Oldest conflicting text");
  await expect(filter).toHaveValue("reviewed");
  // The last page has no Next link; keyboard users continue from the start of the list.
  const queue = page.getByRole("group", { name: "Review queue" });
  await expect(queue).toBeFocused();

  await db.adminChange.createMany({
    data: Array.from({ length: 101 }, (_, i) => change(`Waiting ${i}`, "PENDING", newer(i))),
  });
  await openAdmin(page);
  await expect(badge).toHaveText("102");
  await expect(pager).toContainText("1–100 / 102");
  await cards.first().getByRole("button", { name: "Reject" }).click();
  await expect(cards.first()).toContainText("rejected", serverWait);
  await expect(badge).toHaveText("101");
  // A decision shortens the queue, so the next page must not skip a waiting row.
  await pager.getByRole("link", { name: "Next" }).click();
  await expect(pager).toContainText("100–101 / 101", serverWait);
  await expect(cards).toHaveText([/Waiting 0"/, /Oldest waiting text/]);
  await expect(badge).toHaveText("101");

  // After a fully decided page the remaining rows fit on one page, which has no page links.
  await openAdmin(page);
  const reject = cards.getByRole("button", { name: "Reject" });
  await reject.evaluateAll(async (buttons) => {
    for (const button of buttons) {
      button.click();
      while (button.isConnected) await new Promise(requestAnimationFrame);
    }
  });
  await expect(badge).toHaveText("1");
  await pager.getByRole("link", { name: "Next" }).press("Enter");
  await expect(cards).toHaveCount(1, serverWait);
  await expect(cards).toContainText("Oldest waiting text");
  await expect(pager).toHaveCount(0);
  await expect(queue).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(reject).toBeFocused();
});

test("pending festival submissions come before newer decided ones", async ({ page }) => {
  await db.festivalSubmission.createMany({
    data: [
      submission("Oldest waiting festival", "PENDING", older(0)),
      submission("Oldest rejected festival", "REJECTED", older(1)),
      ...Array.from({ length: 100 }, (_, i) =>
        submission(`Decided festival ${i}`, i % 2 ? "APPROVED" : "REJECTED", newer(i)),
      ),
    ],
  });
  await openAdmin(page);
  const submissions = sectionButton(page, "Festival submissions");
  const pending = await db.festivalSubmission.count({ where: { status: "PENDING" } });
  await expect(submissions.locator("b")).toHaveText(String(pending));
  await submissions.click();
  await expect(
    page.getByRole("article").filter({ hasText: "Oldest waiting festival" }),
  ).toBeVisible();
  const pager = page.getByRole("navigation", { name: "Festival submissions" });
  await pager.getByRole("link", { name: "Next" }).click();
  await expect(
    page.getByRole("article").filter({ hasText: "Oldest rejected festival" }),
  ).toBeVisible();
  await expect(submissions).toHaveAttribute("aria-current", "page");
});

test("a resource keeps saving drafts after 100 newer resources changed", async ({ page }) => {
  const newerState = (_, i) => ({
    resourceKind: "ARTIST",
    resourceKey: `queue-artist-${i}`,
    revision: 1,
    values: {},
    updatedAt: newer(i),
  });
  await db.adminResourceState.createMany({
    data: [
      { resourceKind: "FESTIVAL", resourceKey: slug, revision: 3, values: {}, updatedAt: older(0) },
      ...Array.from({ length: 100 }, newerState),
    ],
  });
  await openAdmin(page);
  await sectionButton(page, "Festivals & artists").click();
  const panel = page.locator(".editorGrid .adminPanel").first();
  await panel.getByRole("combobox", { name: "Festival", exact: true }).selectOption(slug);
  await panel.getByLabel("City", { exact: true }).fill("Queue City");
  await page.getByRole("button", { name: "Save festival draft" }).click();
  await page.locator(".adminNotice").waitFor(serverWait);
  await expect(page.locator(".adminNotice")).toContainText("persisted and queued");
  const draft = await db.adminDraft.findFirstOrThrow({ where: { resourceKey: slug } });
  expect(draft.baseRevision).toBe(3);

  const revision = (query) => page.request.get(`/api/admin/?${query}`);
  const stored = await revision(`resourceKind=festival&resourceKey=${slug}`);
  expect(await stored.json()).toEqual({ revision: 3 });
  const untouched = await revision("resourceKind=festival&resourceKey=synthetic-alpine");
  expect(await untouched.json()).toEqual({ revision: 0 });
  expect((await revision("resourceKind=unknown&resourceKey=synthetic-alpine")).status()).toBe(400);
  expect((await revision("resourceKind=festival")).status()).toBe(400);
  await page.context().clearCookies();
  expect((await revision(`resourceKind=festival&resourceKey=${slug}`)).status()).toBe(403);
});

test("a refused address change stays pending and names the pause proposal", async ({ page }) => {
  test.slow();
  const officialUrl = "https://moved.example.test/";
  const { id: editionId } = await db.festivalEdition.findFirstOrThrow({ where: edition });
  await storeEditionLifecycle(db, { editionId });
  const address = { resourceKind: "LINK", resourceKey: slug, field: "officialUrl" };
  await db.adminChange.create({
    data: { ...change(officialUrl, "PENDING", newer(200)), ...address },
  });
  await openAdmin(page);
  const notice = page.locator(".adminNotice");
  const approve = page
    .locator("article.reviewCard")
    .filter({ hasText: officialUrl })
    .getByRole("button", { name: "Approve" });
  await approve.click();
  await notice.waitFor(serverWait);
  for (const [language, text] of [
    ["de", "Die offizielle URL lässt sich nicht ändern"],
    ["ru", "Официальный URL нельзя изменить"],
    ["en", "The official URL cannot change"],
  ]) {
    await page.locator(".adminLanguage select").selectOption(language);
    await expect(notice).toContainText(text);
  }
  await expect(approve).toBeEnabled();

  await notice.getByRole("button").click();
  await sectionButton(page, "Links & assets").click();
  await page.getByRole("combobox", { name: "Festival", exact: true }).selectOption(slug);
  await page.getByLabel("Official URL", { exact: true }).fill(officialUrl);
  await page.getByRole("button", { name: "Save links draft" }).click();
  await notice.waitFor(serverWait);
  await expect(notice).toContainText("The official URL cannot change");
});

test("a date that has to wait stays pending and names the other date", async ({
  page,
  baseURL,
}) => {
  const values = { startDate: "2027-06-17", endDate: "2027-06-19" };
  const { revision: baseRevision = 0 } =
    (await db.adminResourceState.findFirst({ where: { resourceKey: slug } })) ?? {};
  const saved = await page.request.post("/api/admin/", {
    headers: { origin: baseURL },
    data: { resourceKind: "festival", resourceKey: slug, baseRevision, values },
  });
  expect(saved.status()).toBe(201);
  await openAdmin(page);
  const approve = page
    .getByRole("article", { name: `${slug} · startDate` })
    .getByRole("button", { name: "Approve" });
  await approve.click();
  const notice = page.locator(".adminNotice");
  await notice.waitFor(serverWait);
  for (const [language, text] of [
    ["de", "Zuerst das andere Datum dieses Entwurfs freigeben"],
    ["ru", "Сначала подтвердите другую дату этого черновика"],
    ["en", "Approve the other date of this draft first"],
  ]) {
    await page.locator(".adminLanguage select").selectOption(language);
    await expect(notice).toContainText(text);
  }
  await expect(approve).toBeEnabled();
});
