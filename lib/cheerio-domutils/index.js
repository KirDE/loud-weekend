// cheerio-select 2 and its css-select 5 adapter still read isTag from domutils.
// v4 keeps traversal in domutils but leaves node type guards to domhandler.
export * from "domutils-upstream";
export { isTag } from "domhandler";
