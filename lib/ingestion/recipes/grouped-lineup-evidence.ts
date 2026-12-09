import type { CheerioAPI } from "cheerio";
import { admissionEnabled, admissionVisible, htmlChildren } from "./admission-evidence.ts";
import { readClosedIntervalDay, type calendarInterval } from "./closed-date-range.ts";
import { MAX_DOCUMENT_URL_LENGTH, MAX_FIELD_VALUES, type RecipeStep } from "./schema.ts";
import { readVisibleLineupText } from "./scoped-lineup-links.ts";

type Rule = NonNullable<RecipeStep["groupedLineup"]>;
type Selection = ReturnType<CheerioAPI>;
type Item = {
  value: string;
  href: string;
  day: string;
  roleLabel: string;
  labelProof: "text" | "logo";
};
const normalized = (value: string) => value.normalize("NFC").replace(/\s+/gu, " ").trim();

function readActLabel(html: CheerioAPI, anchor: Selection, rule: Rule) {
  const text = readVisibleLineupText(html, anchor);
  if (
    text === undefined ||
    !admissionEnabled(html, anchor) ||
    anchor.attr("aria-labelledby") !== undefined
  )
    return;
  const label = htmlChildren(anchor, rule.labelSelector);
  const images = anchor.find("img");
  if (text && !images.length && readVisibleLineupText(html, label) === text)
    return { value: text, labelProof: "text" as const };
  if (text || label.length || !rule.logo) return;

  const image = images.filter(rule.logo.selector);
  if (images.length !== 1 || !image.length || !image.attr("src")?.trim()) return;
  const title = normalized(image.attr("title") ?? "");
  const alt = normalized(image.attr("alt") ?? "");
  if (
    !title ||
    !alt.startsWith(rule.logo.altPrefix) ||
    alt.slice(rule.logo.altPrefix.length) !== title
  )
    return;
  return { value: title, labelProof: "logo" as const };
}

function readActHref(anchor: Selection, origin: string, prefix: string) {
  const href = anchor.attr("href") ?? "";
  if (href.length > MAX_DOCUMENT_URL_LENGTH) return;
  try {
    const target = new URL(href, origin);
    if (
      target.origin === origin &&
      (href === target.pathname || href === origin + target.pathname) &&
      target.pathname.startsWith(prefix) &&
      /^[a-z0-9-]+\/?$/i.test(target.pathname.slice(prefix.length))
    )
      return { href, key: target.pathname.replace(/\/$/, "").toLowerCase() };
  } catch {
    return;
  }
}

/** A day owns each act through one explicit billing ancestor. Output order is source evidence. */
export function readGroupedLineup(
  html: CheerioAPI,
  section: string,
  url: string,
  range: NonNullable<ReturnType<typeof calendarInterval>>,
  rule: Rule,
) {
  const scope = html(section);
  const blocks = htmlChildren(scope, rule.daySelector);
  const firstDay = Number(range.startDate.slice(8));
  const lastDay = Number(range.endDate.slice(8));
  if (
    scope.length !== 1 ||
    !admissionVisible(html, scope) ||
    blocks.length !== lastDay - firstDay + 1
  )
    return;
  const roles = new Map([
    ...rule.billingLabels.headliners.map((label) => [normalized(label), "headliners"] as const),
    ...rule.billingLabels.lineup.map((label) => [normalized(label), "lineup"] as const),
  ]);
  const origin = new URL(url).origin;
  const groups: { headliners: Item[]; lineup: Item[] } = { headliners: [], lineup: [] };
  const dates = new Set<string>();
  const paths = new Set<string>();
  const labels = new Set<string>();
  for (const block of blocks.toArray()) {
    if (!("tagName" in block)) return;
    const container = html(block);
    const heading = readVisibleLineupText(html, container.find(rule.dayHeadingSelector));
    const day =
      heading &&
      readClosedIntervalDay(heading, rule.date.order, rule.date.month.name, rule.weekdays, range);
    if (!day || dates.has(day)) return;
    dates.add(day);
    const anchors = container.find(rule.anchorSelector);
    if (!anchors.length || labels.size + anchors.length > MAX_FIELD_VALUES) return;
    for (const node of anchors.toArray()) {
      const anchor = html(node);
      if (!anchor.is("a[href]")) return;
      const owner = anchor.parentsUntil(block).filter("[aria-label]");
      const roleLabel = normalized(owner.attr("aria-label") ?? "");
      const billing = roles.get(roleLabel);
      const route = readActHref(anchor, origin, rule.artistPathPrefix);
      const label = readActLabel(html, anchor, rule);
      if (!billing || owner.length !== 1 || !route || !label) return;
      const { value } = label;
      const key = value.toLowerCase();
      if (
        value.length > 100 ||
        /[<>]|\p{Cc}/u.test(value) ||
        paths.has(route.key) ||
        labels.has(key) ||
        ["title", "aria-label"].some((attr) => {
          const claim = anchor.attr(attr);
          return claim !== undefined && normalized(claim) !== value;
        })
      )
        return;
      paths.add(route.key);
      labels.add(key);
      groups[billing].push({ ...label, href: route.href, day, roleLabel });
    }
  }
  if (
    !groups.headliners.length ||
    !groups.lineup.length ||
    labels.size !== scope.find(rule.anchorSelector).length
  )
    return;
  return { ...groups, days: [...dates] };
}
