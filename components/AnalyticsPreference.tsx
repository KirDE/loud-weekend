"use client";

import { useEffect, useState } from "react";
import {
  analyticsAllowed,
  privacySignalEnabled,
  setAnalyticsPreference,
} from "@/lib/privacy-analytics.mjs";
import { useLanguage } from "./LanguageProvider";

const copy = {
  en: {
    label: "Allow optional analytics",
    purpose:
      "Help measure page views and use of site features. Off by default; change this here at any time.",
    blocked: "Analytics are off because your browser sends a privacy signal.",
    failed: "Your analytics choice could not be saved.",
  },
  de: {
    label: "Optionale Statistik zulassen",
    purpose:
      "Misst Seitenaufrufe und die Nutzung von Funktionen. Standardmäßig aus; hier jederzeit änderbar.",
    blocked: "Die Statistik ist aus, weil dein Browser ein Datenschutzsignal sendet.",
    failed: "Deine Auswahl konnte nicht gespeichert werden.",
  },
  ru: {
    label: "Разрешить необязательную аналитику",
    purpose:
      "Подсчёт просмотров и использования функций. По умолчанию выключено; настройку можно изменить здесь.",
    blocked: "Аналитика отключена: браузер передаёт сигнал конфиденциальности.",
    failed: "Не удалось сохранить выбор.",
  },
};

export function AnalyticsPreference() {
  const { language } = useLanguage();
  const t = copy[language];
  const [allowed, setAllowed] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const read = () => {
      setAllowed(analyticsAllowed());
      setBlocked(privacySignalEnabled(navigator));
    };
    read();
    setReady(true);
    window.addEventListener("storage", read);
    return () => window.removeEventListener("storage", read);
  }, []);

  return (
    <div className="footerAnalytics">
      <label>
        <input
          type="checkbox"
          checked={allowed}
          disabled={!ready || (blocked && !allowed)}
          onChange={(event) => {
            const saved = setAnalyticsPreference(event.target.checked);
            setAllowed(analyticsAllowed());
            setFailed(!saved);
          }}
        />
        {t.label}
      </label>
      <p>{blocked ? t.blocked : t.purpose}</p>
      {failed && <p role="status">{t.failed}</p>}
    </div>
  );
}
