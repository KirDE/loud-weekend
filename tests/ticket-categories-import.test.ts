import assert from "node:assert/strict";
import test from "node:test";
import { ticketCategoriesObservation } from "../lib/catalog/ticket-categories-import.ts";

test("a ticket category holds each text as the one line that a reviewer signs", () => {
  const accepts = (fact: object) =>
    ticketCategoriesObservation.shape.facts.safeParse([
      {
        key: "regular",
        kind: "full_pass",
        label: "Festival pass",
        status: "available",
        excerpt: "Festival pass, on sale now",
        stockText: "on sale now",
        ...fact,
      },
    ]).success;
  assert(accepts({}));
  assert(accepts({ saleDateText: "from 1 March" }));
  for (const fact of [
    { label: "Festival\npass" },
    { excerpt: "Festival pass\non sale now" },
    { excerpt: "Festival pass, on\tsale now", stockText: "on\tsale now" },
    { saleDateText: "from\r1 March" },
    { stockText: "in stock" },
    { stockText: undefined },
  ])
    assert(!accepts(fact), JSON.stringify(fact));
});
