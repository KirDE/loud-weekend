import { expect as baseExpect, test } from "@playwright/test";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { newSessionToken, SESSION_COOKIE, sessionTokenHash } from "../../lib/session-token.ts";
import { artist, festival } from "../support/catalog.ts";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { seedCatalog } from "../support/seed-catalog.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
// The development server answers late while it compiles a route or the machine is busy.
const expect = baseExpect.configure({ timeout: 30_000 });
const db = createPrismaClient();
const slug = "removal-fest";
const names = ["Removal Headliner", "Removal Kept Act", "Removal Withdrawn Act"];
const [headliner, kept, withdrawn] = names;
const fest = { ...festival, slug, headliners: [headliner], lineup: [kept, withdrawn] };
const removeFixtures = async () => {
  await db.adminChange.deleteMany({ where: { resourceKey: slug } });
  await db.adminDraft.deleteMany({ where: { resourceKey: slug } });
  await db.festival.deleteMany({ where: { slug } });
  await db.artist.deleteMany({ where: { name: { in: names } } });
};

test.beforeAll(async () => {
  await removeFixtures();
  await seedCatalog(db, {
    festivals: [fest],
    artists: names.map((name) => ({
      ...artist,
      name,
      slug: name.toLowerCase().replaceAll(" ", "-"),
    })),
    editions: [{ ...fest, recordState: "current" }],
    playlists: {},
  });
});
test.afterAll(async () => {
  await removeFixtures();
  await db.$disconnect();
});

test("an editor queues the removal of an act with its official page", async ({ page, baseURL }) => {
  test.slow();
  const email = "browser-onboarding-editor@example.test";
  const { id: userId } = await db.user.upsert({
    where: { email },
    create: { email, role: "EDITOR" },
    update: { role: "EDITOR" },
  });
  const token = newSessionToken();
  const expiresAt = new Date(Date.now() + 600_000);
  await db.session.create({ data: { userId, tokenHash: sessionTokenHash(token), expiresAt } });
  await page.context().addCookies([{ name: SESSION_COOKIE, value: token, url: baseURL }]);

  await page.goto("/admin/");
  await expect(page.locator(".adminRole")).toContainText(email);
  await page.getByRole("button", { name: "Festivals & artists" }).click();
  await page.getByRole("combobox", { name: "Festival", exact: true }).selectOption(slug);
  const lineup = page.getByRole("textbox", { name: "Other acts, one per line" });
  const notice = page.getByRole("textbox", { name: "Official page about the removed acts" });
  const save = page.getByRole("button", { name: "Save festival draft" });
  await expect(lineup).toHaveValue(`${kept}\n${withdrawn}`);
  await expect(notice).toHaveCount(0);

  await lineup.fill(kept);
  await expect(notice).toHaveAccessibleDescription(
    new RegExp(`Removed by this draft: ${withdrawn}\\. Enter a page on the official festival site`),
  );
  await save.click();
  await expect(page.locator(".adminNotice")).toContainText("Check the supplied values");
  await lineup.press("Tab");
  await expect(notice).toBeFocused();
  const noticeUrl = `${fest.officialUrl}withdrawn/`;
  await page.keyboard.type(noticeUrl);
  await save.click();
  await expect(page.locator(".adminNotice")).toContainText("persisted and queued");

  await page.reload();
  const card = page.getByRole("article", { name: `${slug} · lineup` });
  await expect(card).toContainText(`Removed by this draft: ${withdrawn}.`);
  await expect(card.getByRole("link", { name: noticeUrl })).toHaveAttribute("href", noticeUrl);
});
