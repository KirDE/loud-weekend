import { randomUUID } from "node:crypto";
import { expect as baseExpect, test } from "@playwright/test";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { newSessionToken, SESSION_COOKIE, sessionTokenHash } from "../../lib/session-token.ts";
import { artist, festival } from "../support/catalog.ts";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { seedCatalog } from "../support/seed-catalog.ts";
import { storeEditionLifecycle, storeTicketOffers } from "../support/stored-proposals.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
// The development server answers late while it compiles a route or the machine is busy.
const expect = baseExpect.configure({ timeout: 30_000 });
const db = createPrismaClient();
const email = "browser-onboarding-editor@example.test";
const first = { ...artist, slug: "focus-first-act", name: "Focus First Act" };
const second = { ...artist, slug: "focus-second-act", name: "Focus Second Act" };
const fest = { ...festival, slug: "focus-fest", headliners: [first.name, second.name] };
const storedUrl = "https://first-act.example.test/";
const at = (day) => new Date(Date.UTC(2028, 0, day));
const removeFixtures = async () => {
  await db.adminChange.deleteMany();
  await db.festivalSubmission.deleteMany({ where: { submitterHash: "focus-fixture" } });
  const edition = { festival: { slug: fest.slug } };
  await db.editionLifecycleReviewDecision.deleteMany({ where: { snapshot: { edition } } });
  await db.festival.deleteMany({ where: { slug: fest.slug } });
  await db.artist.deleteMany({ where: { slug: { in: [first.slug, second.slug] } } });
};

test.beforeAll(async () => {
  await removeFixtures();
  await seedCatalog(db, {
    festivals: [fest],
    artists: [first, second],
    editions: [{ ...fest, recordState: "current" }],
    playlists: {},
  });
  const { id: editionId } = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: fest.slug } },
  });
  await storeEditionLifecycle(db, { editionId });
  await storeTicketOffers(db, { editionId });
  const { id: artistId } = await db.artist.findUniqueOrThrow({ where: { slug: first.slug } });
  const site = { url: storedUrl, label: "Official site", source: "official" };
  await db.artistLink.create({ data: { artistId, ...site } });
  // An approval of the change with an outdated revision ends as a conflict.
  await db.adminChange.createMany({
    data: [
      ["Newest text", 0],
      ["Middle text", 0],
      ["Oldest text", 1],
    ].map(([afterValue, baseRevision], index) => ({
      resourceKind: "ARTIST",
      resourceKey: first.slug,
      field: "biography",
      baseRevision,
      beforeValue: "Stored text",
      afterValue,
      sourceEvidence: {},
      createdAt: at(9 - index),
    })),
  });
  // A waiting submission of another test would take the focus instead of the heading.
  await db.festivalSubmission.updateMany({
    where: { status: "PENDING" },
    data: { status: "REJECTED" },
  });
  await db.festivalSubmission.createMany({
    data: ["Newest festival", "Oldest festival"].map((name, index) => ({
      publicReference: randomUUID(),
      fingerprint: randomUUID(),
      name,
      editionYear: 2028,
      officialUrl: "https://focus.example.test/",
      submitterHash: "focus-fixture",
      submittedAt: at(9 - index),
    })),
  });
});
test.afterAll(async () => {
  await removeFixtures();
  await db.$disconnect();
});

test.beforeEach(async ({ page, baseURL }) => {
  test.slow();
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
  await page.context().addCookies([{ name: SESSION_COOKIE, value: token, url: baseURL }]);
  await page.goto("/admin/");
  await expect(page.locator(".adminRole")).toContainText(email);
});

test("an unsaved artist edit stays visible until the editor chooses an artist", async ({
  page,
}) => {
  const saved = [];
  await page.route(/\/api\/admin\/?$/, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    saved.push(route.request().postDataJSON());
    await route.fulfill({ status: 201, json: { revision: saved.length } });
  });
  const open = (name) => page.getByRole("button", { name, exact: true }).click();
  const choose = async (artist) => {
    await page.getByLabel("Find an artist").fill(artist.name);
    await open("Edit");
  };
  const name = page.getByLabel("Canonical name");
  const address = page.getByLabel("Official URL");
  const save = page.getByRole("button", { name: "Save artist draft" });

  await open("Festivals & artists");
  await choose(first);
  await expect(address).toHaveValue(storedUrl);
  await name.fill("Typed Act");
  await address.fill("https://typed-act.example.test/");
  await open("Links & assets");
  await open("Festivals & artists");
  await expect(name).toHaveValue("Typed Act");
  await expect(address).toHaveValue("https://typed-act.example.test/");
  await save.click();
  await expect(page.locator(".adminNotice")).toContainText("persisted and queued");
  expect(saved).toEqual([
    {
      resourceKind: "artist",
      resourceKey: first.slug,
      baseRevision: 0,
      values: { canonicalName: "Typed Act", officialUrl: "https://typed-act.example.test/" },
    },
  ]);

  // "Edit" starts from the stored values, for another artist and for the same one.
  await choose(second);
  await expect(name).toHaveValue(second.name);
  await expect(address).toHaveValue("");
  await expect(save).toBeDisabled();
  await name.fill("Discarded Act");
  await open("Edit");
  await expect(name).toHaveValue(second.name);
  await expect(save).toBeDisabled();
});

