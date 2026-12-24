import { load, type CheerioAPI } from "cheerio";
import type { AnyNode, ChildNode, ParentNode } from "domhandler";

// The page decides how deep it nests and how much it hides, so each helper reads an element only once.
type Selection = ReturnType<CheerioAPI>;
export type KnownBranches = WeakMap<AnyNode, boolean>;

const MAX_PAGE_DEPTH = 512;

function setChildren(parent: ParentNode, children: ChildNode[]) {
  for (const [index, child] of children.entries()) {
    child.parent = parent;
    child.prev = children[index - 1] ?? null;
    child.next = children[index + 1] ?? null;
  }
  parent.children = children;
}

/** Place all elements below the parent directly inside it, in document order and each with its own text. */
function flatten(parent: ParentNode) {
  const placed: ChildNode[] = [];
  const pending = parent.children.toReversed();
  for (let node = pending.pop(); node; node = pending.pop()) {
    placed.push(node);
    if (!("children" in node)) continue;
    const { children } = node;
    // The content of a template is never shown, but html() still reads the root that holds it.
    const content = node.type === "root" ? node : children[0];
    if (content?.type === "root") {
      setChildren(content, []);
      continue;
    }
    for (const child of children.toReversed()) if ("children" in child) pending.push(child);
    setChildren(
      node,
      children.filter((child) => !("children" in child)),
    );
  }
  setChildren(parent, placed);
}

/** Parse a page and stop nesting where browsers do, because selections walk all ancestors of every match. */
export function loadPage(body: string) {
  const html = load(body);
  const pending: { node: ParentNode; depth: number }[] = [{ node: html.root()[0], depth: 0 }];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { node, depth } = next;
    if (depth === MAX_PAGE_DEPTH) flatten(node);
    else
      for (const child of node.children)
        if ("children" in child) pending.push({ node: child, depth: depth + 1 });
  }
  return html;
}

/**
 * Test the selected nodes and all their ancestors, each element only once.
 * Kept answers stay true because a loaded capture or its copy only ever loses whole branches.
 * The walk ends at the root of a template's content unless leaveTemplates is set.
 */
export function everyBranch(
  selection: Selection,
  known: KnownBranches,
  passes: (node: AnyNode) => boolean,
  leaveTemplates = false,
) {
  return selection.toArray().every((selected) => {
    const untested: AnyNode[] = [];
    let node: AnyNode | null = selected;
    while (node && (leaveTemplates || node.type !== "root") && !known.has(node)) {
      untested.push(node);
      node = node.parent;
    }
    let passed = (node && known.get(node)) ?? true;
    for (const branch of untested.reverse()) {
      passed &&= passes(branch);
      known.set(branch, passed);
    }
    return passed;
  });
}

/** Remove whole branches like Cheerio's remove(), which searches the parent's children again for every node. */
export function removeBranches(selection: Selection) {
  const removed = new Set<AnyNode>(selection.toArray());
  for (const parent of new Set([...removed].map((node) => node.parent))) {
    if (!parent) continue;
    setChildren(
      parent,
      parent.children.filter((child) => !removed.has(child)),
    );
  }
  for (const node of removed) node.parent = node.prev = node.next = null;
}

const outsideBranches = new Map<string, KnownBranches>();

/** Tell whether closest(selector) finds an element. Use it with a fixed selector for many elements of a page. */
export function isInside(html: CheerioAPI, selection: Selection, selector: string) {
  const known = outsideBranches.get(selector) ?? new WeakMap();
  outsideBranches.set(selector, known);
  return !everyBranch(selection, known, (node) => !html(node).is(selector));
}

const MAX_NESTED_MATCHES = 8;

/** Matches that contain each other repeat the reading of their shared content. Real pages barely nest them. */
export function nestsWithinLimit(selection: Selection) {
  const selected = new Set<AnyNode>(selection.toArray());
  const enclosing = new Map<AnyNode | null, number>();
  const withinLimit = (node: AnyNode) => {
    const count = (enclosing.get(node.parent) ?? 0) + Number(selected.has(node));
    enclosing.set(node, count);
    return count <= MAX_NESTED_MATCHES;
  };
  return everyBranch(selection, new WeakMap(), withinLimit, true);
}

// Approved texts have at most 2,000 characters. Composing a character can take up to four of them.
const MAX_COMPACT_TEXT = 8000;
const tooLong = " ".repeat(MAX_COMPACT_TEXT + 1);

export const compactText = (value: string) => value.replace(/\s+/gu, "").normalize("NFC");

/**
 * Keep the matches whose compact text is accepted. A text over the limit is offered as spaces only.
 * All content is read once, so the selector may also match ordinary wrappers around the wanted text.
 */
export function withCompactText(
  selection: Selection,
  accepts: (text: string) => boolean,
  shown: (node: AnyNode) => boolean = () => true,
) {
  const matches = new Set<AnyNode>(selection.toArray());
  const accepted = new Map<AnyNode, boolean>();
  const read = (node: AnyNode) => {
    let text = "";
    for (const child of "children" in node ? node.children : []) {
      if (child.type === "text") text += child.data.replace(/\s+/gu, "");
      else if (shown(child)) text += read(child);
      if (text.length > MAX_COMPACT_TEXT) text = tooLong;
    }
    if (matches.has(node)) accepted.set(node, accepts(text.normalize("NFC")));
    return text;
  };
  return selection.filter((_, node) => {
    if (!accepted.has(node)) read(node);
    return accepted.get(node) ?? false;
  });
}

// Lowercase sigma differs at the end of a word, and a compact text no longer shows where words end.
const foldCompact = (text: string) => text.toLowerCase().replaceAll("ς", "σ").normalize("NFC");

/** Keep the matches that may have the wanted text in any case. The caller confirms the exact text. */
export function withFoldedText(selection: Selection, wanted: string) {
  const text = foldCompact(compactText(wanted));
  return withCompactText(selection, (value) => foldCompact(value) === text);
}

/** Keep the regions whose only label has the wanted text. A label shared by nested regions is confirmed once. */
export function withLabel(
  regions: Selection,
  find: (region: Selection) => Selection,
  wanted: string,
  confirm: (label: Selection) => boolean,
) {
  const labels = withFoldedText(find(regions), wanted);
  const named = new Set<AnyNode>(nestsWithinLimit(labels) ? labels.toArray() : []);
  const confirmed = new Map<AnyNode, boolean>();
  return regions.filter((index) => {
    const label = find(regions.eq(index));
    const [node] = label;
    if (label.length !== 1 || !named.has(node)) return false;
    const known = confirmed.get(node) ?? confirm(label);
    confirmed.set(node, known);
    return known;
  });
}
