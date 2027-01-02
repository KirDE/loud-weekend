import { expect, test } from "@playwright/test";

const storageKey = "festival-radar-planner-v1";
const zloty = { currency: "PLN", people: 2, nights: 1, days: 1, ticket: 50000 };
const pounds = { currency: "GBP", people: 1, nights: 1, days: 1, ticket: 2500 };

async function openPlanner(page, tripBudgets) {
  await page.goto("/planner/budget/");
  await page.evaluate(
    ([key, value]) => localStorage.setItem(key, value),
    [storageKey, JSON.stringify({ tripBudgets })],
  );
  await page.reload();
  return budgetSection(page);
}

function budgetSection(page) {
  const budget = page.getByRole("region", { name: "Trip budgets" });
  return {
    budget,
    edition: budget.getByLabel("Festival edition"),
    currency: budget.getByRole("combobox", { name: /^Currency/ }),
    ticket: budget.getByLabel("Ticket per person", { exact: true }),
    travel: budget.getByLabel("Travel for the group", { exact: true }),
    total: budget.locator("output"),
    save: budget.getByRole("button", { name: "Save estimate" }),
  };
}

const savedBudgets = (page) =>
  page.evaluate((key) => JSON.parse(localStorage.getItem(key)).tripBudgets, storageKey);

test("a reopened estimate keeps its currency when it is saved again or edited", async ({
  page,
}) => {
  const saved = { "synthetic-fest:2027": zloty, "synthetic-west:2027": pounds };
  const { budget, edition, currency, travel, total, save } = await openPlanner(page, saved);
  await edition.selectOption("synthetic-fest:2027");
  await expect(total).toHaveText(/PLN\s1,000\.00/);
  await expect(currency).toHaveValue("PLN");
  await save.click();
  await expect(budget.getByText("Estimate saved.")).toBeVisible();
  expect(await savedBudgets(page)).toEqual(saved);

  await edition.selectOption("synthetic-west:2027");
  await expect(total).toHaveText("£25.00");
  await expect(currency).toHaveValue("GBP");
  await travel.fill("10");
  await expect(total).toHaveText("£35.00");
  await expect(currency).toHaveValue("GBP");
});

test("another tab replaces an open form only when it saves the same estimate", async ({
  context,
  page,
}) => {
  const { budget, edition, currency, ticket, travel, total } = await openPlanner(page, {
    "synthetic-fest:2027": zloty,
  });
  await edition.selectOption("synthetic-fest:2027");
  await ticket.fill("777");
  await travel.fill("55");

  const otherPage = await context.newPage();
  await otherPage.goto("/planner/budget/");
  const other = budgetSection(otherPage);
  await other.edition.selectOption("synthetic-west:2027");
  await other.ticket.fill("5");
  await other.save.click();
  await expect(budget.locator("li", { hasText: "Synthetic West" })).toContainText("5.00");
  await expect(ticket).toHaveValue("777");
  await expect(travel).toHaveValue("55");
  await expect(total).toHaveText(/PLN\s1,609\.00/);

  await other.edition.selectOption("synthetic-fest:2027");
  await other.currency.selectOption("GBP");
  await other.ticket.fill("30");
  await other.save.click();
  await expect(ticket).toHaveValue("30.00");
  await expect(travel).toBeEmpty();
  await expect(currency).toHaveValue("GBP");
  await expect(total).toHaveText("£60.00");
});
