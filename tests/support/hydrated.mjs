import { expect } from "@playwright/test";

/** Waits until React handles events of this element. A click before that moment has no effect. */
export async function hydrated(locator) {
  await expect
    .poll(() =>
      locator.evaluate((element) =>
        Object.keys(element).some((key) => key.startsWith("__reactProps")),
      ),
    )
    .toBe(true);
}
