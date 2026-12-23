import { useEffect, useRef } from "react";

/**
 * Keeps a sticky bar from covering the content that follows it.
 * A bar that takes more than half of the viewport gets data-oversized: it scrolls with the page.
 * A smaller bar stays stuck. Its parent then gets --covered-top, the space the bar takes at the top
 * of the screen, and the stylesheet scrolls a control that receives focus below it.
 */
export function useOversizedBar() {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const bar = ref.current;
    if (!bar) return;
    const update = () => {
      const { top } = bar.getBoundingClientRect();
      const oversized = bar.offsetHeight > document.documentElement.clientHeight / 2;
      bar.toggleAttribute("data-oversized", oversized);
      const { position, top: gap } = getComputedStyle(bar);
      // Leave the same gap below the bar as above it.
      const covered = position === "sticky" ? bar.offsetHeight + 2 * parseFloat(gap) : 0;
      bar.parentElement?.style.setProperty("--covered-top", `${covered}px`);
      // A stuck bar returns to its place at the top of the page. Follow it when it is in use:
      // the control with focus then stays where it was on the screen.
      if (oversized && bar.matches(":focus-within"))
        window.scrollBy({ top: bar.getBoundingClientRect().top - top, behavior: "instant" });
    };
    const observer = new ResizeObserver(update);
    observer.observe(bar);
    window.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
    };
  }, []);

  return ref;
}
