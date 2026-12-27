"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { isLanguage, LANGUAGE_KEY, saveChoice, type Language } from "@/lib/language-preference";
import { useLanguage } from "./LanguageProvider";

const problems = {
  en: {
    conflict: "Your account already has a different language setting. Choose again to change it.",
    failed: "The language was not saved in your account. Please try again later.",
  },
  de: {
    conflict:
      "In deinem Konto ist inzwischen eine andere Sprache eingestellt. Wähle erneut, um sie zu ändern.",
    failed: "Die Sprache wurde nicht in deinem Konto gespeichert. Bitte versuche es später erneut.",
  },
  ru: {
    conflict: "В аккаунте уже выбран другой язык. Выберите ещё раз, чтобы изменить его.",
    failed: "Язык не сохранён в аккаунте. Попробуйте позже.",
  },
};

/** The language control. Nothing else writes a choice. */
export function LanguagePicker({ className }: { className: string }) {
  const router = useRouter();
  const { language, setLanguage, account, t } = useLanguage();
  const [problem, setProblem] = useState<keyof typeof problems.en | null>(null);
  const accountLanguage = useRef<Language | null>(null);
  const latest = useRef<Language>(language);
  const queue = useRef(Promise.resolve());

  useEffect(() => {
    accountLanguage.current = account?.language ?? null;
  }, [account]);
  useEffect(() => {
    // Another tab made a choice. Without this, pages opened here would mix both languages.
    const follow = ({ key, newValue }: StorageEvent) => {
      if (key !== LANGUAGE_KEY || !isLanguage(newValue)) return;
      setLanguage(newValue);
      router.refresh();
    };
    window.addEventListener("storage", follow);
    return () => window.removeEventListener("storage", follow);
  }, [router, setLanguage]);

  async function saveToAccount(accountId: string, selected: Language) {
    const response = await fetch(`${process.env.NEXT_PUBLIC_BASE_PATH || ""}/api/auth/language/`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ language: selected, previous: accountLanguage.current, accountId }),
      // The visitor can open the next page at once.
      keepalive: true,
    }).catch(() => undefined);
    if (response?.ok) accountLanguage.current = selected;
    // After the end of the session, the choice in this browser is enough.
    const saved = response?.ok || response?.status === 401;
    const result = saved ? null : response?.status === 409 ? "conflict" : "failed";
    setProblem(result);
    return result !== "failed";
  }

  function choose(selected: Language) {
    latest.current = selected;
    saveChoice(selected);
    setLanguage(selected);
    // One after the other: each request names the account language that the one before it saved.
    queue.current = queue.current.then(async () => {
      if (latest.current !== selected) return;
      const saved = !account || (await saveToAccount(account.id, selected));
      // The title and some texts come from the server. The refresh keeps filters and unsaved input.
      if (saved && latest.current === selected) router.refresh();
    });
  }

  return (
    <>
      <label className={className}>
        <span>{t("language")}</span>
        <select
          value={language}
          onChange={(event) => choose(event.target.value as Language)}
          // Narrow pages hide the text of the label.
          aria-label={t("language")}
        >
          <option value="en">English</option>
          <option value="de">Deutsch</option>
          <option value="ru">Русский</option>
        </select>
      </label>
      {problem && <span role="alert">{problems[language][problem]}</span>}
    </>
  );
}
