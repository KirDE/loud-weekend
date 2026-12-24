import { expect, test } from "@playwright/test";

const api = "**/api/group-trips/**";
const summary = { id: "synthetic-trip", title: "Fixture trip" };
const edition = { id: "synthetic-option", name: "Synthetic Fest", year: 2027 };
const index = { trips: [summary], editions: [edition] };
const trip = {
  ...summary,
  role: "OWNER",
  options: [
    {
      editionId: edition.id,
      slug: "synthetic-fest",
      name: edition.name,
      year: edition.year,
      officialUrl: "https://festival.example.test/",
      countryCode: "DE",
      ticketStatus: "unknown",
      ownVote: null,
      tally: {},
      comments: [],
    },
  ],
};
const syntheticCode = "x".repeat(43);

async function mount(page, route) {
  await page.route(api, route);
  await page.goto("/group-trips/");
  const open = page.getByRole("combobox", { name: "Open group trip" });
  await open.selectOption(summary.id);
  await expect(page.getByRole("region", { name: summary.title })).toBeVisible();
}

test("an acknowledged invite survives a failed GET and retry never posts again", async ({
  page,
}) => {
  let posts = 0;
  let tripReads = 0;
  await mount(page, (route) => {
    if (route.request().method() === "POST") {
      posts++;
      return route.fulfill({ status: 201, json: { secret: syntheticCode } });
    }
    if (!new URL(route.request().url()).searchParams.has("trip")) {
      return route.fulfill({ json: index });
    }
    if (++tripReads === 2) return route.fulfill({ status: 503, json: {} });
    return route.fulfill({ json: trip });
  });
  const invite = page.getByRole("button", { name: "Create invitation" });
  await invite.click();
  await expect(
    page.getByText("The change was saved, but the trip could not be refreshed."),
  ).toBeVisible();
  const code = page
    .locator("input[readonly]")
    .and(page.getByRole("textbox", { name: "Invitation code" }));
  await expect(code).toHaveValue(syntheticCode);
  await expect(invite).toBeDisabled();
  await page.getByRole("button", { name: "Retry refresh" }).click();
  await expect(invite).toBeEnabled();
  await expect(
    page.getByRole("region", { name: summary.title }).getByLabel("Invitation code"),
  ).toHaveValue(syntheticCode);
  expect(posts).toBe(1);
  expect(tripReads).toBe(3);
});

test("an uncertain response locks writes until a read-only check; access revocation clears the trip", async ({
  page,
}) => {
  let posts = 0;
  let tripReads = 0;
  await mount(page, (route) => {
    if (route.request().method() === "POST") {
      posts++;
      return route.abort("failed");
    }
    if (!new URL(route.request().url()).searchParams.has("trip")) {
      return route.fulfill({ json: index });
    }
    if (++tripReads === 2) return route.fulfill({ status: 404, json: {} });
    return route.fulfill({ json: trip });
  });
  const invite = page.getByRole("button", { name: "Create invitation" });
  await invite.click();
  await expect(page.getByText(/may have been saved/)).toBeVisible();
  await expect(invite).toBeDisabled();
  await page.getByRole("button", { name: "Retry refresh" }).click();
  await expect(page.getByRole("region", { name: summary.title })).toHaveCount(0);
  expect(posts).toBe(1);
});

test("changing the active account discards an in-flight invite response", async ({ page }) => {
  let awaitingInvite;
  let releaseInvite;
  const pending = new Promise((resolve) => {
    releaseInvite = resolve;
  });
  const started = new Promise((resolve) => {
    awaitingInvite = resolve;
  });
  let signedIn = true;
  await mount(page, async (route) => {
    if (route.request().method() === "POST") {
      awaitingInvite();
      await pending;
      return route.fulfill({ status: 201, json: { secret: syntheticCode } });
    }
    if (!signedIn) return route.fulfill({ status: 401, json: {} });
    return route.fulfill({
      json: new URL(route.request().url()).searchParams.has("trip") ? trip : index,
    });
  });
  await page.getByRole("button", { name: "Create invitation" }).click();
  await started;
  signedIn = false;
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("loud-weekend-signed-out")));
  const late = page.waitForResponse(
    (res) => res.request().method() === "POST" && res.url().includes("/api/group-trips/"),
  );
  releaseInvite();
  await late;
  await expect(page.getByText("Sign in to create or join a group trip.")).toBeVisible();
  await expect(page.getByRole("region", { name: summary.title })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Invitation code" })).toHaveCount(0);
});

