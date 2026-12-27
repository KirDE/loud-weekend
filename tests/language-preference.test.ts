import assert from "node:assert/strict";
import test from "node:test";
import {
  chooseLanguage,
  isLanguage,
  LANGUAGE_KEY,
  saveChoice,
  savedChoice,
} from "../lib/language-preference.ts";

test("the first of account setting, browser choice, Accept-Language and English decides", () => {
  assert.equal(chooseLanguage("ru", "de", "en"), "ru");
  assert.equal(chooseLanguage(null, "de", "ru"), "de");
  assert.equal(chooseLanguage(undefined, undefined, "ru-RU,ru;q=0.9,en;q=0.8"), "ru");
  assert.equal(chooseLanguage(undefined, undefined, null), "en");
  assert.equal(chooseLanguage("fr", "DE", "de"), "de");
});

test("Accept-Language selects the preferred supported language", () => {
  for (const [header, expected] of [
    ["de", "de"],
    ["DE-at", "de"],
    ["fr-FR,fr;q=0.9,de;q=0.7,ru;q=0.8", "ru"],
    ["en;q=0.4, de;q=0.5", "de"],
    ["de;q=0,ru;q=0.1", "ru"],
    ["de;q=x", "de"],
    ["den,fr", "en"],
    ["*", "en"],
    ["", "en"],
  ])
    assert.equal(chooseLanguage(null, undefined, header), expected, header);
});

test("only the three supported codes are a language", () => {
  for (const value of ["en", "de", "ru"]) assert.equal(isLanguage(value), true);
  for (const value of [null, undefined, "DE", "fr", "en; session=bad", "constructor"])
    assert.equal(isLanguage(value), false);
});

/** The two places of a choice. Each can be blocked by the settings of the browser. */
function browser(blocked: { storage?: boolean; cookie?: boolean } = {}) {
  const storage = new Map<string, string>();
  let cookie = "session=synthetic";
  const deny = (blocked?: boolean) => {
    if (blocked) throw new DOMException("Blocked", "SecurityError");
  };
  Object.assign(globalThis, {
    window: { location: { protocol: "https:" } },
    document: {
      get cookie() {
        deny(blocked.cookie);
        return cookie;
      },
      set cookie(value) {
        deny(blocked.cookie);
        cookie += "; " + value.split(";")[0];
        written.push(value);
      },
    },
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => (deny(blocked.storage), storage.get(key) ?? null),
      setItem: (key: string, value: string) => (deny(blocked.storage), storage.set(key, value)),
    },
  });
  const written: string[] = [];
  return { storage, written };
}

test("a choice is written to local storage and to a cookie that the server can read", () => {
  const { storage, written } = browser();
  assert.equal(savedChoice(), undefined);
  saveChoice("de");
  assert.equal(storage.get(LANGUAGE_KEY), "de");
  assert.deepEqual(written, [`${LANGUAGE_KEY}=de; Path=/; Max-Age=31536000; SameSite=Lax; Secure`]);
  assert.equal(savedChoice(), "de");
  // The server chose the page by the cookie. Another answer here would change the visible page.
  storage.set(LANGUAGE_KEY, "ru");
  assert.equal(savedChoice(), "de");
});

test("one blocked place does not lose the choice, and two do not break the page", () => {
  for (const blocked of [{ storage: true }, { cookie: true }]) {
    browser(blocked);
    saveChoice("ru");
    assert.equal(savedChoice(), "ru");
  }
  browser({ storage: true, cookie: true });
  saveChoice("ru");
  assert.equal(savedChoice(), undefined);
});

test("the old key does not count, because it also held languages that nobody chose", () => {
  const { storage } = browser();
  storage.set("festival-radar-language", "ru");
  document.cookie = "festival-radar-language=ru; Path=/";
  assert.equal(savedChoice(), undefined);
});
