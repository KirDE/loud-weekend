"use client";

import { createContext, useContext } from "react";

// Without a provider no festival counts as finished.
const TodayContext = createContext("");

/**
 * Hands the server's date (YYYY-MM-DD, UTC) to the pages. A visitor's own clock could differ from it,
 * and the browser would then order the list differently from the page it received.
 */
export function TodayProvider({ today, children }: { today: string; children: React.ReactNode }) {
  return <TodayContext.Provider value={today}>{children}</TodayContext.Provider>;
}

export const useToday = () => useContext(TodayContext);
