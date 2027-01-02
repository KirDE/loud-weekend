import { expect, test } from "@playwright/test";

const copy = {
  en: [/Your email/, /once.*90 days/, "Send for editorial review"],
  de: [/Deine E-Mail/, /einmal.*90 Tagen/, "Zur redaktionellen Prüfung senden"],
  ru: [/Ваша почта/, /один раз.*90 дней/, "Отправить редакции"],
};
for (const [language, [label, use, button]] of Object.entries(copy))
  test(`the form explains and sends the optional reply address in ${language}`, async ({
    page,
    context,
    baseURL,
  }) => {
    await context.addCookies([{ name: "loud-weekend-language", value: language, url: baseURL }]);
    const sent = [];
    await page.route("**/api/submissions", async (route) => {
      sent.push(route.request().postDataJSON());
      await route.fulfill({ json: { accepted: true, reference: "synthetic-reference" } });
    });
    await page.goto("/submit/");
    const field = page.getByLabel(label);
    await expect(field).toHaveAccessibleDescription(use);
    await expect(field).not.toHaveAttribute("required");
    await page.locator('[name="name"]').fill("Synthetic Open Air");
    await page.locator('[name="officialUrl"]').fill("https://festival.example.test/");
    await page.locator('[name="year"]').fill("2027");
    await field.fill("no address");
    await page.getByRole("button", { name: button }).click();
    expect(sent).toEqual([]);
    await field.fill("visitor@example.test");
    await page.getByRole("button", { name: button }).click();
    await expect(page.locator(".submissionForm").getByRole("status")).toContainText(
      "synthetic-reference",
    );
    expect(sent).toMatchObject([{ replyEmail: "visitor@example.test", language }]);
  });
