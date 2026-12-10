import type { CheerioAPI } from "cheerio";
import postcss from "postcss";

type Selection = ReturnType<CheerioAPI>;
const contextSelector =
  /[+~\\]|\|\||:(?:[\w-]*(?:child|type|col)|has|empty|focus-within|target-within|scope)\b/i;
const externalScope = /^(?:import|scope|container)$/i;
const staticPseudo =
  /^(?:not|is|where|has|root|(?:(?:first|last|only|nth|nth-last)-(?:child|of-type)))$/i;
const MAX_CONTEXT_SELECTORS = 32;
const MAX_SELECTOR_LENGTH = 256;
const MAX_DOCUMENT_ELEMENTS = 4096;

function isBoundedSelector(selector: string) {
  const pseudos = [...selector.matchAll(/:([\w-]+)/g)].map(([, name]) => name);
  return (
    selector.length <= MAX_SELECTOR_LENGTH &&
    !selector.includes("\\") &&
    !selector.includes("::") &&
    pseudos.length <= 8 &&
    pseudos.every((name) => staticPseudo.test(name)) &&
    pseudos.filter((name) => name.toLowerCase() === "has").length <= 1
  );
}

/** Pinned stylesheet bytes can apply differently when element positions or other branches change. */
export function hasStableStockStyleContext(html: CheerioAPI, article: Selection) {
  const affected = article.parents().add(article).add(article.find("*"));
  let checkedSelectors = 0;
  try {
    for (const style of html("style").toArray()) {
      const source = html(style).text();
      if (!contextSelector.test(source) && !/@(?:import|scope|container)\b/i.test(source)) continue;
      const stylesheet = postcss.parse(source);
      let stable = true;
      stylesheet.walkAtRules((rule) => {
        if (!externalScope.test(rule.name) && !rule.name.includes("\\")) return;
        stable = false;
        return false;
      });
      if (!stable) return false;
      stylesheet.walkRules((rule) => {
        const { selector } = rule;
        if (!contextSelector.test(selector)) return;
        checkedSelectors++;
        if (
          checkedSelectors > MAX_CONTEXT_SELECTORS ||
          (checkedSelectors === 1 && html("*").length > MAX_DOCUMENT_ELEMENTS) ||
          !isBoundedSelector(selector) ||
          affected.filter(selector).length > 0
        ) {
          stable = false;
          return false;
        }
      });
      if (!stable) return false;
    }
  } catch {
    // A structural selector that cannot be checked must not supply a publishable stock fact.
    return false;
  }
  return true;
}
