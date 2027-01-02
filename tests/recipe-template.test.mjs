import "./support/in-process-recipe-sandbox.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { MAX_RECIPE_PROGRAM_BYTES } from "../lib/ingestion/recipe-program/protocol.ts";
import {
  runStoredProgram,
  verifyRoleBoundStoredCandidate,
} from "../lib/ingestion/recipe-program/stored-verification.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { programCaptureInput } from "../lib/ingestion/recipes/program-captures.ts";
import { RecipeTargetError } from "../lib/ingestion/recipes/schema.ts";
import {
  expandTemplate,
  readTemplateDefinition,
  resolveTemplateParameters,
} from "../lib/ingestion/recipes/template.ts";
import { recipeTemplates } from "./support/recipe-templates.ts";

const editionYear = 2027;
const observedAt = "2026-12-01T10:00:00.000Z";
const { ticketCards, lineupBlocks } = recipeTemplates;

function expand({ definition: input }, site, change = {}) {
  const definition = readTemplateDefinition({ ...input, ...change.definition });
  const parameters = resolveTemplateParameters(definition, change.parameters ?? site.parameters);
  const source = {
    url: `https://${site.name}.example.test${site.path}`,
    festivalSlug: `${site.name}-fest`,
    editionYear,
  };
  const draft = expandTemplate("pattern", definition, parameters, source, change.revision ?? 1);
  return { source, parameters, draft };
}

for (const [name, pattern] of Object.entries(recipeTemplates))
  test(`one ${name} template serves two sources whose parser and verifier agree`, async () => {
    for (const site of pattern.sites) {
      const { source, parameters, draft } = expand(pattern, site);
      const { origin, entryPath, documentPaths } = draft.binding;
      assert.equal(origin + entryPath, source.url);
      const allowedFields = Object.keys(pattern.authority.documentRoles);
      const observe = async (year) => {
        const captures = pattern.pages(parameters, year).map((body, index) => ({
          url: origin + documentPaths[index],
          format: "html",
          observedAt,
          body,
        }));
        const input = programCaptureInput(draft.binding, captures);
        const { result, verification } = await runStoredProgram(draft, input);
        assert.equal(result.status, "parsed", JSON.stringify(result));
        const storedVerification = {
          sha256: sha256Text(draft.recipe.verification),
          ...pattern.authority,
        };
        return verifyRoleBoundStoredCandidate(
          result.value.candidate,
          input.documents,
          draft.binding,
          {
            sourceUrl: source.url,
            festivalSlug: source.festivalSlug,
            editionYear,
            allowedFields,
            evidenceAuthority: { storedVerification },
          },
          verification,
        );
      };
      const proof = await observe(editionYear);
      assert.equal(proof.status, "verified", JSON.stringify(proof));
      assert.equal(proof.candidate.festivalSlug, source.festivalSlug);
      assert.deepEqual(proof.fields.toSorted(), allowedFields.toSorted());
      if (pattern === ticketCards) {
        assert.equal(proof.candidate.ticketStatus, "available");
        assert.equal(proof.candidate.ticketsUrl, origin + parameters.ticketsPage);
      } else assert.deepEqual(proof.candidate.lineup, ["Synthetic Act"]);
      assert.equal((await observe(editionYear - 1)).status, "blocked");
    }
  });

test("the same input gives the same draft, and the programs stay unchanged behind one constant", () => {
  const { definition, sites } = lineupBlocks;
  const [, site] = sites;
  const first = expand(lineupBlocks, site).draft;
  const reordered = Object.fromEntries(Object.entries(site.parameters).reverse());
  assert.deepEqual(expand(lineupBlocks, site, { parameters: reordered }).draft, first);
  const constant =
    'const TEMPLATE = {"origin":"https://hills.example.test","festivalSlug":"hills-fest",' +
    '"parameters":{"heading":"Programm","actPath":"/programm/acts/","openSlot":"Folgt bald"}};\n';
  assert.equal(first.recipe.source, constant + definition.source);
  assert.equal(first.recipe.verification, constant + definition.verification);
  assert.equal(
    expand(lineupBlocks, site, { revision: 2 }).draft.programSha256,
    first.programSha256,
  );

  // A value never becomes code.
  const heading = 'Acts"}; throw 1; /* \\ \u2028 $&';
  const { source } = expand(lineupBlocks, site, { parameters: { heading } }).draft.recipe;
  const [line] = source.split("\n");
  assert.equal(new Function(`${line} return TEMPLATE.parameters.heading`)(), heading);
});

