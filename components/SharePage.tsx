"use client";

import { useState } from "react";
import { useLanguage } from "./LanguageProvider";

const labels = {
  en: { share: "Share", copied: "Link copied.", address: "Address of this page" },
  de: { share: "Teilen", copied: "Link kopiert.", address: "Adresse dieser Seite" },
  ru: { share: "Поделиться", copied: "Ссылка скопирована.", address: "Адрес этой страницы" },
};

const basePath = process.env.NEXT_PUBLIC_BASE_PATH || "";

/**
 * Shares the public address of a page. `path` starts and ends with a slash. The address never comes from the
 * address bar, which can hold filters or tracking parameters.
 */
export function SharePage({ title, path }: { title: string; path: string }) {
  const { language } = useLanguage();
  const t = labels[language];
  const [copied, setCopied] = useState(false);
  const [blocked, setBlocked] = useState("");

  async function share() {
    const url = window.location.origin + basePath + path;
    if ("share" in navigator) {
      try {
        return await navigator.share({ title, url });
      } catch (error) {
        // The visitor closed the dialog. A browser that refuses to open it still has the clipboard.
        if (error instanceof DOMException && error.name === "AbortError") return;
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setBlocked("");
    } catch {
      setCopied(false);
      setBlocked(url);
    }
  }

  return (
    <>
      <button type="button" onClick={share}>
        {t.share}
      </button>
      <span role="status">{copied && t.copied}</span>
      {blocked && (
        <label className="shareAddress">
          {t.address}
          <input readOnly autoFocus value={blocked} onFocus={(event) => event.target.select()} />
        </label>
      )}
    </>
  );
}