test("an outdated page asks before it removes a member who joined in the meantime", async ({
  page,
}) => {
  const pending = {
    id: "synthetic-invite",
    role: "VOTER",
    expiresAt: "2027-01-08T12:00:00.000Z",
    claimedAt: null,
    member: null,
  };
  let invites = [pending];
  const posted = [];
  await mount(page, (route) => {
    const request = route.request();
    if (request.method() === "POST") {
      const { confirmed } = request.postDataJSON();
      posted.push(confirmed);
      invites = confirmed
        ? []
        : [{ ...pending, claimedAt: "2027-01-02T12:00:00.000Z", member: "Alex" }];
      return route.fulfill(confirmed ? { json: { ok: true } } : { status: 409, json: {} });
    }
    const payload = new URL(request.url()).searchParams.has("trip") ? { ...trip, invites } : index;
    return route.fulfill({ json: payload });
  });
  const prompts = [];
  let answer = "dismiss";
  page.on("dialog", (dialog) => {
    prompts.push(dialog.message());
    return dialog[answer]();
  });
  await page.getByRole("button", { name: "Revoke", exact: true }).press("Enter");
  const revoke = page.getByRole("button", { name: "Revoke: Alex", exact: true });
  await expect(revoke).toBeFocused();
  await expect(page.getByText("Check the updated trip before repeating the change.")).toBeVisible();
  expect(prompts).toEqual([]);

  await revoke.press("Enter");
  await expect.poll(() => prompts).toEqual([expect.stringContaining("Remove Alex")]);
  await expect(revoke).toBeFocused();
  expect(posted).toEqual([false]);

  answer = "accept";
  await revoke.press("Enter");
  await expect(revoke).toHaveCount(0);
  expect(posted).toEqual([false, true]);
});

for (const kind of ["create", "accept", "comment"]) {
  test(`a confirmed ${kind} stays acknowledged when refresh fails`, async ({ page }) => {
    const posted = [];
    let failReadback = false;
    await mount(page, (route) => {
      const request = route.request();
      if (request.method() === "POST") {
        posted.push(request.postDataJSON().kind);
        failReadback = true;
        return route.fulfill({ json: kind === "comment" ? { ok: true } : { id: summary.id } });
      }
      if (failReadback) {
        failReadback = false;
        return route.fulfill({ status: 503, json: {} });
      }
      const payload = new URL(request.url()).searchParams.has("trip") ? trip : index;
      return route.fulfill({ json: payload });
    });
    if (kind === "create") {
      await page.getByLabel("Trip name").fill("A new fixture trip");
      await page.getByLabel("Choose up to 12 editions").selectOption(edition.id);
      await page.getByRole("button", { name: "Create trip" }).click();
    } else if (kind === "accept") {
      await page.locator("input[name=code]").fill(syntheticCode);
      await page.getByLabel(/^Your name in this trip/).fill("Fixture member");
      await page.getByRole("button", { name: "Join trip" }).click();
    } else {
      await page.getByText("Comments (0)", { exact: true }).click();
      await page.getByLabel("Write a comment").fill("Fixture comment");
      await page.getByRole("button", { name: "Post comment" }).click();
      await expect(page.getByLabel("Write a comment")).toHaveValue("");
    }
    await expect(
      page.getByText("The change was saved, but the trip could not be refreshed."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Retry refresh" }).click();
    await expect(page.getByRole("button", { name: "Retry refresh" })).toHaveCount(0);
    await expect(page.getByRole("region", { name: summary.title })).toBeVisible();
    expect(posted).toEqual([kind]);
  });
}
