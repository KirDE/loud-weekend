import { LANGUAGE_KEY } from "../../lib/language-preference.ts";

/** The next pages open as for a visitor who chose this language earlier. */
export async function chooseLanguage(target, language) {
  const context = "context" in target ? target.context() : target;
  // The two hosts of the Playwright configurations.
  for (const domain of ["localhost", "127.0.0.1"])
    await context.addCookies([{ name: LANGUAGE_KEY, value: language, domain, path: "/" }]);
}
