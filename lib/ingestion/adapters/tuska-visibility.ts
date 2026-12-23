import type { AnyNode } from "domhandler";
import type { CheerioAPI, Cheerio } from "cheerio";
import postcss, { type Rule } from "postcss";
import { renderedTicketText } from "../rendered-ticket-text.ts";

// Apply the same conservative rules to inline and embedded declarations.
// A normal layout is not evidence of concealment. Unknown geometry, clipping,
// positioning, or transparency cannot supply positive stock evidence.
function safeDeclaration(property: string, raw: string) {
  const prop = property.toLowerCase();
  const value = raw.trim().toLowerCase();
  if (prop.startsWith("--")) return true;
  if (prop === "display")
    return /^(?:inline|block|inline-block|(?:inline-)?(?:flex|grid))$/.test(value);
  if (prop === "opacity") return /^(?:1(?:\.0+)?|0?\.\d{1,8})$/.test(value) && Number(value) >= 0.9;
  if (prop === "visibility" || prop === "overflow") return value === "visible";
  // Accept ordinary typography and spacing only. Non-zero opacity or an
  // unsigned offset alone does not establish that a link can be seen.
  if (prop === "line-height")
    return (
      value === "normal" ||
      (/^\d+(?:\.\d+)?$/.test(value) && Number(value) >= 1 && Number(value) <= 3)
    );
  if (prop === "font-size" || /^(?:margin|padding|gap)(?:-|$)/.test(prop)) {
    const font = prop === "font-size";
    if (!font && (value === "0" || value === "auto")) return true;
    const size = /^(\d+(?:\.\d+)?)(px|rem|em|%)$/.exec(value);
    if (!size) return false;
    const n = Number(size[1]);
    if (size[2] === "%") return font && n >= 75 && n <= 200;
    if (size[2] === "px") return n >= (font ? 12 : 0) && n <= 64;
    return n >= (font ? 0.75 : 0) && n <= 4;
  }
  return /^(?:font-family|font-weight|font-style|text-align|border-radius|justify-content|align-items)$/.test(
    prop,
  );
}

function safePresentation(style: string) {
  if (!style.trim()) return true;
  try {
    const rule = postcss.parse(`a{${style}}`);
    return (
      rule.nodes.length === 1 &&
      rule.first?.type === "rule" &&
      rule.first.nodes.every(
        (node) =>
          node.type === "comment" ||
          (node.type === "decl" && safeDeclaration(node.prop, node.value)),
      )
    );
  } catch {
    return false;
  }
}

// Evaluate embedded visibility rules before dropping stylesheet text. Bound
// selector complexity and fail closed on unsupported visibility controls.
export function markConcealedEvidence($: CheerioAPI) {
  const hidden = new Set<AnyNode>();
  let count = 0;
  try {
    for (const style of $("style").toArray()) {
      const sheet = postcss.parse($(style).text());
      sheet.walkAtRules((rule) => {
        if (/^import$/i.test(rule.name)) throw new Error("Unresolved import");
      });
      // Declarations inside nested @media / @supports still belong to the
      // enclosing selector. Never assume an unknown condition is inactive.
      const riskyRules = new Set<Rule>();
      sheet.walkDecls((decl) => {
        if (safeDeclaration(decl.prop, decl.value)) return;
        let owner = decl.parent;
        while (owner?.type === "atrule") owner = owner.parent;
        if (owner?.type === "rule") riskyRules.add(owner);
      });
      for (const rule of riskyRules) {
        // A comma-separated list may contain both decoration and evidence.
        for (const selector of rule.selectors) {
          if (/::(?:before|after)$/i.test(selector)) continue;
          const simpleChild = /:has\(\s*>\s*:nth-child\(\d{1,3}\)\s*\)$/i;
          if (
            ++count > 256 ||
            selector.length > 256 ||
            /[\\&]/.test(selector) ||
            /:has\s*\(/i.test(selector.replace(simpleChild, "")) ||
            (selector.match(/:/g)?.length ?? 0) > 8 ||
            (count === 1 && $("*").length > 4096)
          )
            throw new Error("Unsupported selector");
          for (const node of $.root().find(selector).toArray()) hidden.add(node);
        }
      }
    }
  } catch {
    return false;
  }
  for (const node of hidden) $(node).attr("hidden", "");
  $("script,style").remove();
  return true;
}

function inactive(el: Cheerio<AnyNode>) {
  return (
    el.is("[hidden], [disabled], [inert], [popover], template, noscript, del, s, strike") ||
    el.is("details:not([open]), dialog:not([open])") ||
    [el.attr("aria-disabled"), el.attr("aria-hidden")].some(
      (value) => value?.trim().toLowerCase() === "true",
    ) ||
    !safePresentation(el.attr("style") ?? "") ||
    /(?:^|\s)(?:is-)?(?:hidden|invisible|d-none|sr-only|visually-hidden)(?:\s|$)/i.test(
      el.attr("class") ?? "",
    ) ||
    /(?:disabled|unavailable|sold[-_]?out)/i.test(el.attr("class") ?? "")
  );
}

// A hidden fragment cannot supply a required word, or conceal a conflicting notice.
// Empty decorative icons in the seller link do not contribute text.
export function confirmedText($: CheerioAPI, scope: Cheerio<AnyNode>) {
  if (
    scope.length !== 1 ||
    scope
      .parents()
      .addBack()
      .toArray()
      .some((node) => inactive($(node)))
  )
    return "";
  if (
    scope
      .find("*")
      .toArray()
      .some((node) => inactive($(node)) && $(node).text().trim())
  )
    return "";
  return renderedTicketText(scope);
}
