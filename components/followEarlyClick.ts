import type { MouseEvent } from "react";

/**
 * React hydrates the title, canonical and language links of a document a moment after its visible part. A client
 * navigation before that moment leaves them in the head for good, next to those of the new page. This capture
 * handler therefore hides such an early click on a link within the site from `next/link` and other handlers of the
 * link: the browser loads the page, as before hydration. Links to other sites and to generated files keep theirs.
 */
export function followEarlyClick(event: MouseEvent<HTMLElement>) {
  const title = document.querySelector("title");
  // React keeps properties of its own on every element that it has hydrated or created.
  const hydrated = title !== null && Object.keys(title).length > 0;
  const link = (event.target as Element).closest("a");
  if (!hydrated && link?.origin === location.origin) event.stopPropagation();
}
