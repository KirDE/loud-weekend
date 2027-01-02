import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { newSessionToken, SESSION_COOKIE, sessionTokenHash } from "../../lib/session-token.ts";
import { artist, festival } from "../support/catalog.ts";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { seedCatalog } from "../support/seed-catalog.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const first = {
  ...festival,
  slug: "selection-first",
  name: "Selection First",
  city: "First City",
  officialUrl: "https://first.example.test/",
  headliners: ["First Headliner"],
};
const second = {
  ...festival,
  slug: "selection-second",
  name: "Selection Second",
  country: "Austria",
  countryCode: "AT",
  city: "Second City",
  startDate: "2027-08-05",
  endDate: "2027-08-07",
  officialUrl: "https://second.example.test/",
  headliners: ["Second Headliner", "One Act, One Billing"],
};
const names = [...first.headliners, ...second.headliners];
const removeFixtures = async () => {
  await db.festival.deleteMany({ where: { slug: { in: [first.slug, second.slug] } } });
  await db.artist.deleteMany({ where: { name: { in: names } } });
};

test.beforeAll(async () => {
  await removeFixtures();
  await seedCatalog(db, {
    festivals: [first, second],
    artists: names.map((name) => ({
      ...artist,
      name,
      slug: name.toLowerCase().replace(/[^a-z]+/g, "-"),
    })),
    editions: [first, second].map((item) => ({ ...item, recordState: "current" })),
    playlists: {},
  });
  await db.festivalEdition.updateMany({
    where: { festival: { slug: second.slug } },
    data: { status: "PARTIAL" },
  });
});
test.afterAll(async () => {
  await removeFixtures();
  await db.$disconnect();
});

test("switching the festival shows and saves only its own values", async ({ page, baseURL }) => {
  const email = "browser-onboarding-editor@example.test";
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
  const saved = [];
  await page.route(/\/api\/admin\/?$/, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    saved.push(route.request().postDataJSON());
    await route.fulfill({ status: 201, json: { revision: saved.length } });
  });

  await page.goto("/admin/");
  await expect(page.locator(".adminRole")).toContainText(email);
  const open = (name) => page.getByRole("button", { name }).click();
  const panel = page.locator(".editorGrid .adminPanel").first();
  const field = (name) => panel.getByLabel(name, { exact: true });
  const selection = panel.getByRole("combobox", { name: "Festival", exact: true });
  const headliners = panel.getByRole("textbox", { name: "Headliners, one per line", exact: true });
  const saveFestival = page.getByRole("button", { name: "Save festival draft" });
  const saveLinks = page.getByRole("button", { name: "Save links draft" });
  const playlist = page.getByLabel("Playlist URL", { exact: true });
  const choose = async ({ slug }) => {
    await selection.focus();
    await selection.selectOption(slug);
    await expect(selection).toBeFocused();
  };
  const expectFestival = async (item, status) => {
    await expect(selection).toHaveValue(item.slug);
    await expect(field("Name")).toHaveValue(item.name);
    await expect(panel.getByRole("combobox", { name: "Status", exact: true })).toHaveValue(status);
    await expect(field("City")).toHaveValue(item.city);
    await expect(panel.getByRole("combobox", { name: "Country", exact: true })).toHaveValue(
      item.countryCode,
    );
    await expect(field("Start date")).toHaveValue(item.startDate);
    await expect(field("End date")).toHaveValue(item.endDate);
    await expect(headliners).toHaveValue(item.headliners.join("\n"));
    await expect(saveFestival).toBeDisabled();
  };

  await open("Festivals & artists");
  await choose(first);
  await field("City").fill("Unsaved first city");
  await field("Start date").fill("2027-06-09");
  await choose(second);
  await expectFestival(second, "partial");
  await headliners.press("ControlOrMeta+End");
  await headliners.pressSequentially("\nNew Act");
  await saveFestival.click();
  await expect(page.locator(".adminNotice")).toContainText("persisted and queued");
  expect(saved.pop()).toEqual({
    resourceKind: "festival",
    resourceKey: second.slug,
    baseRevision: 0,
    values: { headliners: "Second Headliner\nOne Act, One Billing\nNew Act" },
  });

  // An unsaved edit stays visible when the editor only looks at another section.
  await field("City").fill("Unsaved second city");
  const cleared = panel.getByText("clears the stored coordinates 50, 10.");
  await expect(cleared).toBeVisible();
  // The muted text of other notes is unreadable on this light background in the dark theme.
  await expect(cleared).toHaveCSS("color", "rgb(139, 55, 0)");
  await open("Links & assets");
  await expect(field("Official URL")).toHaveValue(second.officialUrl);
  await field("Tickets URL").fill("https://tickets.second.example.test/");
  await open("Festivals & artists");
  await expect(field("City")).toHaveValue("Unsaved second city");
  await open("Links & assets");
  await expect(field("Tickets URL")).toHaveValue("https://tickets.second.example.test/");

  // Both sections share one selection, so a switch in either one discards both drafts.
  await choose(first);
  await expect(field("Official URL")).toHaveValue(first.officialUrl);
  await expect(field("Tickets URL")).toHaveValue("");
  await expect(saveLinks).toBeDisabled();
  await open("Festivals & artists");
  await expectFestival(first, "confirmed");
  await open("Links & assets");
  await field("Official URL").fill("https://first.example.test/new/");
  await playlist.fill("https://playlist.first.example.test/");
  await open("Festivals & artists");
  await choose(second);
  await open("Links & assets");
  await expect(field("Official URL")).toHaveValue(second.officialUrl);
  await expect(saveLinks).toBeDisabled();
  await expect(playlist).toHaveValue("");
  expect(saved).toEqual([]);
});
