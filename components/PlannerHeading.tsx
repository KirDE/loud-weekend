"use client";

import Link from "next/link";
import { plannerViews, type PlannerView } from "@/lib/planner-views";
import { useLanguage } from "./LanguageProvider";

const planner = { en: "Planner", de: "Planer", ru: "Планировщик" };

/** The title of a planner page and the links to all of them. */
export function PlannerHeading({ view }: { view: PlannerView }) {
  const { language } = useLanguage();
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
    </div>
  );
}
