import { load, type Cheerio } from "cheerio";
import type { AnyNode } from "domhandler";

export const blockElements =
  "address, article, aside, blockquote, div, dl, dt, dd, fieldset, figure, " +
  "figcaption, h1, h2, h3, h4, h5, h6, hr, li, main, ol, p, pre, section, " +
  "table, td, th, tr, ul";
const blockDisplay = /^(?:block|flex|grid|table|flow-root|list-item|table-cell|table-row)$/i;
const space = load(" ", null, false).root().contents();

/** Read visible stock prose without joining adjacent blocks or splitting inline words. */
export function renderedTicketText(scope: Cheerio<AnyNode>): string {
  const copy = scope.clone();
  const boxes = copy.find(blockElements + ", br, [style]");
  const usualBlocks = new Set(boxes.filter(blockElements).toArray());
  boxes.each((index, element) => {
    const box = boxes.eq(index);
    const display = box
      .css("display")
      ?.replace(/!important$/i, "")
      .trim();
    if (box.is("br") || (display ? blockDisplay.test(display) : usualBlocks.has(element))) {
      // Inside the box: placing a space beside it would search all its siblings.
      box.prepend(space.clone()).append(space.clone());
    }
  });
  return copy.text().replace(/\s+/g, " ").trim();
}
