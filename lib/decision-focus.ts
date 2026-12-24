const waiting = ".reviewCard.pending";

/**
 * A decided card loses its buttons and the keyboard focus with them. Call this before the request.
 * The result moves the focus to the next waiting card, or to the heading when none is left.
 */
export function holdDecisionFocus(main: HTMLElement | null) {
  const card = main && document.activeElement?.closest<HTMLElement>(waiting);
  return () => {
    // The editor may have moved on while the request was running.
    if (!main || !card?.contains(document.activeElement)) return;
    const cards = [...main.querySelectorAll<HTMLElement>(waiting)];
    const next = cards[cards.indexOf(card) + 1] ?? cards.find((item) => item !== card);
    // After a mouse click the page stays where it is.
    const preventScroll = !document.activeElement?.matches(":focus-visible");
    (next ?? main.querySelector<HTMLElement>("h2"))?.focus({ preventScroll });
  };
}
