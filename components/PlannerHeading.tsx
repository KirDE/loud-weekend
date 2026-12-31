"use client";

import Link from "next/link";
import { plannerViews, type PlannerView } from "@/lib/planner-views";
import { useLanguage } from "./LanguageProvider";
import { useLocalPlanner } from "./LocalPlanner";

const planner = { en: "Planner", de: "Planer", ru: "Планировщик" };
const unreadable = {
  en: "This tab could not read the saved plan. Changes stay in this tab; reloading may lose them.",
  de: "Der gespeicherte Plan konnte nicht gelesen werden. Änderungen können beim Neuladen verloren gehen.",
  ru: "Не удалось прочитать сохранённый план. Изменения могут потеряться при перезагрузке страницы.",
};

/** The title of a planner page, the links to all of them, and what the browser could not read or save. */
export function PlannerHeading({ view }: { view: PlannerView }) {
  const { language, t } = useLanguage();
  const { persistence } = useLocalPlanner();
  const problem =
    persistence === "unreadable"
      ? unreadable[language]
      : persistence === "unsaved" && t("planUnsaved");
  return (
    <div className="plannerHeading">
      <h1>{plannerViews[view].title[language]}</h1>
      <nav aria-label={planner[language]}>
        {Object.entries(plannerViews).map(([key, { path, label }]) => (
          <Link key={key} href={path} aria-current={key === view ? "page" : undefined}>
            {label[language]}
          </Link>
        ))}
      </nav>
      <div role="status">{problem && <p className="timetableWarning">{problem}</p>}</div>
    </div>
  );
}