const refuses = (run, message) =>
  assert.throws(run, (error) => {
    assert(error instanceof RecipeTargetError, String(error));
    assert.match(error.message, message);
    return true;
  });

test("a template refuses values that it does not declare or that only the page can prove", () => {
  const [site] = ticketCards.sites;
  const withParameters = (parameters) => () => expand(ticketCards, site, { parameters });
  const { passes } = site.parameters;
  refuses(withParameters({}), /^Template parameter passes is missing$/);
  for (const other of ['{"origin":"https://other.example.test"}', '{"__proto__":["Pass"]}'])
    refuses(
      withParameters({ passes, ...JSON.parse(other) }),
      /^The template does not declare every given parameter$/,
    );
  for (const value of [
    null,
    3,
    "Pass",
    [],
    [" Pass"],
    ["<b>Pass</b>"],
    ["https://shop.example.test/"],
    ["https:/shop"],
    ["https:\\shop"],
    ["Weekend shop.example.test"],
    ["www.other.example/tickets"],
    ["mailto:a@b.example"],
    ["192.168.100.200"],
  ])
    refuses(
      withParameters({ passes: value }),
      /^Template parameter passes needs a valid labels value$/,
    );
  for (const ticketsPage of [
    "https://shop.example.test/",
    "//shop.example.test/",
    "tickets",
    "/a?b=1",
  ])
    refuses(withParameters({ passes, ticketsPage }), /ticketsPage needs a valid path value$/);
  const proven = /names a year or a date, which only the page can prove$/;
  const dates =
    "Pass 2027|20270708|Pass 08.07.|8. 7.|08 / 07|8 July|July 8th|8. Juli Pass|08JUL|8th of July|July the 8th|" +
    "8 de julio|1º de julho|8 di luglio|1er juillet|8:e juli|8 lipca";
  for (const pass of dates.split("|"))
    refuses(withParameters({ passes: ["Weekend", pass] }), proven);
  for (const ticketsPage of ["/2027/tickets", "/8-de-julio/tickets"])
    refuses(withParameters({ passes, ticketsPage }), proven);
  const names =
    "3 Day Pass|May Fair Pass|Tier 12345|Tier 2 - 3 Day Pass|Stage 01 2|St. Pauli, inkl. Camping|" +
    "Fr./Sa. z.B. V.I.P.|Line-Up: Acts & DJs";
  for (const pass of names.split("|"))
    assert.doesNotThrow(withParameters({ passes: [pass] }), pass);

  // The second page has to differ from the registered one.
  for (const ticketsPage of ["/", "/en/"])
    refuses(
      () => expand(ticketCards, ticketCards.sites[1], { parameters: { passes, ticketsPage } }),
      /^The template and its parameters do not fit the registered page$/,
    );
});

test("a template is an executable pair with a separate verifier and plain parameter names", () => {
  const { definition, sites } = ticketCards;
  const [site] = sites;
  const [passes, ticketsPage] = definition.parameters;
  const withDefinition = (change) => () => expand(ticketCards, site, { definition: change });
  for (const change of [
    { verification: undefined },
    { verification: definition.source },
    { engine: "quickjs-wasm-v2" },
    { steps: [] },
    { source: " " },
    { parameters: [passes] },
    { parameters: [passes, passes, ticketsPage] },
    { parameters: [passes, { ...ticketsPage, type: "label" }] },
    { parameters: [passes, ticketsPage, { ...passes, name: "__proto__" }] },
    { parameters: [passes, ticketsPage, { ...passes, name: "origin", type: "url" }] },
  ])
    refuses(
      withDefinition(change),
      /^A template needs the engine quickjs-wasm-v1, a parser, a sep/,
    );
  refuses(
    withDefinition({ parameters: [{ ...passes, default: ["Pass 2027"] }, ticketsPage] }),
    /^Template parameter passes names a year/,
  );
  const limit = "function parse() {}//".padEnd(MAX_RECIPE_PROGRAM_BYTES, "x");
  for (const program of ["source", "verification"])
    refuses(
      withDefinition({ [program]: limit }),
      /^An expanded template program exceeds 524288 bytes$/,
    );
});
