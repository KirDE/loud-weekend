const waiting = ".reviewCard.pending";

/**
 * A decided card loses its buttons and the keyboard focus with them. Call this before the request.
 * The result moves the focus to the next waiting card, or to the heading when none is left.
 * If `main` is the decided card itself, that card takes the focus.
 */
export function holdDecisionFocus(main: HTMLElement | null) {
  const buttons = main && document.activeElement?.closest<HTMLElement>(".reviewActions");
  const card = buttons?.closest<HTMLElement>(".reviewCard");
  return () => {
    // The editor may have moved on while the request was running.
    if (!main || !card || !buttons?.contains(document.activeElement)) return;
    const cards = [...main.querySelectorAll<HTMLElement>(waiting)];
    const next = cards[cards.indexOf(card) + 1] ?? cards.find((item) => item !== card);
    // After a mouse click the page stays where it is.
    const preventScroll = !document.activeElement?.matches(":focus-visible");
    const target = main === card ? card : (next ?? main.querySelector<HTMLElement>("h2"));
    target?.focus({ preventScroll });
  };
}
