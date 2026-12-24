"use client";

import { useEffect, useEffectEvent, useState } from "react";
import { festivalNoun } from "@/lib/festival-count";
import { useLanguage, type Language } from "./LanguageProvider";

const typingPauseMs = 1000;

/**
 * Tells a screen reader how many festivals are left, once the visitor pauses after a filter change.
 * `change` counts the changes made on this page: at 0, for example with restored filters, it is silent.
 */
export function FilterResultStatus({ change, count }: { change: number; count: number }) {
  const { language } = useLanguage();
  const [message, setMessage] = useState<{ change: number; language: Language; text: string }>();
  // An emptied region announces the same number again after the next change.
  // Another language is not a filter change: do not repeat the message.
  if (message && (message.change !== change || message.language !== language))
    setMessage(undefined);
  const announce = useEffectEvent(() =>
    setMessage({ change, language, text: `${count} ${festivalNoun(language, count)}` }),
  );
  useEffect(() => {
    if (!change) return;
    const timer = window.setTimeout(() => announce(), typingPauseMs);
    return () => window.clearTimeout(timer);
  }, [change, count]);

  return (
    <p className="srOnly" role="status" aria-live="polite" aria-atomic="true">
      {message?.text}
    </p>
  );
}