for (const [kind, section, title, texts] of [
  ["changes", "Review queue", "Detected changes", ["Newest text", "Middle text"]],
  [
    "submissions",
    "Festival submissions",
    "Festival submissions",
    ["Newest festival", "Oldest festival"],
  ],
])
  test(`a repeated press sends one decision for ${kind}`, async ({ page }) => {
    const sent = [];
    let answerFirst;
    const held = new Promise((resolve) => {
      answerFirst = resolve;
    });
    // Like the server, refuse a second decision for the same item.
    await page.route(`**/api/admin/${kind}/**`, async (route) => {
      const url = route.request().url();
      const repeated = sent.includes(url);
      sent.push(url);
      if (repeated) return route.fulfill({ status: 409, json: { code: "already_decided" } });
      if (sent.length === 1) await held;
      await route.fulfill({ json: {} });
    });
    await page.getByRole("button", { name: section }).click();
    const [first, second] = texts.map((text) =>
      page.locator("article.reviewCard").filter({ hasText: text }),
    );
    const approve = first.getByRole("button", { name: "Approve" });
    await approve.press("Enter");
    await approve.press("Enter");
    await first.getByRole("button", { name: "Reject" }).press("Enter");
    // Another card can still be decided, and its answer comes after every request above.
    await second.getByRole("button", { name: "Reject" }).press("Enter");
    await expect(second).toHaveClass("reviewCard rejected");
    expect(sent).toHaveLength(2);
    await expect(approve).toHaveAttribute("aria-disabled", "true");
    // The late answer leaves the focus where the editor has gone, also inside the same card.
    const elsewhere =
      kind === "changes"
        ? page.getByRole("button", { name: section })
        : first.getByRole("link").first();
    await elsewhere.focus();
    answerFirst();
    await expect(first).toHaveClass("reviewCard approved");
    await expect(elsewhere).toBeFocused();
    await expect(page.locator(".adminNotice")).toContainText("added to the audit trail");
    await page.getByRole("button", { name: "Dismiss" }).press("Enter");
    await expect(page.locator(".adminNotice")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: title })).toBeFocused();
  });

test("the edition and ticket reviews keep the keyboard focus", async ({ page }) => {
  for (const name of ["Edition review · focus-fest", "Ticket category review"]) {
    const card = page.locator("article").filter({ hasText: name });
    const load = card.getByRole("button").first();
    await load.press("Enter");
    await expect(card).toContainText("Pending review");
    await expect(load).toBeFocused();
    await card.getByRole("button", { name: "Reject proposal" }).press("Enter");
    await expect(card.getByRole("status")).toHaveText("Rejected");
    await expect(card).toBeFocused();
  }
});

test("a decision moves the keyboard focus on and is announced once", async ({ page }) => {
  const trail = "The decision was added to the audit trail.";
  const card = (text) => page.locator("article.reviewCard").filter({ hasText: text });
  const heard = [];
  const expectAnnounced = async (text) => {
    heard.push(text);
    await expect.poll(() => page.evaluate(() => window.announced)).toEqual(heard);
  };
  await page.evaluate(() => {
    window.announced = [];
    new MutationObserver((records) => {
      for (const { target, addedNodes } of records)
        if (target.closest("[role=status]"))
          for (const node of addedNodes) window.announced.push(node.firstChild?.textContent);
    }).observe(document.querySelector(".adminMain"), { childList: true, subtree: true });
  });

  await card("Middle text").getByRole("button", { name: "Reject" }).press("Enter");
  await expect(card("Middle text")).toContainText("rejected");
  await expect(card("Oldest text")).toBeFocused();
  await expectAnnounced(trail);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  // The skipped card above is the only one left.
  await expect(card("Newest text")).toBeFocused();
  await expectAnnounced("Conflict");

  // A failed decision keeps its buttons and the focus.
  const decision = "**/api/admin/changes/**";
  await page.route(decision, (route) => route.fulfill({ status: 500, json: {} }), { times: 1 });
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expectAnnounced(expect.stringContaining("Could not save the decision."));
  await expect(card("Newest text").getByRole("button", { name: "Reject" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Detected changes" })).toBeFocused();
  await expectAnnounced(trail);

  // The audit trail of a stored submission decision is permanent and would keep the fixtures.
  await page.route("**/api/admin/submissions/**", (route) => route.fulfill({ json: {} }));
  await page.getByRole("button", { name: "Festival submissions" }).click();
  await card("Newest festival").getByRole("button", { name: "Approve submission" }).press("Enter");
  await expect(card("Oldest festival")).toBeFocused();
  await expectAnnounced(trail);
  await page.keyboard.press("Tab");
  await expect(card("Oldest festival").getByRole("link")).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Festival submissions" })).toBeFocused();
  await expectAnnounced(trail);
});
