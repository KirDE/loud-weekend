"use client";

import { useEffect } from "react";
import { leftPlaylistPage } from "@/lib/planner-return";
import { plannerViews } from "@/lib/planner-views";

/** Google always returns to the plan. This opens the playlist page again if the sign-in began there. */
export function PlaylistReturn({ google }: { google: string }) {
  useEffect(() => {
    if (!leftPlaylistPage()) return;
    const base = process.env.NEXT_PUBLIC_BASE_PATH || "";
    window.location.replace(
      `${base}${plannerViews.playlist.path}?${new URLSearchParams({ google })}`,
    );
  }, [google]);
  return null;
}
