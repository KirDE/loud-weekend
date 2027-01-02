import { databaseOf } from "./support/prisma-client.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { load } from "cheerio";
import { OPERATOR_EMAIL, OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import { db } from "./support/db.ts";
import { fingerprint } from "../lib/ingestion/agent-contract.ts";
import { editionFactKinds, type EditionFactKind } from "../lib/ingestion/edition-facts.ts";
import {
  decideEditionLifecycle,
  readApprovedEditionLifecyclesInSnapshot,
  readPendingEditionLifecycle,
  stageEditionLifecycle,
} from "../lib/ingestion/edition-lifecycle-proposal-store.ts";
import { drainImportEvents, verifyDispatchEvent } from "../lib/ingestion/import-events.ts";
import {
  claimNextDueSource,
  claimRecipeSourceLease,
  claimRefreshRecipeLease,
  releaseOwnedSourceLease,
} from "../lib/ingestion/lease.ts";
import type { PublishedNotificationEvent } from "../lib/ingestion/notification-events.ts";
import {
  stockStatementStructureSha256,
  stockStatementStylesSha256,
  stockStatementTextSha256,
} from "../lib/ingestion/recipe-program/candidate-stock-statement.ts";
import { readProgramRepairCase } from "../lib/ingestion/recipe-program/repair-case.ts";
import { verifyStoredCandidate } from "../lib/ingestion/recipe-program/stored-verification.ts";
import { MAX_SERIALIZED_RESULT_BYTES } from "../lib/ingestion/recipe-program/protocol.ts";
import { reviewProgramRepairEvent } from "../lib/ingestion/recipe-program/repair-event.ts";
import { prepareProgramRepair } from "../lib/ingestion/recipe-program/repair-proposal.ts";
import { RECIPE_PROGRAM_ENGINE, runRecipeProgram } from "../lib/ingestion/recipe-program/runner.ts";
import { jsonDigest } from "../lib/ingestion/recipes/json-digest.ts";
import { createProgramAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import {
  changeRecipeActivation,
  findRecipeActivationReceipt,
} from "../lib/ingestion/recipes/activation.ts";
import { readActiveStoredRecipe } from "../lib/ingestion/recipes/active-recipe.ts";
import {
  MAX_VERIFIED_PROGRAM_CAPTURE_RETENTION_MS,
  sha256Text,
  type CaptureAcquisition,
} from "../lib/ingestion/recipes/capture.ts";
import {
  readProgramCaptureEvidence,
  RECIPE_WORKER_LABEL,
} from "../lib/ingestion/recipes/capture-store.ts";
import { readRecipeCatalogueContext } from "../lib/ingestion/recipes/catalogue-context.ts";
import {
  recordRecipeSourceAuthority,
  registerRecipeDraft,
  validateStoredRecipeDraft,
} from "../lib/ingestion/recipes/drafts.ts";
import { collectionFailureAction, executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import {
  prepareRecipeImportEvent,
  programCandidateReviewEvent,
  programRepairEvent,
  readRecipeImportEvent,
  type RecipeDispatchEvent,
} from "../lib/ingestion/recipes/import-event.ts";
import { reviewProgramCandidateHold } from "../lib/ingestion/recipes/program-candidate-hold.ts";
import { programCandidateHoldAction } from "../lib/ingestion/recipes/program-candidate-receipt.ts";
import { programCandidateAcknowledgement } from "../lib/ingestion/recipes/program-candidate-acknowledgement.ts";
import {
  approveProgramCandidateReview,
  inspectProgramCandidateReview,
} from "../lib/ingestion/recipes/program-candidate-review.ts";
import { createLocalRecipeOriginBudget } from "../lib/ingestion/recipes/origin-budget.ts";
import {
  programCaptureInput,
  proveProgramHtmlChainCaptures,
} from "../lib/ingestion/recipes/program-captures.ts";
import { reviewProgramRosterEvent } from "../lib/ingestion/recipes/program-roster-review.ts";
import { reviewProgramFactsEvent } from "../lib/ingestion/recipes/program-facts-review.ts";
import { readArrivalFacts } from "../lib/catalog/arrival-facts.ts";
import { readSaleStart } from "../lib/catalog/sale-start.ts";
import { readFestivalOverview } from "../lib/catalog/festival-overviews.ts";
import { readCampingFacts } from "../lib/catalog/camping-facts.ts";
import { publicFestivalVenue } from "../lib/catalog/festival-venues.ts";
import { readProgramFailureAudit } from "../lib/ingestion/recipes/program-repair-event.ts";
import {
  programSelectionEvidence,
  readProgramSelectionSource,
  recipeSelectionAction,
  type ProgramSelectionEvidence,
} from "../lib/ingestion/recipes/program-selection.ts";
import { inspectStagedRecipeReview } from "../lib/ingestion/recipes/review-preflight.ts";
import {
  programCandidateApprovalAction,
  recipeReviewPublicationKey,
} from "../lib/ingestion/recipes/review-receipt.ts";
import { recipeBinding, recipeEntryFetchUrl } from "../lib/ingestion/recipes/schema.ts";
import {
  prepareProgramCaptureSet,
  readSealedRecipeManifest,
} from "../lib/ingestion/recipes/sealed-replay.ts";
import {
  recipeSourceAuthorityKey,
  type RecipeSourceAuthorityReview,
} from "../lib/ingestion/recipes/source-authority.ts";
import type { FestivalCandidate } from "../lib/ingestion/types.ts";
// Exercise the installed JavaScript review client in the real HTTP fixture.
import { runDateReviewClient } from "../scripts/lineup-review-client.mjs";
import { dropCaptureBodies } from "./support/capture-bodies.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { withRefusedInserts } from "./support/refused-inserts.ts";
import {
  operatorRequest,
  postRecipeCommand,
  readiness,
  throughOperator,
} from "./support/operator-route.ts";
import { ticketOfferProposalSchema } from "../lib/domain/ticket-offer-review.ts";
import {
  readApprovedTicketOffers,
  ticketOffersDigest,
} from "../lib/ingestion/ticket-offer-proposal-store.ts";
import { missingFactReason, sourceCheckedAt } from "./support/source-check.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

const editionYear = 2027;
const startDate = "2027-07-07";
const endDate = "2027-07-10";
const cadenceSeconds = 86_400;
const sourceCommit = "a".repeat(40);
const editionText = "Example Festival 2027";
const admissionHeading = "Example Festival Passes 2027";
const ordinaryPass = "Weekend pass";

type Observation = {
  lineup?: string[];
  headlinerCount?: number;
  range?: string;
  replacement?: boolean;
  contradictoryEdition?: boolean;
  stockUnknown?: boolean;
  hiddenDate?: boolean;
  movedDateLocator?: boolean;
  movedArtistLocator?: boolean;
  city?: string;
  warningOnly?: boolean;
  rosterTitle?: string;
  rosterScopeEdition?: number;
  rosterMainEdition?: number;
  inconsistentCredit?: boolean;
  movedCardLocator?: boolean;
  conflictingLocality?: boolean;
  competingLocalityStatement?: boolean;
  reopenedStock?: string;
  concealedStock?: boolean;
  stockStylesheet?: string;
  oversizedPair?: boolean;
  canonicalHref?: string;
};

const localityAuthority = {
  visibleLocality: {
    title: editionText,
    format: "germanDottedDayRange",
    separator: " · ",
    primary: {
      scope: "#market > .hero",
      label: { selector: "h1", text: "Secondary Market" },
      statement: ".dates",
    },
    corroborating: {
      scope: "footer > div",
      label: { selector: "h2", text: "Festival Information" },
      statement: "p",
    },
  },
} as const;
const localityFields = ["startDate", "endDate", "city"] as const;
const stockHeading = "Ordinary admission announcement for Example Festival 2027";
const stockClaim = "All ordinary festival passes for Example Festival 2027 are sold out.";
const stockPublishedAt = "2026-07-12T12:23:00+02:00";
const stockArticle =
  '<article id="notice"><h1>' +
  stockHeading +
  '</h1><p class="claim">' +
  stockClaim +
  "</p></article>";
const stockStyle = "<style>.conceal-stock { display: none; }</style>";
const stockAuthority = {
  stockStatement: {
    article: "#notice",
    editorialBoundary: { selector: "#editorial" },
    stylesheetSha256: sha256Text(JSON.stringify([stockStyle])),
    articleStructureSha256: stockStatementStructureSha256(
      load('<main id="editorial">' + stockArticle + "</main>")("#notice"),
    )!,
    heading: { selector: "h1", text: stockHeading },
    statement: { selector: ".claim", text: stockClaim },
    publishedAt: stockPublishedAt,
    articleTextSha256: stockStatementTextSha256(load(stockArticle)("#notice"))!,
  },
};
const rosterTitle = "Lineup - Example Festival 2027 - July 7-8-9-10";
const rosterAuthority = {
  catalogueTitle: {
    format: "englishMonthDayChain",
    template: "Lineup - Example Festival {year} - {range}",
    lineup: {
      scopeMarker: "#bill",
      cardMarker: ".card",
      nameAttribute: "data-credit",
      label: ".name",
      artistLink: "a",
      artistPathPrefix: "/artists/",
      minimumCards: 2,
    },
  },
} as const;

type AlternateWitness =
  | "catalogueTitle"
  | "visibleLocality"
  | "stockStatement"
  | "storedVerification"
  | "complete"
  | "unranked"
  | "undated"
  | "diagnostic"
  | "quiet"
  | "pause"
  | EditionFactKind;
const quietVerification = `
function parse({documents:[doc]}) {
 const html=cheerio.load(doc.body);
 return {status:html("main").text()==="Coming soon"?"noAnnouncement":"withheld"};
}`;
const diagnosticVerification = `
function parse({documents:[doc],editionYear}) {
 const html=cheerio.load(doc.body);
 const text=html("main p").text();
 if(!text.includes("Announcement "+editionYear)) return {status:"withheld"};
 return {status:"confirmed",editionYear,scope:"main",edition:{role:"entry",selector:"p",text},claims:[]};
}`;
const pauseNotice = "The festival pauses in 2027 and returns in 2028.";
const pauseVerification = `
function parse({documents:[doc],editionYear}) {
 const text=cheerio.load(doc.body)("main p").first().text();
 const [year,back]=text.match(/20\\d\\d/g).map(Number);
 if(year!==editionYear) return {status:"withheld"};
 return {status:"confirmed",editionYear,scope:"main",edition:{role:"entry",selector:"p",text},claims:[],
  pause:{announcedReturnYear:back,alternativeEvent:null,mentions:[]}};
}`;
const factPrograms = {
  camping: {
    source: `
function parse({documents:[doc],editionYear}) {
 const html=cheerio.load(doc.body);
 const arrival=html("time").attr("datetime");
 if(!arrival) return {status:"withheld"};
 return {candidate:{status:"parsed",facts:[{field:"arrival",earliestDate:arrival}]}};
}`,
    verification: `
function parse({documents:[doc],editionYear}) {
 const match=doc.body.match(/datetime="(\\d{4}-\\d{2}-\\d{2})"/);
 if(!match || !doc.body.includes("Guidance "+editionYear))return {status:"withheld"};
 return {status:"parsed",editionYear,facts:[{field:"arrival",earliestDate:match[1]}]};
}`,
  },
  arrival: {
    source: `
function parse({documents:[doc]}) {
 const html=cheerio.load(doc.body);
 const day=html("time").text();
 if(!day) return {status:"withheld"};
 return {candidate:{status:"parsed",facts:[{kind:"shuttle",
  description:{en:"Shuttles from "+day,de:"Shuttles ab "+day,ru:"Шаттлы: "+day}}]}};
}`,
    verification: `
function parse({documents:[doc],editionYear}) {
 const day=doc.body.match(/>(\\d+ July)</)?.[1];
 if(!day || !doc.body.includes("Guidance "+editionYear))return {status:"withheld"};
 const description={en:"Shuttles from "+day,de:"Shuttles ab "+day,ru:"Шаттлы: "+day};
 return {status:"parsed",editionYear,facts:[{kind:"shuttle",description}]};
}`,
  },
  venue: {
    source: `
function parse({documents:[doc]}) {
 const html=cheerio.load(doc.body);
 const venue=html("time").attr("data-venue");
 if(!venue) return {status:"withheld"};
 const [name,latitude,longitude]=venue.split(";");
 return {candidate:{status:"parsed",facts:[{name,latitude:+latitude,longitude:+longitude}]}};
}`,
    verification: `
function parse({documents:[doc],editionYear}) {
 const venue=doc.body.match(/data-venue="([^;"]+);([\\d.]+);([\\d.]+)"/);
 if(!venue || !doc.body.includes("Guidance "+editionYear))return {status:"withheld"};
 return {status:"parsed",editionYear,facts:[{name:venue[1],latitude:+venue[2],longitude:+venue[3]}]};
}`,
  },
  overview: {
    source: `
function parse({documents:[doc]}) {
 const html=cheerio.load(doc.body);
 const day=html("time").text();
 if(!day) return {status:"withheld"};
 return {candidate:{status:"parsed",facts:[{summary:{en:"Opens on "+day,de:"Beginn: "+day,ru:"Начало: "+day}}]}};
}`,
    verification: `
function parse({documents:[doc],editionYear}) {
 const day=doc.body.match(/>(\\d+ July)</)?.[1];
 if(!day || !doc.body.includes("Guidance "+editionYear))return {status:"withheld"};
 return {status:"parsed",editionYear,facts:[{summary:{en:"Opens on "+day,de:"Beginn: "+day,ru:"Начало: "+day}}]};
}`,
  },
  saleStart: {
    source: `
function parse({documents:[doc]}) {
 const html=cheerio.load(doc.body);
 const opensOn=html("time").attr("data-sale");
 if(!opensOn) return {status:"withheld"};
 return {candidate:{status:"parsed",facts:[{opensOn,opensAt:"12:00"}]}};
}`,
    verification: `
function parse({documents:[doc],editionYear}) {
 const opensOn=doc.body.match(/data-sale="([\\d-]+)"/)?.[1];
 if(!opensOn || !doc.body.includes("Guidance "+editionYear))return {status:"withheld"};
 return {status:"parsed",editionYear,facts:[{opensOn,opensAt:"12:00"}]};
}`,
  },
  ticketCategories: {
    source: `
function parse({documents:[doc]}) {
 const html=cheerio.load(doc.body);
 const price=html("time").attr("data-pass");
 if(!price) return {status:"withheld"};
 const pass={kind:"full_pass",excerpt:"Festival pass "+price+" EUR",
  price:{amountMinor:Number(price)*100,currency:"EUR"}};
 return {candidate:{status:"parsed",facts:[
  {key:"regular",label:"Festival pass",status:"available",days:3,...pass,
   excerpt:pass.excerpt+", on sale now",stockText:"on sale now"},
  {key:"early",label:"Early pass",status:"sold_out",kind:"full_pass",excerpt:"Early pass sold out"},
  {key:"regular",label:"Camping",status:"unknown",kind:"camping",excerpt:"Camping ticket"},
 ]}};
}`,
    verification: `
function parse({documents:[doc],editionYear}) {
 const price=doc.body.match(/data-pass="(\\d+)"/)?.[1];
 if(!price || !doc.body.includes("Guidance "+editionYear))return {status:"withheld"};
 return {status:"parsed",editionYear,facts:[
  {key:"regular",kind:"full_pass",label:"Festival pass",status:"available",days:3,
   price:{amountMinor:Number(price+"00"),currency:"EUR"},
   excerpt:"Festival pass "+price+" EUR, on sale now",stockText:"on sale now"},
  {key:"early",kind:"full_pass",label:"Early pass",status:"sold_out",excerpt:"Early pass sold out"},
  {key:"regular",kind:"camping",label:"Camping",status:"unknown",excerpt:"Camping ticket"},
 ]};
}`,
  },
};
const fixtureVerification = String.raw`
  function parse({ editionYear, documents }) {
    const [doc] = documents;
    const html = cheerio.load(doc.body);
    if (html(".competing-edition").length) return { status: "withheld" };
    const selector = html(".interval").length ? ".interval" : ".edition-dates";
    const text = html(selector).text();
    const [first, last] = text.split("–");
    const day = (part) => editionYear + "-07-" + part.slice(0, 2);
    const headliners = html(".acts > span[data-headliner]").toArray().map((node) => html(node).text());
    const lineup = html(".acts > span:not([data-headliner])").toArray().map((node) => html(node).text());
    const large = html(".expanded-bill").length;
    const names = (label) => Array.from({length:300},(_,i) => label + i + " " + "é".repeat(58));
    const location = (selector) => ({ role: "entry", selector, text: html(selector).text() });
    return {
      status: "confirmed", scope: "main", editionYear, edition: location("h1"),
      artistListMode: "additive", lineupScope: "announcement",
      claims: [
        {field: "startDate", value: day(first), witness: location(selector)},
        {field: "endDate", value: day(last), witness: location(selector)},
        {field: "headliners", value: large ? names("Headline ") : headliners, witness: location(".acts")},
        {field: "lineup", value: large ? names("Ordinary ") : lineup, witness: location(".acts")},
        {field: "status", value: "partial", witness: location(".acts")},
      ],
    };
  }
`;
const unrankedFields = ["startDate", "endDate", "lineup", "status"] as const;
const undatedFields = ["lineup", "status", "ticketsUrl"] as const;
const undatedVerification = String.raw`
  function parse({editionYear,documents:[doc]}) {
    const html = cheerio.load(doc.body);
    const sourceCredits = html(".acts > span").toArray().map((node) => html(node).text());
    const lineup = sourceCredits.map((name) => name.replace("Artiss", "Artist"));
    const facts = { lineup, status: "partial", ticketsUrl: doc.url.slice(0,-1) + html(".tickets").attr("href") };
    return {
      status: "confirmed", editionYear, sourceCredits,
      documents: [{role: doc.stepId, url: doc.url, observedAt: doc.observedAt}],
      artistListMode: "additive", lineupScope: "announcement", requiredFields: Object.keys(facts), warnings: [],
      claims: Object.entries(facts).map(([field,value]) => ({field,value,role:doc.stepId,excerpt:String(value)})),
    };
  }
`;
const entryRoles = Object.fromEntries(unrankedFields.map((field) => [field, "entry"]));
const completeVerification = `
  function parse({ editionYear, documents: [doc] }) {
    const html = cheerio.load(doc.body);
    const [first, last] = html(".interval").text().split("–");
    const day = (part) => editionYear + "-07-" + part.slice(0, 2);
    const lineup = html(".acts > span:not([data-headliner])").toArray().map((node) => html(node).text());
    const facts = {startDate: day(first), endDate: day(last), lineup, status: "partial"};
    return {
      status: "confirmed", editionYear, requiredFields: ["lineup"],
      warnings: html(".poster-review").length ? ["Check poster"] : [],
      documents: [{ role: doc.stepId, url: doc.url, observedAt: doc.observedAt }],
      claims: Object.entries(facts).map(([field, value]) => ({
        field, value, role: doc.stepId, excerpt: String(value),
      })),
    };
  }
`;
const unrankedVerification = String.raw`
  function parse({ editionYear, documents }) {
    const [doc] = documents;
    const html = cheerio.load(doc.body);
    if (html(".competing-edition").length) return { status: "withheld" };
    const [first, last] = html(".interval").text().split("–");
    const day = (part) => editionYear + "-07-" + part.slice(0, 2);
    const interval = {startDate: day(first), endDate: day(last)};
    const lineup = html(".acts > span").toArray().map((node) => html(node).text());
    const facts = {...interval, lineup, status: "partial"};
    return {
      status: "confirmed", editionYear, interval,
      documents: [{ role: doc.stepId, url: doc.url, observedAt: doc.observedAt }],
      artistListMode: "additive", lineupScope: "announcement",
      claims: Object.entries(facts).map(([field, value]) => ({
        field, value, role: doc.stepId, excerpt: String(value),
      })),
    };
  }
`;
const verifiedFields = ["startDate", "endDate", "headliners", "lineup", "status"] as const;

function storedProgram(slug: string, witness?: AlternateWitness) {
  if (witness === "quiet")
    return `
    function parse({documents:[doc]}) {
      const notice = cheerio.load(doc.body)(".notice").text();
      return {candidate:{
        festivalSlug:${JSON.stringify(slug)},schemaVersion:1,sourceUrl:doc.url,fetchedAt:doc.observedAt,
        evidence:[],observedEditionYears:[],warnings:notice==="Coming soon"?[]:["Unrecognized page"],
      }};
    }`;
  if (witness === "diagnostic" || witness === "pause")
    return `
    function parse({documents:[doc]}) {
      const notice = cheerio.load(doc.body)(".notice").text();
      return {candidate:{
        festivalSlug:${JSON.stringify(slug)},schemaVersion:1,sourceUrl:doc.url,fetchedAt:doc.observedAt,
        evidence:[],observedEditionYears:[],warnings:[notice],
        ${witness === "pause" ? "pause:{announcedReturnYear:2028,alternativeEvent:null}," : ""}
      }};
    }`;
  if (witness === "complete")
    return `
      function parse({editionYear,documents:[doc]}) {
        const html=cheerio.load(doc.body);
        const [first,last]=html("[data-fixture-range]").text().split("–");
        const facts={
          startDate: editionYear+"-07-"+first, endDate: editionYear+"-07-"+last.slice(0,2),
          lineup: html(".acts span").toArray().slice(1).map((n)=>html(n).text()),status:"partial",
        };
        return {candidate:{
          ...facts, festivalSlug: ${JSON.stringify(slug)}, schemaVersion:1, sourceUrl:doc.url, fetchedAt:doc.observedAt,
          evidence:Object.keys(facts).map(field=>({field,sourceUrl:doc.url,observedAt:doc.observedAt})),
          observedEditionYears:[editionYear], warnings:doc.body.includes("See poster")?["Check poster"]:[],
        }};
      }`;
  if (witness === "undated")
    return `
      function parse({editionYear,documents:[doc]}) {
        const html=cheerio.load(doc.body);
        const lineup=html("[data-fixture-artist]").toArray().map(n=>html(n).text().replace("Artiss","Artist"));
        const facts={lineup,status:"partial",ticketsUrl:doc.url+"tickets"};
        return {candidate:{
          ...facts, festivalSlug: ${JSON.stringify(slug)}, schemaVersion:1, sourceUrl:doc.url, fetchedAt:doc.observedAt,
          evidence:Object.keys(facts).map(field=>({field,sourceUrl:doc.url,observedAt:doc.observedAt})),
          observedEditionYears:[editionYear], warnings:[], artistListMode:"additive", lineupScope:"announcement",
        }};
      }`;
  if (witness === "unranked")
    return `
      function parse({editionYear,documents:[doc]}) {
        const html=cheerio.load(doc.body);
        const [first,last]=html("[data-fixture-range]").text().split("–");
        const facts={
          startDate: editionYear+"-07-"+first, endDate: editionYear+"-07-"+last.slice(0,2),
          lineup: html(".acts span").toArray().map((n)=>html(n).text()),status:"partial",
        };
        return {candidate:{
          ...facts, festivalSlug: ${JSON.stringify(slug)}, schemaVersion:1, sourceUrl:doc.url, fetchedAt:doc.observedAt,
          evidence:Object.keys(facts).map(field=>({field,sourceUrl:doc.url,observedAt:doc.observedAt})),
          observedEditionYears:[editionYear], warnings:[], artistListMode:"additive", lineupScope:"announcement",
        }};
      }`;
  if (witness === "storedVerification")
    return (
      "const festivalSlug = " +
      JSON.stringify(slug) +
      ";\n" +
      String.raw`
      function parse({ editionYear, documents }) {
        const [doc] = documents;
        const html = cheerio.load(doc.body);
        const [, first, last] = /^(\d{2})–(\d{2})\.07\.2027$/.exec(html(".interval").text());
        const headliners = html(".acts > span[data-headliner]").toArray().map((node) => html(node).text());
        const acts = html(".acts > span:not([data-headliner])").toArray().map((node) => html(node).text());
        const large = html(".expanded-bill").length;
        const names = (label) => Array.from({length:300},(_,i) => label + i + " " + "é".repeat(58));
        const facts = {
          startDate: editionYear + "-07-" + first, endDate: editionYear + "-07-" + last,
          headliners: large ? names("Headline ") : headliners, lineup: large ? names("Ordinary ") : acts,
          status: "partial",
        };
        return { candidate: {
          ...facts, festivalSlug, schemaVersion: 1, sourceUrl: doc.url, fetchedAt: doc.observedAt,
          evidence: Object.keys(facts).map((field) => ({
            field, sourceUrl: doc.url, observedAt: doc.observedAt,
            contentHash: "0".repeat(64), excerpt: "Guest-only evidence",
          })),
          warnings: [], observedEditionYears: [editionYear], artistListMode: "additive", lineupScope: "announcement",
        }};
      }
    `
    );
  if (witness === "stockStatement")
    return `
      function parse(input) {
        const doc = input.documents[0];
        const html = cheerio.load(doc.body);
        if (html(".claim").text() !== ${JSON.stringify(stockClaim)}) throw new Error("Unmatched source");
        const trace = html("meta[name=fixture-trace]").attr("content");
        return { candidate: {
          schemaVersion: 1, festivalSlug: ${JSON.stringify(slug)}, sourceUrl: doc.url, fetchedAt: doc.observedAt,
          ticketStatus: "sold_out",
          evidence: [{ field: "ticketStatus", sourceUrl: doc.url, observedAt: doc.observedAt,
            ...(trace && { excerpt: trace }),
          }],
          warnings: [], observedEditionYears: [input.editionYear],
        } };
      }
    `;
  if (witness === "visibleLocality")
    return (
      "const festivalSlug = " +
      JSON.stringify(slug) +
      String.raw`;
      function parse(input) {
        const doc = input.documents[0];
        const html = cheerio.load(doc.body);
        const line = html("#market > .hero > .dates:not([data-layout])").text();
        const [, start, end, city] = /^(\d{2})\.–(\d{2})\. Juli 2027 · (.+)$/u.exec(line);
        const fields = { startDate: "2027-07-" + start, endDate: "2027-07-" + end, city };
        return {
          candidate: {
            schemaVersion: 1, festivalSlug, sourceUrl: doc.url, fetchedAt: doc.observedAt, ...fields,
            evidence: Object.keys(fields).map((field) => ({ field, sourceUrl: doc.url, observedAt: doc.observedAt })),
            warnings: [], observedEditionYears: [input.editionYear],
          },
          sourceProof: { document: doc.stepId, kind: "visibleLocality" },
        };
      }
    `
    );
  if (witness === "catalogueTitle")
    return (
      "const festivalSlug = " +
      JSON.stringify(slug) +
      String.raw`;
      function parse(input) {
        const doc = input.documents[0];
        const html = cheerio.load(doc.body);
        const lineup = html("#bill > .card > .name:not([data-layout])")
          .toArray().map((node) => html(node).text());
        return {
          candidate: {
            schemaVersion: 1, festivalSlug, sourceUrl: doc.url, fetchedAt: doc.observedAt,
            lineup, evidence: [{ field: "lineup", sourceUrl: doc.url, observedAt: doc.observedAt }],
            warnings: [], observedEditionYears: [input.editionYear],
          },
          sourceProof: { document: doc.stepId, kind: "catalogueTitle", scope: "#bill" },
        };
      }
    `
    );
  return (
    "const festivalSlug = " +
    JSON.stringify(slug) +
    ";\n" +
    String.raw`
    function parse(input) {
      const doc = input.documents[0];
      const html = cheerio.load(doc.body);
      const base = {
        schemaVersion: 1, festivalSlug, sourceUrl: doc.url, fetchedAt: doc.observedAt,
        evidence: [],
        warnings: html(".poster-review").length ? ["Lineup poster has no performer text"] : [],
        observedEditionYears: [2027],
      };
      if (html(".competing-edition").length) {
        return { candidate: {
          ...base,
          observedEditionYears: [2027, Number(html(".competing-edition").text())],
          warnings: ["Conflicting official edition notices"],
        } };
      }
      const intervalSelector = ".interval";
      const [, first, last] = /^(\d{2})–(\d{2})\.07\.2027$/.exec(html("[data-fixture-range]").text());
      const acts = html(".acts > span").toArray().map((node) => html(node).text());
      const facts = {
        startDate: "2027-07-" + first,
        endDate: "2027-07-" + last,
        status: "partial",
        lineup: acts,
        ticketsUrl: new URL(html(".tickets").attr("href"), doc.url).href,
      };
      if (html(".ordinary a").length && html(".price").text()) facts.ticketStatus = "available";
      const event = html('script[type="application/ld+json"]').text();
      if (event) facts.city = JSON.parse(event).location.address.addressLocality;
      return {
        candidate: {
          ...base,
          ...facts,
          ...(html(".acts").attr("data-mode") === "announced" && {
            artistListMode: "additive",
            lineupScope: "announcement",
          }),
          evidence: Object.keys(facts).map((field) => ({
            field, sourceUrl: doc.url, observedAt: doc.observedAt,
          })),
        },
        sourceProof: {
          document: doc.stepId, scope: "main", edition: "h1", interval: intervalSelector,
          lineup: { scope: ".acts", items: "span" }, ticketsLink: ".tickets",
          admission: {
            scope: ".admission", heading: "h2", cards: ".ordinary",
            product: "h3", duration: ".duration", price: ".price",
          },
        },
      };
    }
  `
  );
}

async function fixture(
  t: TestContext,
  entryFetchPath?: string,
  currentCity?: string,
  witness?: AlternateWitness,
  approvedTicketsPath = "/tickets",
  reviewOnly: boolean | "rosterAdditions" | "lineupChanges" = false,
  testCaptureLimit = false,
) {
  const titleRoster = witness === "catalogueTitle";
  const locality = witness === "visibleLocality";
  const stock = witness === "stockStatement";
  const factKind = editionFactKinds.find((kind) => kind === witness);
  const manual = Boolean(factKind) || witness === "quiet";
  const unranked = witness === "unranked";
  const undated = witness === "undated";
  const quiet = witness === "quiet";
  const pause = witness === "pause";
  const diagnostic = witness === "diagnostic" || quiet || pause;
  const complete = witness === "complete";
  const claimedFields = undated
    ? undatedFields
    : unranked || complete
      ? unrankedFields
      : verifiedFields;
  const storedVerification = witness === "storedVerification" || unranked || complete;
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected external request"));
  const key = randomUUID().replaceAll("-", "");
  const slug = "native-candidate-" + key;
  const origin = "https://" + slug + ".example.test";
  const url = origin + "/";
  const ticketsUrl = origin + "/tickets";
  const checkoutUrl = origin + "/checkout";
  const admin = await db.user.create({ data: { email: key + "@example.test", role: "ADMIN" } });
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Example Festival",
      country: "Germany",
      countryCode: "DE",
      city: currentCity,
      officialUrl: url,
      genres: [],
    },
  });
  const edition = await db.festivalEdition.create({
    data: {
      festivalId: festival.id,
      year: editionYear,
      startDate: new Date(startDate),
      endDate: new Date(endDate),
      status: "PARTIAL",
      completeness: "PARTIAL",
      recordState: "CURRENT",
      sourceUpdatedAt: new Date("2026-01-01"),
      ticketStatus: "AVAILABLE",
      ticketsUrl,
    },
  });
  const source = await db.festivalSource.create({
    data: {
      festivalId: festival.id,
      festivalSlug: slug,
      editionId: edition.id,
      editionYear,
      url,
      strategies: manual ? ["manual_review"] : ["json_ld_event", "html_fallback"],
      parserKey: manual ? "manual_review" : "json_ld_event+html_fallback",
      refreshPolicy: "daily",
      cadenceSeconds,
      nextRunAt: new Date(Date.now() + 60_000),
      enabled: true,
      configurationBackfilledAt: new Date(),
    },
  });
  const where = { id: source.id };
  const scope = { sourceId: source.id, editionId: edition.id, actorId: admin.id };
  t.after(() =>
    db.$transaction(async (tx) => {
      await tx.importerRecipeCaptureBody.deleteMany({ where: { run: { sourceId: source.id } } });
      await tx.importerRecipeOriginBudget.deleteMany({ where: { origin } });
      await tx.festivalSource.update({ where, data: { enabled: false } });
    }),
  );
  const suffix = key.slice(0, 8);
  const createArtist = (name: string, alias: string) =>
    db.artist.create({
      data: {
        slug: name.toLowerCase().replaceAll(" ", "-") + "-" + suffix,
        name: name + " " + suffix,
        aliases: [alias + " " + suffix],
        genres: [],
        recentSetlists: [],
        freshness: {},
        identityState: "UNRESOLVED",
      },
    });
  const headliner = await createArtist("Lead Artist", "Lead Credit");
  const first = await createArtist("First Artist", "First Credit");
  const second = await createArtist("Second Artist", "Second Credit");
  const addition = await createArtist("Additional Artist", "Additional Credit");
  const secondAddition = await createArtist("Later Artist", "Later Credit");
  await db.lineupEntry.createMany({
    data: [
      {
        editionId: edition.id,
        artistId: headliner.id,
        billing: titleRoster ? "LINEUP" : "HEADLINER",
        position: 0,
      },
      {
        editionId: edition.id,
        artistId: first.id,
        billing: "LINEUP",
        position: titleRoster ? 1 : 0,
      },
      {
        editionId: edition.id,
        artistId: second.id,
        billing: "LINEUP",
        position: titleRoster ? 2 : 1,
      },
    ],
  });

  const originalBill = [headliner.aliases[0], first.aliases[0], second.name];
  const html = ({
    lineup = originalBill,
    headlinerCount = 1,
    range = "07–10.07.2027",
    replacement = false,
    contradictoryEdition = false,
    stockUnknown = false,
    hiddenDate = false,
    movedDateLocator = false,
    movedArtistLocator = false,
    city = currentCity,
    warningOnly = false,
    rosterTitle: title = rosterTitle,
    rosterScopeEdition,
    rosterMainEdition,
    inconsistentCredit = false,
    movedCardLocator = false,
    conflictingLocality = false,
    competingLocalityStatement = false,
    reopenedStock,
    concealedStock = false,
    stockStylesheet = stockStyle,
    oversizedPair = false,
    canonicalHref = url,
  }: Observation = {}) => {
    if (quiet) {
      const label = contradictoryEdition ? "Archive 2026" : "Coming soon";
      return `<main class="${movedDateLocator ? "revised" : "notice"}">${label}</main>`;
    }
    if (pause)
      return [
        `<head><link rel="canonical" href="${url}"></head><main><p class="notice">${pauseNotice}</p>`,
        contradictoryEdition ? "<p>Tickets for 2027 are on sale</p></main>" : "</main>",
      ].join("");
    if (diagnostic)
      return [
        '<head><link rel="canonical" href="' + url + '"></head><main>',
        '<p class="' + (movedDateLocator ? "revised" : "notice") + '">',
        contradictoryEdition ? "Conflicting notice" : "Announcement 2027 pending",
        '</p><a href="/store">Merchandise</a></main>',
      ].join("");
    if (factKind) {
      const tag = movedDateLocator ? "span" : "time";
      const year = contradictoryEdition ? 2026 : editionYear;
      const venue =
        'data-venue="Fixture Fortress;50.25;15.75" data-sale="2027-03-24" data-pass="199"';
      const shown = `<${tag} datetime="2027-07-06" ${venue}>6 July</${tag}>`;
      // Official guidance pages pass 512 KiB, where the database checks the approval again. One kind shows it.
      return `<main><h1>Guidance ${year}</h1>${shown}</main>`.padEnd(
        factKind === "camping" ? 600 * 1024 : 0,
      );
    }
    if (stock) {
      return [
        `<head><link rel="canonical" href="${url}">`,
        `<meta property="og:url" content="${url}">`,
        `<meta property="article:published_time" content="${stockPublishedAt}">${stockStylesheet}</head>`,
        '<body><main id="editorial">' +
          (concealedStock
            ? stockArticle.replace('id="notice"', 'id="notice" class="conceal-stock"')
            : stockArticle),
        reopenedStock ? "<p>" + reopenedStock + "</p>" : "",
        "</main></body>",
      ].join("");
    }
    if (locality) {
      const interval = range.replace(/^(\d{2})–(\d{2})\.07\.2027$/, "$1.–$2. Juli 2027");
      const statement = interval + " · " + city;
      const footer = conflictingLocality ? interval + " · Different Town" : statement;
      return [
        "<head><title>" + editionText + "</title></head>",
        '<main id="market"><div class="hero"><h1>Secondary Market</h1>',
        '<p class="dates"' + (movedDateLocator ? ' data-layout="new"' : "") + ">",
        statement + "</p>",
        competingLocalityStatement ? "<span>" + interval + " · Different Town</span>" : "",
        "</div><p>Resale offers open soon</p></main>",
        "<footer><div><h2>Festival Information</h2><p>" + footer + "</p></div></footer>",
      ].join("");
    }
    if (titleRoster)
      return [
        '<head><link rel="canonical" href="' + url + '"><title>' + title + "</title></head>",
        "<body><main>",
        rosterMainEdition ? "<h1>Lineup " + rosterMainEdition + "</h1>" : "",
        '<div id="bill"' +
          (rosterScopeEdition ? ' data-edition-year="' + rosterScopeEdition + '"' : "") +
          ">",
        ...lineup.map(
          (name, index) =>
            '<div class="card" data-credit="' +
            name.toLowerCase() +
            '"><a href="/artists/act-' +
            index +
            '/" title="' +
            (inconsistentCredit && index === 0 ? addition.name : name) +
            '">Details</a><p class="name"' +
            (movedCardLocator && index === 0 ? ' data-layout="new"' : "") +
            ">" +
            name +
            "</p></div>",
        ),
        "</div></main></body>",
      ].join("");
    return [
      '<head><link rel="canonical" href="' + canonicalHref + '">',
      city === undefined
        ? ""
        : '<script type="application/ld+json">' +
          JSON.stringify({
            "@type": "MusicEvent",
            "@id": "#main-event",
            name: editionText,
            url,
            startDate,
            endDate,
            location: { address: { addressLocality: city } },
          }) +
          "</script>",
      "</head><body>",
      '<main data-fixture-edition="current"><h1>' + editionText + "</h1>",
      '<p data-fixture-range class="' +
        (movedDateLocator ? "edition-dates" : "interval") +
        '"' +
        (hiddenDate ? " hidden" : "") +
        ">" +
        range +
        "</p>",
      contradictoryEdition
        ? storedVerification
          ? '<h2 class="competing-edition">Example Festival 2027 conflicting headliner</h2>'
          : '<p class="competing-edition">2028</p>'
        : "",
      warningOnly ? '<p class="poster-review">See poster</p>' : "",
      oversizedPair ? '<p class="expanded-bill">Fixture official expanded bill.</p>' : "",
      '<div class="acts" data-mode="' + (replacement ? "replacement" : "announced") + '">',
      lineup
        .map(
          (name, index) =>
            (movedArtistLocator ? "<span data-revised-artist" : "<span data-fixture-artist") +
            (storedVerification && index < headlinerCount ? " data-headliner" : "") +
            ">" +
            name +
            "</span>",
        )
        .join(reviewOnly === "rosterAdditions" ? "\n\t" : ""),
      '</div><a class="tickets" href="' + approvedTicketsPath + '">Tickets</a></main>',
      '<section class="admission"><h2>' + admissionHeading + '</h2><article class="ordinary">',
      "<h3>" + ordinaryPass + '</h3><span class="duration">4 days</span>',
      stockUnknown || currentCity !== undefined
        ? ""
        : '<p class="price">99 EUR</p><a href="/checkout">Buy</a>',
      "</article></section></body>",
    ].join("");
  };
  const binding = recipeBinding.parse({
    version: 1,
    bindingId: "native-candidate",
    revision: 1,
    editionYear,
    origin,
    entryPath: "/",
    ...(entryFetchPath && { entryFetchPath }),
    documentPaths: ["/"],
  });
  const recipe = {
    version: 2,
    recipeId: binding.bindingId,
    revision: 1,
    engine: RECIPE_PROGRAM_ENGINE,
    source: storedProgram(slug, witness),
    ...(factKind && factPrograms[factKind]),
    ...(storedVerification && { verification: fixtureVerification }),
    ...(complete && { verification: completeVerification }),
    ...(unranked && { verification: unrankedVerification, verificationExecution: "perDocument" }),
    ...(undated && { verification: undatedVerification }),
    ...(diagnostic && { verification: quiet ? quietVerification : diagnosticVerification }),
    ...(pause && { verification: pauseVerification }),
  } as const;
  const registered = await registerRecipeDraft(databaseOf(db), scope, binding, recipe);
  assert("auditId" in registered);
  const { sourceSha256, pairSha256, verificationSha256 } = recipeSourceAuthorityKey(
    source,
    1,
    validateStoredRecipeDraft(binding, recipe, 1),
  );
  const { id: authorityAuditId } = await recordRecipeSourceAuthority(databaseOf(db), {
    sourceId: source.id,
    revision: 1,
    actorId: admin.id,
    review: {
      version: 1,
      sourceSha256,
      pairSha256,
      legacyCommitSha: "1".repeat(40),
      inventoryEvidenceSha256: "2".repeat(64),
      transport: "directEntry",
      fields: titleRoster
        ? ["lineup"]
        : locality
          ? [...localityFields]
          : [
              "startDate",
              "endDate",
              "status",
              "lineup",
              ...(currentCity === undefined
                ? ["ordinaryAdmission" as const]
                : ["ticketsUrl" as const, "city" as const]),
            ],
      effects: locality
        ? ["publication", "dateMovedNotification", "manualReview"]
        : [
            "publication",
            "dateMovedNotification",
            "otherNotifications",
            "provider",
            "manualReview",
          ],
      ...(verificationSha256 && {
        verificationSha256,
        fields: [...claimedFields],
        ...(reviewOnly === true && { effects: ["manualReview" as const] }),
        ...(reviewOnly === "rosterAdditions" && {
          effects: ["publication", "manualReview", "otherNotifications"],
        }),
      }),
      ...(stock && {
        fields: ["ticketStatus" as const],
        effects: ["publication" as const, "otherNotifications" as const, "manualReview" as const],
      }),
      ...(factKind && {
        fields: [factKind],
        effects: ["publication" as const, "manualReview" as const],
      }),
      ...(diagnostic && { fields: ["diagnostic" as const], effects: ["manualReview" as const] }),
    },
  });
  const fetchUrl = recipeEntryFetchUrl(binding);
  const acquisition: [CaptureAcquisition] = [
    {
      requestedUrl: fetchUrl,
      finalUrl: fetchUrl,
      redirects: [],
      status: 200,
      contentType: "text/html",
    },
  ];
  const captures = [
    {
      url,
      body: testCaptureLimit ? html({ canonicalHref: origin }) : html(),
      format: "html" as const,
      observedAt: new Date(Date.now() - 3_000).toISOString(),
    },
  ];
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const version = currentCity === undefined ? 4 : 5;
  const baseline = () => readRecipeCatalogueContext(databaseOf(db), edition.id, version);
  const sealed = prepareProgramCaptureSet(binding, recipe, captures, expiresAt, acquisition);
  const result = await runRecipeProgram(recipe.source, programCaptureInput(binding, captures));
  assert(result.status === "parsed", JSON.stringify(result));
  const programEvidence: ProgramSelectionEvidence = {
    version: 1,
    profile: "candidate",
    registrationAuditId: registered.auditId,
    authorityAuditId,
    allowedFields: titleRoster
      ? ["lineup"]
      : locality
        ? [...localityFields]
        : [
            "lineup",
            "startDate",
            "endDate",
            "status",
            "ticketsUrl",
            currentCity === undefined ? "ticketStatus" : "city",
          ],
    evidenceAuthority: titleRoster
      ? rosterAuthority
      : locality
        ? localityAuthority
        : {
            editionText,
            editionMarker: { attribute: "data-fixture-edition", value: "current" },
            artistMarker: "data-fixture-artist",
            tickets: { url: origin + approvedTicketsPath, text: "Tickets" },
            ...(currentCity !== undefined
              ? {
                  structuredEvent: { id: url + "#main-event", name: editionText },
                }
              : {
                  admission: {
                    headingText: admissionHeading,
                    sectionMarker: ".admission",
                    headingMarker: "h2",
                    cardMarker: ".ordinary",
                    productText: ordinaryPass,
                    durationText: "4 days",
                    currency: "EUR",
                    checkoutUrl,
                    buyText: "Buy",
                    soldOutText: "Sold out",
                  },
                }),
          },
    ...(stock && { allowedFields: ["ticketStatus" as const], evidenceAuthority: stockAuthority }),
    ...(verificationSha256 && {
      allowedFields: diagnostic ? [] : [...claimedFields],
      evidenceAuthority: {
        storedVerification: {
          sha256: verificationSha256,
          ...(diagnostic && { diagnosticOnly: true, reviewOnly: true }),
          ...(quiet && { noAnnouncement: true }),
          ...(pause && { proposePause: true }),
          ...((unranked || complete) && { documentRoles: entryRoles }),
          ...(complete && { completeCandidate: { requiredFields: ["lineup" as const] } }),
          ...(undated && {
            documentRoles: Object.fromEntries(undatedFields.map((field) => [field, "entry"])),
            completeCandidate: { requiredFields: [...undatedFields] },
          }),
          ...(reviewOnly && reviewOnly !== "lineupChanges" && { reviewOnly: true }),
          ...(reviewOnly === "lineupChanges" && { reviewLineupChanges: true }),
          ...(reviewOnly === "rosterAdditions" && { reviewRosterAdditions: true }),
        },
      },
    }),
    ...(factKind && {
      allowedFields: [factKind],
      evidenceAuthority: {
        [factKind]: {
          sha256: verificationSha256!,
          editionId: edition.id,
          city: currentCity!,
          countryCode: "DE",
          organizerHost: new URL(url).hostname,
        },
      },
    }),
    acquisition,
    expiresAt,
    programSha256: sealed.manifest.programSha256,
    manifestSha256: sealed.sha256,
    baselineSha256: jsonDigest(await baseline()),
    outputSha256: jsonDigest(result.value),
  };
  if (factKind) {
    const approved = programEvidence.evidenceAuthority[factKind]!;
    const select = (evidence: ProgramSelectionEvidence) =>
      changeRecipeActivation(databaseOf(db), {
        ...scope,
        expectedGeneration: 0,
        reason: "Require the exact organizer, edition and verifier",
        target: { revision: 1, captures, programEvidence: evidence },
      });
    for (const override of [
      { city: "Other" },
      { editionId: "another" },
      { organizerHost: "other.example.test" },
      { countryCode: "FR" },
      { sha256: "8".repeat(64) },
    ])
      await assert.rejects(
        select({
          ...programEvidence,
          evidenceAuthority: { [factKind]: { ...approved, ...override } },
        }),
        /registration or source did not match/,
      );
    await assert.rejects(
      select({ ...programEvidence, allowedFields: [factKind, "lineup"] }),
      /Invalid executable recipe selection evidence/,
    );
    const otherKind = factKind === "camping" ? "arrival" : "camping";
    await assert.rejects(
      select({
        ...programEvidence,
        allowedFields: [otherKind],
        evidenceAuthority: { [otherKind]: approved },
      }),
      /registration or source did not match/,
    );
    await assert.rejects(
      select({ ...programEvidence, acquisition: [{ ...acquisition[0], contentType: null }] }),
      /Invalid executable recipe selection evidence/,
    );
  }
  if (unranked) {
    const select = (evidence: ProgramSelectionEvidence) =>
      changeRecipeActivation(databaseOf(db), {
        ...scope,
        expectedGeneration: 0,
        reason: "Require exact four-field entry authority for this announcement",
        target: { revision: 1, captures, programEvidence: evidence },
      });
    for (const documentRoles of [
      { ...entryRoles, lineup: "child" },
      { ...entryRoles, ticketsUrl: "entry" },
      { ...entryRoles, headliners: "entry" },
    ]) {
      await assert.rejects(
        select({
          ...programEvidence,
          evidenceAuthority: {
            storedVerification: {
              sha256: verificationSha256!,
              reviewOnly: true,
              reviewRosterAdditions: true,
              documentRoles,
            },
          },
        }),
        /Invalid executable recipe selection evidence/,
      );
    }
    await assert.rejects(
      select({ ...programEvidence, allowedFields: [...verifiedFields] }),
      /Invalid executable recipe selection evidence/,
    );
  }
  if (testCaptureLimit) {
    const oversize = [
      { ...captures[0], body: html({ oversizedPair: true, canonicalHref: origin }) },
    ];
    const input = programCaptureInput(binding, oversize);
    assert(recipe.verification);
    const parser = await runRecipeProgram(recipe.source, input);
    const verification = await runRecipeProgram(recipe.verification, input);
    assert(parser.status === "parsed", JSON.stringify(parser));
    assert(verification.status === "parsed", JSON.stringify(verification));
    const { candidate } = parser.value;
    assert.equal(
      verifyStoredCandidate(
        candidate,
        input.documents[0],
        {
          sourceUrl: url,
          festivalSlug: slug,
          editionYear,
          allowedFields: verifiedFields,
        },
        verification,
      ).status,
      "verified",
    );
    const serialized = JSON.stringify({ result: parser, verification });
    assert.ok(serialized.length < MAX_SERIALIZED_RESULT_BYTES);
    assert.ok(Buffer.byteLength(serialized, "utf8") > MAX_SERIALIZED_RESULT_BYTES);
    const oversizeManifest = prepareProgramCaptureSet(
      binding,
      recipe,
      oversize,
      expiresAt,
      acquisition,
    );
    await assert.rejects(
      changeRecipeActivation(databaseOf(db), {
        ...scope,
        expectedGeneration: 0,
        reason: "Reject an oversized paired result before selection",
        target: {
          revision: 1,
          captures: oversize,
          programEvidence: {
            ...programEvidence,
            manifestSha256: oversizeManifest.sha256,
            outputSha256: jsonDigest(parser.value),
          },
        },
      }),
      /Executable recipe result exceeds its capture limit/,
    );
    assert.equal(
      await db.importerRecipeActivation.findUnique({ where: { sourceId: source.id } }),
      null,
    );
  }
  if (titleRoster) {
    const conflicting = [
      { ...captures[0], body: html({ rosterTitle: rosterTitle.replace("7-8-9-10", "8-9-10-11") }) },
    ];
    const wrongTitle = prepareProgramCaptureSet(
      binding,
      recipe,
      conflicting,
      expiresAt,
      acquisition,
    );
    await assert.rejects(
      () =>
        changeRecipeActivation(databaseOf(db), {
          ...scope,
          expectedGeneration: 0,
          reason: "Reject an official title for a different interval",
          target: {
            revision: 1,
            captures: conflicting,
            programEvidence: { ...programEvidence, manifestSha256: wrongTitle.sha256 },
          },
        }),
      /programCandidateEvidenceUnproven/,
    );
  }
  if (stock) {
    await assert.rejects(
      () =>
        changeRecipeActivation(databaseOf(db), {
          ...scope,
          expectedGeneration: 0,
          reason: "The unrelated generic candidate scope cannot use the stock article approval",
          target: {
            revision: 1,
            captures,
            programEvidence: { ...programEvidence, evidenceAuthority: { editionText } },
          },
        }),
      /registration or source did not match/,
    );
  }
  await changeRecipeActivation(databaseOf(db), {
    ...scope,
    expectedGeneration: 0,
    reason: "Confirm the exact synthetic candidate and its ordinary ticket evidence",
    target: { revision: 1, captures, programEvidence },
  });

  const state = () => db.festivalSource.findUniqueOrThrow({ where });
  const lineup = () =>
    db.lineupEntry.findMany({
      where: { editionId: edition.id },
      orderBy: [{ billing: "asc" }, { position: "asc" }],
      select: { id: true, artistId: true, billing: true, position: true },
    });
  const publications = () =>
    db.catalogPublication.findMany({
      where: { festivalSlug: slug },
      include: { playlistRefresh: true, notificationOutbox: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
  const refresh = () =>
    databaseOf(db).transaction((tx) =>
      claimRefreshRecipeLease(tx, {
        sourceId: source.id,
        editionId: edition.id,
        revision: 1,
        generation: 1,
        now: new Date(),
        ttlMs: 120_000,
        owner: randomUUID(),
      }),
    );
  async function claimFixtureSlot() {
    await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
    return claimRecipeSourceLease(databaseOf(db), {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
  }
  async function observe(
    observation?: Observation,
    claimed?: NonNullable<Awaited<ReturnType<typeof claimRecipeSourceLease>>>,
  ) {
    const body = html(observation);
    const lease = claimed ?? (await claimFixtureSlot());
    assert(lease);
    assert.equal(lease.catalogueContext?.version, version);
    const requests: string[] = [];
    const result = await executeDueRecipe(
      databaseOf(db),
      lease,
      { trigger: "adminRefresh" in lease ? "MANUAL" : "SCHEDULE", sourceCommit },
      () => async (target, options) => {
        assert.equal(target, fetchUrl);
        assert.equal(options?.redirect, "manual");
        requests.push(target);
        return Object.defineProperty(
          new Response(body, {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
          "url",
          { value: fetchUrl },
        );
      },
    );
    assert.deepEqual(requests, [fetchUrl]);
    const capture = await db.importerRecipeCaptureRun.findUniqueOrThrow({
      where: { pinId: lease.pin.attemptId },
      include: {
        stagedAttempt: { include: { candidate: { include: { diffs: true, evidence: true } } } },
      },
    });
    const manifest = readSealedRecipeManifest(capture.manifest, capture.manifestSha256);
    assert(manifest?.version === 3);
    assert.equal(manifest.documents[0].sha256, sha256Text(body));
    assert.equal(manifest.documents[0].url, url);
    assert.equal(manifest.documents[0].acquisition?.finalUrl, fetchUrl);
    if (capture.stagedAttempt) {
      assert.equal(capture.stagedAttempt.requestedUrl, url);
      assert.equal(capture.stagedAttempt.finalUrl, fetchUrl);
    }
    assert.equal(capture.recordedBy, RECIPE_WORKER_LABEL);
    const current = await state();
    assert.equal(current.leaseOwner, null);
    assert.equal(current.leaseExpiresAt, null);
    const event = await readRecipeImportEvent(databaseOf(db), lease.pin.attemptId);
    return { result, capture, manifest, current, event, lease };
  }
  return {
    admin,
    edition,
    source,
    slug,
    url,
    binding,
    recipe,
    html,
    acquisition,
    captures,
    programEvidence,
    ticketsUrl,
    originalBill,
    headliner,
    first,
    second,
    addition,
    secondAddition,
    refresh,
    observe,
    state,
    baseline,
    lineup,
    publications,
  };
}

for (const kind of editionFactKinds)
  test(`${kind} needs signed approval for each change and renews itself unchanged`, (t) =>
    reviewsEditionFacts(t, kind));

// Camping has a decision of its own. All other kinds share one.
for (const kind of ["camping", "arrival"] as const)
  test(`approved ${kind} survives a parser repair and a rollback`, (t) =>
    repairsEditionFacts(t, kind));

/** The approved categories as the page shows them, in the shape that the other kinds share. */
async function readTicketCategories(editionId: string) {
  return (await readApprovedTicketOffers(databaseOf(db), [editionId])).map(({ proposal }) => ({
    offers: proposal.offers.map(({ key, status, price }) => [key, status, price?.amountMinor]),
    sourceUrl: proposal.sourceUrl,
    checkedOn: proposal.observedAt.slice(0, 10),
  }));
}

/** Change the last approved categories as if an earlier check had found this price. */
async function storeTicketPrice(editionId: string, amountMinor: number, checkedOn: Date) {
  const { id, proposal } = await db.ticketOfferProposalSnapshot.findFirstOrThrow({
    where: { editionId, decision: { is: { decision: "approve" } } },
    orderBy: { observedAt: "desc" },
  });
  const observedAt = checkedOn.toISOString();
  const { offers, ...batch } = ticketOfferProposalSchema.parse(proposal);
  const changed = ticketOfferProposalSchema.parse({
    ...batch,
    observedAt,
    offers: offers.map((offer) => ({
      ...offer,
      observedAt,
      price: offer.price && { ...offer.price, amountMinor },
    })),
  });
  const contentHash = ticketOffersDigest(changed);
  await db.ticketOfferProposalSnapshot.update({
    where: { id },
    data: { observedAt, proposal: changed, contentHash, decision: { update: { contentHash } } },
  });
}

async function editionFactsFixture(t: TestContext, kind: EditionFactKind) {
  const f = await fixture(t, undefined, "Town", kind);
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  return f;
}

async function assertOnlyFactPublications(
  f: Awaited<ReturnType<typeof fixture>>,
  kind: EditionFactKind,
  count: number,
) {
  const publications = await f.publications();
  assert.equal(publications.length, count);
  for (const publication of publications) {
    assert.deepEqual(publication.fields, [kind]);
    assert.equal(publication.playlistRefresh, null);
    assert.deepEqual(publication.notificationOutbox, []);
  }
}

async function reviewsEditionFacts(t: TestContext, kind: EditionFactKind) {
  const camping = kind === "camping";
  const decision = camping ? "camping" : "editionFacts";
  const command = camping ? "candidate-camping" : "candidate-facts";
  const f = await editionFactsFixture(t, kind);
  const edition = {
    slug: f.slug,
    editionYear,
    city: "Town",
    countryCode: "DE",
    officialUrl: f.url,
  };
  const where = { editionId: f.edition.id };
  const readVenue = async () =>
    [
      publicFestivalVenue(
        await databaseOf(db).orm.public.EditionVenue.where(where).first(),
        edition,
      ),
    ].filter(Boolean);
  const readOverview = async () =>
    [await readFestivalOverview(databaseOf(db), edition)].filter(Boolean);
  const readers = {
    camping: readCampingFacts,
    arrival: readArrivalFacts,
    venue: readVenue,
    overview: readOverview,
    saleStart: async () =>
      [
        await readSaleStart(
          databaseOf(db),
          { ...edition, ticketStatus: "not_on_sale" },
          new Date("2027-03-24T12:00:00Z"),
        ),
      ].filter(Boolean),
    ticketCategories: () => readTicketCategories(f.edition.id),
  };
  const read = (): Promise<({ checkedOn: string } | undefined)[]> =>
    readers[kind](databaseOf(db), edition);
  // Another suite of this database counts the stored categories.
  t.after(() => db.ticketOfferProposalSnapshot.deleteMany({ where }));
  const before = await f.lineup();
  const first = await f.observe();
  assert.deepEqual(first.result, { status: "reviewPending" });
  assert(first.event?.profile === "candidate" && first.event.decision === decision);
  assert.equal(await sourceCheckedAt(db, f.edition.id), null);
  assert.deepEqual(await read(), []);
  assert.deepEqual(await f.publications(), []);
  const event = programCandidateReviewEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), first.event)).event,
  );
  const input = { actorId: OPERATOR_ID, event };
  const ready = await reviewProgramFactsEvent(databaseOf(db), input);
  assert(ready.status === "ready", JSON.stringify(ready));
  const queueKey = "import-candidate-review-v2-recipe-" + event.attemptId;
  assert(await db.operationalState.findUnique({ where: { key: queueKey } }));
  assert.deepEqual(
    await prepareRecipeImportEvent(
      databaseOf(db),
      first.event,
      new Date(Date.parse(ready.evidence.observedAt) + 86_400_001),
      { outboxKey: queueKey },
    ),
    { reason: "evidence_mismatch" },
  );
  assert.deepEqual(
    await prepareRecipeImportEvent(databaseOf(db), first.event, new Date(), {
      outboxKey: "import-candidate-review-v1-recipe-" + event.attemptId,
    }),
    { reason: "contract_mismatch" },
  );
  assert.equal(ready.evidence.contentHash, first.manifest.documents[0].sha256);
  const observation = "camping" in ready ? ready.camping : ready.observation;
  assert.equal(observation?.editionId, f.edition.id);
  const { decisionSha256 } = ready.intent;
  assert.equal(
    (
      await inspectProgramCandidateReview(databaseOf(db), {
        actorId: f.admin.id,
        candidateId: event.candidateId,
        ...ready.intent,
      })
    ).status,
    "blocked",
  );
  for (const forged of [
    { ...input, actorId: f.admin.id },
    { ...input, event: { ...event, generation: event.generation + 1 } },
    { ...input, event: { ...event, decision: camping ? "editionFacts" : "camping" } as const },
    { ...input, decisionSha256: "0".repeat(64) },
  ])
    assert.equal((await reviewProgramFactsEvent(databaseOf(db), forged)).status, "blocked");
  assert.deepEqual(await readiness(event), { ready: true, obsolete: false });
  const config = {
    target: "festival-radar-lineup@example.test",
    identityFile: "/keys/lineup",
    knownHostsFile: "/etc/loud-weekend/lineup-known-hosts",
  };
  const args = [
    event.eventId,
    event.sourceId,
    event.attemptId,
    event.candidateId,
    event.editionId,
    event.captureId,
    String(event.generation),
    event.manifestSha256,
  ];
  assert.deepEqual(
    await throughOperator((transport) =>
      runDateReviewClient([command + "-inspect", ...args], config, transport),
    ),
    ready,
  );
  const approve = () =>
    throughOperator((transport) =>
      runDateReviewClient([command + "-approve", ...args, decisionSha256], config, transport),
    );
  const approved = await approve();
  assert.equal(approved.status, "approved");
  assert(approved.publicationId);
  assert.deepEqual(await approve(), approved);
  assert.equal(
    (
      await inspectStagedRecipeReview(databaseOf(db), {
        actorId: f.admin.id,
        candidateId: event.candidateId,
      })
    ).status,
    "approved",
  );
  const published = {
    camping: { field: "arrival", earliestDate: "2027-07-06" },
    arrival: {
      kind: "shuttle",
      description: {
        en: "Shuttles from 6 July",
        de: "Shuttles ab 6 July",
        ru: "Шаттлы: 6 July",
      },
    },
    venue: { name: "Fixture Fortress", latitude: 50.25, longitude: 15.75 },
    overview: {
      summary: { en: "Opens on 6 July", de: "Beginn: 6 July", ru: "Начало: 6 July" },
    },
    saleStart: { opensOn: "2027-03-24", opensAt: "12:00" },
    ticketCategories: {
      offers: [
        [`${f.slug}-${editionYear}-full_pass-regular`, "available", 19900],
        [`${f.slug}-${editionYear}-full_pass-early`, "sold_out", undefined],
        [`${f.slug}-${editionYear}-camping-regular`, "unknown", undefined],
      ],
    },
  };
  const shownSource = {
    camping: { sourceUrl: f.url },
    arrival: { sourceUrl: f.url },
    venue: { source: f.url },
    overview: { sources: [f.url] },
    saleStart: { sourceUrl: f.url },
    ticketCategories: { sourceUrl: f.url },
  };
  assert.deepEqual(await read(), [
    {
      ...published[kind],
      ...shownSource[kind],
      checkedOn: observation.checkedOn,
    },
  ]);
  const firstEnd = first.capture.stagedAttempt?.endedAt;
  assert.deepEqual(await sourceCheckedAt(db, f.edition.id), firstEnd);
  const checkedOn = new Date(observation.checkedOn);
  const store = (guidance: { day: number; checkedOn: Date }) =>
    camping
      ? db.editionCampingFact.updateMany({
          where,
          data: {
            earliestDate: new Date("2027-07-0" + guidance.day),
            checkedOn: guidance.checkedOn,
          },
        })
      : kind === "arrival"
        ? db.editionArrivalFact.updateMany({
            where,
            data: {
              descriptionEn: `Shuttles from ${guidance.day} July`,
              checkedOn: guidance.checkedOn,
            },
          })
        : kind === "venue"
          ? db.editionVenue.updateMany({
              where,
              data: { latitude: 44.25 + guidance.day, checkedOn: guidance.checkedOn },
            })
          : kind === "overview"
            ? db.editionOverview.updateMany({
                where,
                data: {
                  summaryEn: `Opens on ${guidance.day} July`,
                  checkedOn: guidance.checkedOn,
                },
              })
            : kind === "ticketCategories"
              ? storeTicketPrice(f.edition.id, 19300 + guidance.day * 100, guidance.checkedOn)
              : db.editionSaleStart.updateMany({
                  where,
                  data: {
                    opensOn: new Date("2027-03-" + (18 + guidance.day)),
                    checkedOn: guidance.checkedOn,
                  },
                });
  // The same facts need no new decision. Only their check date moves.
  await store({ day: 6, checkedOn: new Date(checkedOn.getTime() - 3 * 86_400_000) });
  const renewed = await f.observe();
  assert.deepEqual(renewed.result, { status: "unchanged" });
  assert.equal(renewed.event, null);
  assert.deepEqual(
    (await read()).map((fact) => fact?.checkedOn),
    [observation.checkedOn],
  );
  const renewedEnd = renewed.capture.stagedAttempt?.endedAt;
  assert.deepEqual(await sourceCheckedAt(db, f.edition.id), renewedEnd);
  assert.equal((await f.publications()).length, 1);
  // Any difference from the approved facts waits for a decision and publishes nothing.
  await store({ day: 5, checkedOn });
  const approvedBefore = await read();
  const next = await f.observe();
  assert.deepEqual(next.result, { status: "reviewPending" });
  assert(next.event?.profile === "candidate" && next.event.decision === decision);
  assert.deepEqual(await sourceCheckedAt(db, f.edition.id), renewedEnd);
  assert.deepEqual(await read(), approvedBefore);
  const replay = {
    ...input,
    event: programCandidateReviewEvent.parse(
      (await prepareRecipeImportEvent(databaseOf(db), next.event)).event,
    ),
  };
  const same = await reviewProgramFactsEvent(databaseOf(db), replay);
  assert(same.status === "ready", JSON.stringify(same));
  const confirm = { ...replay, decisionSha256: same.intent.decisionSha256 };
  for (const [guidance, reason] of [
    [{ day: 4, checkedOn }, "intentMismatch"],
    [
      { day: 5, checkedOn: new Date(checkedOn.getTime() + 2 * 86_400_000) },
      "candidateDecisionUnproven",
    ],
  ] as const) {
    await store(guidance);
    assert.deepEqual(await reviewProgramFactsEvent(databaseOf(db), confirm), {
      status: "blocked",
      reason,
    });
  }
  await store({ day: 5, checkedOn });
  const corrected = await reviewProgramFactsEvent(databaseOf(db), confirm);
  assert(corrected.status === "approved");
  assert(corrected.publicationId);
  const nextEnd = next.capture.stagedAttempt?.endedAt;
  assert.deepEqual(await sourceCheckedAt(db, f.edition.id), nextEnd);
  assert.deepEqual(await reviewProgramFactsEvent(databaseOf(db), confirm), corrected);
  assert.equal(
    (
      await inspectStagedRecipeReview(databaseOf(db), {
        actorId: f.admin.id,
        candidateId: replay.event.candidateId,
      })
    ).status,
    "approved",
  );
  await assertOnlyFactPublications(f, kind, 2);
  assert.deepEqual(await f.lineup(), before);
}

async function repairsEditionFacts(t: TestContext, kind: EditionFactKind) {
  const f = await editionFactsFixture(t, kind);
  const before = await f.lineup();
  const first = await f.observe();
  assert(first.event?.profile === "candidate");
  const event = programCandidateReviewEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), first.event)).event,
  );
  const input = { actorId: OPERATOR_ID, event };
  const ready = await reviewProgramFactsEvent(databaseOf(db), input);
  assert(ready.status === "ready", JSON.stringify(ready));
  const { decisionSha256 } = ready.intent;
  const approved = await reviewProgramFactsEvent(databaseOf(db), { ...input, decisionSha256 });
  assert.equal(approved.status, "approved");
  const failed = await f.observe({ movedDateLocator: true });
  assert.deepEqual(failed.result, { status: "failed", reason: "parser_error" });
  assert(failed.event?.profile === "program-repair");
  const repairEvent = programRepairEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), failed.event)).event,
  );
  const repair = { event: repairEvent, actorId: OPERATOR_ID };
  const inspect = await reviewProgramRepairEvent(databaseOf(db), {
    ...repair,
    operation: "inspectProgramRepairEvent",
  });
  assert(inspect.status === "ready", JSON.stringify(inspect));
  const applied = await reviewProgramRepairEvent(databaseOf(db), {
    ...repair,
    operation: "applyProgramRepairEvent",
    caseId: inspect.caseId,
    source: factPrograms[kind].source.replace('html("time")', 'html("time, span")'),
  });
  assert(applied.status === "applied", JSON.stringify(applied));
  assert.equal((await f.state()).nextRunAt?.toISOString(), failed.current.nextRunAt?.toISOString());
  const fixed = await f.observe({ movedDateLocator: true });
  assert.deepEqual(fixed.result, { status: "unchanged" });
  const contradictory = await f.observe({ contradictoryEdition: true });
  assert.deepEqual(contradictory.result, { status: "failed", reason: "parser_error" });
  assert.equal(contradictory.capture.stagedAttempt, null);
  const captures = [{ ...f.captures[0], observedAt: new Date().toISOString() }];
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const seal = prepareProgramCaptureSet(f.binding, f.recipe, captures, expiresAt, f.acquisition);
  await changeRecipeActivation(databaseOf(db), {
    sourceId: f.source.id,
    actorId: f.admin.id,
    expectedGeneration: 2,
    reason: "Restore the reviewed direct predecessor after a repair",
    target: {
      revision: 1,
      captures,
      programEvidence: { ...f.programEvidence, expiresAt, manifestSha256: seal.sha256 },
    },
  });
  const restored = await f.observe();
  assert.equal(restored.lease.pin.revision, 1);
  assert.equal(restored.lease.pin.generation, 3);
  assert.deepEqual(restored.result, { status: "unchanged" });
  assert.deepEqual(
    await reviewProgramFactsEvent(databaseOf(db), { ...input, decisionSha256 }),
    approved,
  );
  await assertOnlyFactPublications(f, kind, 1);
  assert.deepEqual(await f.lineup(), before);
}

test("a refused check names the changed place or official host of the festival", async (t) => {
  const f = await fixture(t, undefined, "Town", "camping");
  const where = { id: f.source.id };
  const approved = { city: "Town", countryCode: "DE", officialUrl: f.url };
  for (const [change, names] of [
    [{ officialUrl: "https://moved.example.test/" }, "official host"],
    [{ city: "Moved Town" }, "city"],
    [{ countryCode: "FR", officialUrl: "https://moved.example.test/" }, "country, official host"],
  ] as const) {
    await db.festival.update({ where: { slug: f.slug }, data: { ...approved, ...change } });
    await db.festivalSource.update({
      where,
      data: { nextRunAt: new Date(0), consecutiveFailures: 0 },
    });
    const now = new Date();
    assert.deepEqual(
      await claimNextDueSource(databaseOf(db), { owner: randomUUID(), ttlMs: 120_000, now }),
      {
        kind: "recipeBlocked",
        reason: "selectionNotApplicable",
      },
    );
    const source = await f.state();
    assert.equal(source.lastError, "pre_attempt_error");
    assert.equal(source.consecutiveFailures, 1);
    assert.equal(source.nextRunAt!.getTime() - now.getTime(), 3600_000);
    const refusal = await db.adminAuditEntry.findFirstOrThrow({
      where: {
        resourceKey: f.source.id,
        action: "ingestion.recipe.claim-refused",
        createdAt: now,
      },
    });
    assert.deepEqual(refusal.metadata, {
      outcome: "pre_attempt_error",
      reason: "selectionNotApplicable",
      message: `Festival no longer matches the approved recipe scope: ${names}`,
    });
  }
});

test("admin refresh holds an otherwise publishable candidate until normal ingestion", async (t) => {
  const f = await fixture(t);
  const quiet = await f.observe();
  const claim = await f.refresh();
  assert(claim);
  const before = await f.lineup();
  const change = { lineup: [f.addition.aliases[0], ...f.originalBill] };
  const checked = await f.observe(change, claim);
  const candidate = checked.capture.stagedAttempt?.candidate;
  assert(candidate);
  assert.deepEqual(checked.result, { status: "reviewPending", candidateId: candidate.id });
  assert.equal(candidate.publishable, false);
  assert.equal(candidate.reviewState, "PENDING");
  assert.ok(candidate.diffs.length && candidate.diffs.every((diff) => diff.reviewRequired));
  assert.deepEqual(checked.current.nextRunAt, quiet.current.nextRunAt);
  assert.equal(checked.event, null);
  assert.deepEqual(await f.publications(), []);
  assert.deepEqual(await f.lineup(), before);
  assert.equal(await f.refresh(), null);
  const inspected = await inspectStagedRecipeReview(databaseOf(db), {
    actorId: f.admin.id,
    candidateId: candidate.id,
  });
  assert(inspected.status === "pendingMatch" && inspected.programCandidate);
  assert.equal(inspected.programCandidate.publishable, candidate.publishable);
  assert.deepEqual(inspected.programCandidate.reviewReasons, [
    "Administrator refresh requires review of changes",
  ]);
  assert.deepEqual(
    inspected.programCandidate.changes.map((change) => change.reviewRequired),
    candidate.diffs.map((diff) => diff.reviewRequired),
  );
  const scheduled = await f.observe(change);
  assert.equal(scheduled.result.status, "published");
  assert.equal((await f.publications()).length, 1);
});

test("admin refresh keeps the reason of a failed program and requests no repair", async (t) => {
  const f = await fixture(t);
  await f.observe();
  const claim = await f.refresh();
  assert(claim);
  const failed = await f.observe({ movedDateLocator: true }, claim);
  assert.deepEqual(failed.result, { status: "failed", reason: "parser_error" });
  assert.equal(failed.event, null);
  const audits = await db.adminAuditEntry.findMany({
    where: { resourceKey: f.source.id, action: collectionFailureAction },
  });
  assert.deepEqual(
    audits.map(({ metadata }) => metadata),
    [
      {
        attemptPinId: claim.pin.attemptId,
        generation: 1,
        revision: 1,
        outcome: "parser_error",
        reason: "programCandidateEvidenceUnproven",
        failures: [],
      },
    ],
  );
});

for (const kind of ["diagnostic", "verified warning", "proposed change"]) {
  test("admin refresh preserves repair evidence for a " + kind, async (t) => {
    const f = await fixture(t);
    await db.user.upsert({
      where: { id: OPERATOR_ID },
      create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
      update: { email: OPERATOR_EMAIL, role: "ADMIN" },
    });
    const healthy = await f.observe();
    const claim = await f.refresh();
    assert(claim);
    const changed = kind === "proposed change";
    const diagnostic = kind === "diagnostic";
    const checked = await f.observe(
      {
        contradictoryEdition: diagnostic,
        warningOnly: !diagnostic,
        ...(changed && { lineup: [f.addition.aliases[0], ...f.originalBill] }),
      },
      claim,
    );
    const candidate = checked.capture.stagedAttempt?.candidate;
    assert(candidate);
    assert.equal(checked.result.status, "reviewPending");
    assert.equal(candidate.diffs.length, changed ? 1 : 0);
    assert.equal(candidate.evidence.length > 0, !diagnostic);
    assert.equal(checked.event, null);
    assert.deepEqual(checked.current.nextRunAt, healthy.current.nextRunAt);
    const failed = await f.observe({ movedDateLocator: true });
    assert(failed.event?.profile === "program-repair");
    const event = programRepairEvent.parse(
      (await prepareRecipeImportEvent(databaseOf(db), failed.event)).event,
    );
    const inspected = await reviewProgramRepairEvent(databaseOf(db), {
      operation: "inspectProgramRepairEvent",
      actorId: OPERATOR_ID,
      event,
    });
    if (changed) {
      assert.deepEqual(inspected, { status: "blocked", reason: "healthyCaptureUnavailable" });
    } else {
      assert(inspected.status === "ready", JSON.stringify(inspected));
      const control = diagnostic ? healthy : checked;
      assert.equal(inspected.healthy.sha256, control.manifest.documents[0].sha256);
    }
    assert.deepEqual(await f.publications(), []);
  });
}

test("admin refresh does not consume an already due scheduled recipe slot", async (t) => {
  const f = await fixture(t);
  const where = { id: f.source.id };
  const scope = { sourceId: f.source.id, editionId: f.edition.id };
  for (const nextRunAt of [null, new Date(0)]) {
    await db.festivalSource.update({ where, data: { nextRunAt } });
    const lease = () => ({ ...scope, owner: randomUUID(), ttlMs: 120_000 });
    const manual = await f.refresh();
    assert(manual);
    const observation = nextRunAt ? { lineup: [f.addition.aliases[0], ...f.originalBill] } : {};
    const checked = await f.observe(observation, manual);
    assert.deepEqual(checked.current.nextRunAt, nextRunAt);
    assert.equal(checked.event, null);
    const scheduled = await claimRecipeSourceLease(databaseOf(db), lease());
    assert(scheduled);
    assert.notEqual(scheduled.pin.attemptId, manual.pin.attemptId);
    const result = await f.observe(observation, scheduled);
    assert.equal(result.result.status, nextRunAt ? "published" : "unchanged");
    assert.equal((await f.publications()).length, nextRunAt ? 1 : 0);
  }
});

/** Each date has one note without an excerpt, at the time of the latest accepted check. */
async function assertDatesConfirmedOnce(
  { edition, url }: { edition: { id: string }; url: string },
  { manifest }: { manifest: { documents: readonly { observedAt: string }[] } },
) {
  const checkedAt = new Date(manifest.documents[0].observedAt);
  assert.deepEqual(
    await db.editionProvenance.findMany({
      where: { editionId: edition.id },
      orderBy: { field: "asc" },
      select: { field: true, url: true, note: true, checkedAt: true },
    }),
    ["endDate", "startDate"].map((field) => ({ field, url, note: "", checkedAt })),
  );
}

test("the stored whole candidate preserves identity and order and leaves unknown stock alone", async (t) => {
  const f = await fixture(t, "/official-entry/");
  const before = await f.lineup();
  const quiet = await f.observe();
  assert.deepEqual(quiet.result, { status: "unchanged" });
  assert.deepEqual(quiet.manifest.programResult?.outcome, {
    status: "candidate",
    diagnostic: false,
  });
  const quietAttempt = quiet.capture.stagedAttempt;
  assert(quietAttempt?.candidate);
  assert.equal(quietAttempt.status, "UNCHANGED");
  assert.deepEqual(await sourceCheckedAt(db, f.edition.id), quietAttempt.endedAt);
  assert.equal(quietAttempt.candidate.publishable, false);
  assert.equal(quiet.event, null);
  assert.equal(quiet.current.reviewPinId, null);
  assert.equal(
    quiet.current.nextRunAt!.getTime() - quiet.current.lastSuccessAt!.getTime(),
    cadenceSeconds * 1_000,
  );
  assert.equal((await f.publications()).length, 0);

  const officialCredits = [f.addition.aliases[0], ...f.originalBill];
  const added = await f.observe({ lineup: officialCredits });
  assert(added.result.status === "published");
  const addedAttempt = added.capture.stagedAttempt;
  assert(addedAttempt?.candidate);
  assert.equal(addedAttempt.status, "PUBLISHABLE");
  assert.deepEqual(await sourceCheckedAt(db, f.edition.id), addedAttempt.endedAt);
  assert.equal(addedAttempt.candidate.reviewState, "PUBLISHED");
  assert.equal(addedAttempt.candidate.supersedesId, quietAttempt.candidate.id);
  assert.deepEqual(
    (addedAttempt.candidate.normalized as unknown as FestivalCandidate).lineup,
    officialCredits,
  );
  assert.deepEqual(
    addedAttempt.candidate.diffs.map(({ field, afterValue, reviewRequired }) => ({
      field,
      afterValue,
      reviewRequired,
    })),
    [{ field: "lineup", afterValue: f.addition.name, reviewRequired: false }],
  );
  const after = await f.lineup();
  assert.deepEqual(
    after.filter(({ artistId }) => artistId !== f.addition.id),
    before,
  );
  const newcomer = after.find(({ artistId }) => artistId === f.addition.id);
  assert(newcomer);
  assert.equal(newcomer.position, 2);
  assert.equal(newcomer.billing, "LINEUP");
  const [published] = await f.publications();
  assert.equal(published.id, added.result.publicationId);
  assert.equal(published.sourceId, "ingestion:" + addedAttempt.candidate.id);
  assert.deepEqual(published.fields, ["lineup"]);
  assert.deepEqual(published.affectedArtistIds, [f.addition.id]);
  assert.equal(published.playlistRefresh?.status, "PENDING");
  assert.equal(published.notificationOutbox.length, 1);
  const notice = published.notificationOutbox[0].event as unknown as PublishedNotificationEvent;
  assert.deepEqual(
    {
      type: notice.type,
      editionYear: notice.payload.editionYear,
      artistName: notice.payload.change.after,
    },
    { type: "ARTIST_ADDED", editionYear, artistName: f.addition.name },
  );
  const audit = await db.adminAuditEntry.findFirstOrThrow({
    where: { action: programCandidateAcknowledgement, target: addedAttempt.id },
  });
  assert.deepEqual(audit.metadata, {
    captureId: added.capture.id,
    attemptPinId: added.lease.pin.attemptId,
    manifestSha256: added.capture.manifestSha256,
    candidateId: addedAttempt.candidate.id,
    expectedYear: editionYear,
    publicationId: published.id,
  });

  const changedBill = [...officialCredits, f.secondAddition.aliases[0]];
  const stockUnknown = await f.observe({ lineup: changedBill, stockUnknown: true });
  assert(stockUnknown.result.status === "published");
  const { publicationId: stockPublicationId } = stockUnknown.result;
  const stockCandidate = stockUnknown.capture.stagedAttempt?.candidate;
  assert(stockCandidate);
  assert.equal(
    stockCandidate.evidence.some(({ field }) => field === "ticketStatus"),
    false,
  );
  const stockPublication = (await f.publications()).find(({ id }) => id === stockPublicationId);
  assert(stockPublication);
  assert.deepEqual(stockPublication.fields, ["lineup"]);
  assert.equal(stockPublication.notificationOutbox.length, 1);
  const retained = await db.festivalEdition.findUniqueOrThrow({ where: { id: f.edition.id } });
  assert.equal(retained.ticketStatus, "AVAILABLE");
  assert.equal(retained.ticketsUrl, f.ticketsUrl);
  const checked = await f.observe({ lineup: changedBill, stockUnknown: true });
  assert.deepEqual(checked.result, { status: "unchanged" });
  assert.equal((await f.publications()).length, 2);
  // Four accepted checks confirmed the same dates.
  await assertDatesConfirmedOnce(f, checked);
});

test("a native full roster binds its title to the pinned interval without proposing date fields", async (t) => {
  const f = await fixture(t, undefined, undefined, "catalogueTitle");
  const before = { lineup: await f.lineup(), context: await f.baseline() };
  const current = await f.observe();
  assert.deepEqual(current.result, { status: "unchanged" });
  const staged = current.capture.stagedAttempt?.candidate;
  assert(staged);
  assert.deepEqual(
    staged.evidence.map(({ field }) => field),
    ["lineup"],
  );
  const normalized = staged.normalized as unknown as FestivalCandidate;
  assert.equal(Object.hasOwn(normalized, "startDate"), false);
  assert.equal(Object.hasOwn(normalized, "endDate"), false);
  assert.deepEqual(normalized.lineup, f.originalBill);
  assert.match(staged.evidence[0].excerpt!, /July 7-8-9-10/);

  for (const observation of [
    { rosterTitle: rosterTitle.replace("7-8-9-10", "8-9-10-11") },
    { rosterScopeEdition: 2026 },
    { rosterMainEdition: 2026 },
    { inconsistentCredit: true },
  ]) {
    const invalid = await f.observe(observation);
    assert.deepEqual(invalid.result, { status: "failed", reason: "parser_error" });
    assert.equal(invalid.capture.stagedAttempt, null);
    assert.deepEqual(invalid.manifest.programResult?.outcome, {
      status: "failed",
      reason: "programCandidateEvidenceUnproven",
    });
    assert(invalid.event?.profile === "program-repair");
    const derived = programRepairEvent.parse(
      (await prepareRecipeImportEvent(databaseOf(db), invalid.event)).event,
    );
    assert.equal(derived.failureAuditId, invalid.event.failureAuditId);
    assert.equal(derived.attemptId, invalid.lease.pin.attemptId);
  }

  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  const moved = { movedCardLocator: true };
  const fault = await f.observe(moved);
  assert.deepEqual(fault.result, { status: "failed", reason: "parser_error" });
  assert(fault.event?.profile === "program-repair");
  const event = programRepairEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), fault.event)).event,
  );
  const ready = await reviewProgramRepairEvent(databaseOf(db), {
    operation: "inspectProgramRepairEvent",
    actorId: OPERATOR_ID,
    event,
  });
  assert(ready.status === "ready", JSON.stringify(ready));
  assert.equal(ready.healthy.sha256, current.manifest.documents[0].sha256);
  const source = ready.program.text.replace(".name:not([data-layout])", ".name");
  assert.notEqual(source, ready.program.text);
  const apply = {
    operation: "applyProgramRepairEvent" as const,
    actorId: OPERATOR_ID,
    event,
    caseId: ready.caseId,
    source,
  };
  const receipt = await reviewProgramRepairEvent(databaseOf(db), apply);
  assert(receipt.status === "applied", JSON.stringify(receipt));
  assert.deepEqual(await reviewProgramRepairEvent(databaseOf(db), apply), receipt);
  assert.deepEqual((await f.state()).nextRunAt, fault.current.nextRunAt);
  const afterRepair = await f.observe(moved);
  assert.deepEqual(afterRepair.result, { status: "unchanged" });
  assert.equal(afterRepair.lease.pin.revision, receipt.revision);

  const removal = await f.observe({ lineup: f.originalBill.slice(0, -1) });
  assert.deepEqual(removal.result, { status: "reviewPending" });
  const candidate = removal.capture.stagedAttempt?.candidate;
  assert.equal(candidate?.reviewState, "PENDING");
  assert.deepEqual(
    candidate.diffs.map(({ field, beforeValue, reviewRequired }) => ({
      field,
      beforeValue,
      reviewRequired,
    })),
    [{ field: "lineup", beforeValue: f.second.name, reviewRequired: true }],
  );
  const inspection = await inspectStagedRecipeReview(databaseOf(db), {
    candidateId: candidate.id,
    actorId: f.admin.id,
  });
  assert.equal(inspection.status, "pendingMatch");
  assert.equal(removal.event, null);
  assert.deepEqual(await f.publications(), []);
  assert.deepEqual({ lineup: await f.lineup(), context: await f.baseline() }, before);
});

test("native visible locality replays, repairs, and preserves the V5 city publication fence", async (t) => {
  const f = await fixture(t, undefined, "Old Town", "visibleLocality");
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  const quiet = await f.observe();
  assert.deepEqual(quiet.result, { status: "unchanged" });
  const healthy = quiet.capture.stagedAttempt?.candidate;
  assert(healthy);
  assert.deepEqual(
    healthy.evidence.map(({ field }) => field).toSorted(),
    localityFields.toSorted(),
  );
  assert.equal(quiet.lease.catalogueContext?.version, 5);
  assert.deepEqual(await f.publications(), []);

  for (const observation of [{ conflictingLocality: true }, { competingLocalityStatement: true }]) {
    const conflict = await f.observe(observation);
    assert.deepEqual(conflict.result, { status: "failed", reason: "parser_error" });
    assert.deepEqual(conflict.manifest.programResult?.outcome, {
      status: "failed",
      reason: "programCandidateEvidenceUnproven",
    });
    assert.equal(conflict.capture.stagedAttempt, null);
    assert(conflict.event?.profile === "program-repair");
  }

  const drift = { movedDateLocator: true };
  const fault = await f.observe(drift);
  assert.deepEqual(fault.result, { status: "failed", reason: "parser_error" });
  assert(fault.event?.profile === "program-repair");
  const event = programRepairEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), fault.event)).event,
  );
  const ready = await reviewProgramRepairEvent(databaseOf(db), {
    operation: "inspectProgramRepairEvent",
    actorId: OPERATOR_ID,
    event,
  });
  assert(ready.status === "ready", JSON.stringify(ready));
  assert.equal(ready.healthy.sha256, quiet.manifest.documents[0].sha256);
  const source = ready.program.text.replace(".dates:not([data-layout])", ".dates");
  assert.notEqual(source, ready.program.text);
  const apply = {
    operation: "applyProgramRepairEvent" as const,
    actorId: OPERATOR_ID,
    event,
    caseId: ready.caseId,
    source,
  };
  const receipt = await reviewProgramRepairEvent(databaseOf(db), apply);
  assert(receipt.status === "applied", JSON.stringify(receipt));
  assert.deepEqual(await reviewProgramRepairEvent(databaseOf(db), apply), receipt);
  assert.deepEqual((await f.state()).nextRunAt, fault.current.nextRunAt);
  assert.deepEqual((await f.observe(drift)).result, { status: "unchanged" });

  const movedDates = await f.observe({ range: "08–11.07.2027" });
  assert.deepEqual(movedDates.result, { status: "reviewPending" });
  const forDateReview = movedDates.capture.stagedAttempt?.candidate;
  assert(forDateReview);
  const dateKey = {
    actorId: f.admin.id,
    candidateId: forDateReview.id,
    captureId: movedDates.capture.id,
    manifestSha256: movedDates.capture.manifestSha256,
  };
  const dateReview = await inspectProgramCandidateReview(databaseOf(db), dateKey);
  assert(dateReview.status === "ready", JSON.stringify(dateReview));
  assert.equal(dateReview.requiresDateCorrection, true);
  assert.deepEqual(await f.publications(), []);
  const dates = await approveProgramCandidateReview(databaseOf(db), {
    ...dateKey,
    intent: dateReview.intent,
    confirmDateCorrection: true,
  });
  assert(dates.status === "approved", JSON.stringify(dates));
  const published = await f.publications();
  assert.equal(published.length, 1);
  assert.deepEqual(published[0].fields.toSorted(), ["endDate", "startDate"]);
  assert.equal(published[0].playlistRefresh, null);
  const pinned = await f.baseline();
  assert.equal(pinned.version, 5);
  assert.equal(pinned.city, "Old Town");
  assert.equal(pinned.tickets.ticketStatus, "AVAILABLE");

  const compound = await f.observe({ range: "09–12.07.2027", city: "New Town" });
  assert.deepEqual(compound.result, { status: "reviewPending" });
  const pending = compound.capture.stagedAttempt?.candidate;
  assert(pending);
  assert(pending.diffs.some(({ field, reviewRequired }) => field === "city" && reviewRequired));
  assert.equal(compound.event, null);
  assert.deepEqual(
    await inspectProgramCandidateReview(databaseOf(db), {
      ...dateKey,
      candidateId: pending.id,
      captureId: compound.capture.id,
      manifestSha256: compound.capture.manifestSha256,
    }),
    { status: "blocked", reason: "candidateDecisionUnproven" },
  );
  assert.deepEqual(await f.baseline(), pinned);
  assert.deepEqual(await f.publications(), published);
});

test("a native city-aware program pins city and keeps ticket navigation separate from stock", async (t) => {
  const f = await fixture(t, undefined, "Old Town");
  const baseline = await f.baseline();
  assert.equal(baseline.version, 5);
  assert.equal(baseline.city, "Old Town");
  const unchanged = await f.observe();
  assert.deepEqual(unchanged.result, { status: "unchanged" });
  assert.equal(
    unchanged.capture.stagedAttempt?.candidate?.evidence.some(
      (item) => item.field === "ticketStatus",
    ),
    false,
  );
  const updated = await f.observe({ city: "New Town" });
  assert.deepEqual(updated.result, { status: "reviewPending" });
  const staged = updated.capture.stagedAttempt?.candidate;
  assert.equal(staged?.reviewState, "PENDING");
  assert.deepEqual(
    staged.diffs.map(({ field, beforeValue, afterValue, reviewRequired }) => ({
      field,
      before: beforeValue,
      after: afterValue,
      reviewRequired,
    })),
    [{ field: "city", before: "Old Town", after: "New Town", reviewRequired: true }],
  );
  assert.equal(updated.event, null);
  assert.deepEqual(await f.publications(), []);
  assert.deepEqual(await f.baseline(), baseline);
});

test("ticket navigation without ordinary stock updates the link without announcing a sale", async (t) => {
  const path = "/official-passes";
  const f = await fixture(t, undefined, "Old Town", undefined, path);
  const where = { id: f.edition.id };
  await db.festivalEdition.update({ where, data: { ticketStatus: "UNKNOWN" } });
  const observed = await f.observe();
  assert.equal(observed.result.status, "published");
  const [publication] = await f.publications();
  assert.deepEqual(publication.fields, ["ticketsUrl"]);
  assert.deepEqual(publication.notificationOutbox, []);
  assert.equal(publication.playlistRefresh, null);
  const edition = await db.festivalEdition.findUniqueOrThrow({ where });
  assert.equal(edition.ticketStatus, "UNKNOWN");
  assert.equal(edition.ticketsUrl, new URL(path, f.url).href);
});

test("the direct stock statement holds changed evidence and records one stock-only publication", async (t) => {
  const f = await fixture(t, undefined, undefined, "stockStatement");
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  const initial = await f.baseline();
  const roster = await f.lineup();
  const reopen = { reopenedStock: "New ordinary passes have gone on sale." };
  for (const observation of [{ concealedStock: true }, reopen]) {
    const held = await f.observe(observation);
    assert.deepEqual(held.result, { status: "reviewPending" });
    assert.deepEqual(held.manifest.programResult?.outcome, {
      status: "candidate",
      diagnostic: true,
    });
    const staged = held.capture.stagedAttempt;
    assert.equal(staged?.status, "REVIEW");
    assert.equal(staged.candidate?.reviewState, "PENDING");
    assert.deepEqual(staged.candidate.diffs, []);
    assert.deepEqual(staged.candidate.evidence, []);
    assert.equal(Object.hasOwn(staged.candidate.normalized as object, "ticketStatus"), false);
    assert(held.event?.profile === "candidate");
    assert.equal(held.event.decision, "warningHold");
    const event = programCandidateReviewEvent.parse(
      (await prepareRecipeImportEvent(databaseOf(db), held.event)).event,
    );
    const inspection = await reviewProgramCandidateHold(databaseOf(db), {
      operation: "inspectProgramCandidateEvent",
      actorId: OPERATOR_ID,
      event,
    });
    assert(inspection.status === "ready", JSON.stringify(inspection));
    const receipt = await reviewProgramCandidateHold(databaseOf(db), {
      operation: "holdProgramCandidateEvent",
      actorId: OPERATOR_ID,
      event,
      decisionSha256: inspection.decisionSha256,
    });
    assert.equal(receipt.status, "held", JSON.stringify(receipt));
    assert.equal(held.current.consecutiveFailures, 0);
    assert.equal(held.current.lastAttemptAt?.getTime(), held.current.lastSuccessAt?.getTime());
    assert.equal(
      held.current.nextRunAt!.getTime() - held.current.lastSuccessAt!.getTime(),
      cadenceSeconds * 1000,
    );
    assert.deepEqual(await f.publications(), []);
    assert.deepEqual(await f.baseline(), initial);
  }
  const repeated = await f.observe({ reopenedStock: "New  ORDINARY   passes have gone on sale." });
  assert.equal(repeated.event, null);

  const changed = await f.observe();
  assert.equal(changed.result.status, "published");
  const [publication] = await f.publications();
  assert.deepEqual(publication.fields, ["ticketStatus"]);
  assert.equal(publication.playlistRefresh, null);
  assert.equal(publication.notificationOutbox.length, 1);
  assert.equal(
    (publication.notificationOutbox[0].event as { type: string }).type,
    "TICKETS_SOLD_OUT",
  );
  assert.equal(changed.capture.stagedAttempt?.candidate?.evidence[0].sourceUrl, f.url);
  assert.equal(
    changed.capture.stagedAttempt?.candidate?.evidence[0].contentHash,
    changed.manifest.documents[0].sha256,
  );
  const after = await f.baseline();
  assert(after?.version === 4 && initial?.version === 4);
  assert.equal(after.tickets.ticketStatus, "SOLD_OUT");
  assert.equal(after.tickets.ticketsUrl, initial.tickets.ticketsUrl);
  assert.deepEqual(await f.lineup(), roster);
  const replay = await f.observe();
  assert.deepEqual(replay.result, { status: "unchanged" });
  assert.deepEqual(await f.baseline(), after);
  assert.deepEqual(await f.publications(), [publication]);
});

const refreshedStockStyle =
  "<style>.conceal-stock { display: none; } .unrelated { color: red; }</style>";

async function prepareStockStylesheetSelection(
  f: Awaited<ReturnType<typeof fixture>>,
  revision: number,
  {
    body = f.html({ stockStylesheet: refreshedStockStyle }),
    binding = f.binding,
    recipe = { ...f.recipe, revision },
    witness = stockAuthority.stockStatement,
    effects = [
      "publication",
      "otherNotifications",
      "manualReview",
    ] as RecipeSourceAuthorityReview["effects"],
  } = {},
) {
  const identity = { sourceId: f.source.id, editionId: f.edition.id, actorId: f.admin.id };
  const registered = await registerRecipeDraft(
    databaseOf(db),
    { ...identity, draftRevision: revision },
    binding,
    recipe,
  );
  assert("auditId" in registered);
  const { sourceSha256, pairSha256 } = recipeSourceAuthorityKey(
    f.source,
    revision,
    validateStoredRecipeDraft(binding, recipe, revision),
  );
  const { id: authorityAuditId } = await recordRecipeSourceAuthority(databaseOf(db), {
    ...identity,
    revision,
    review: {
      version: 1,
      sourceSha256,
      pairSha256,
      legacyCommitSha: "3".repeat(40),
      inventoryEvidenceSha256: "4".repeat(64),
      transport: "directEntry",
      fields: ["ticketStatus"],
      effects,
    },
  });
  const observedAt = new Date().toISOString();
  const captures = [{ url: f.url, format: "html" as const, observedAt, body }];
  const stylesheetSha256 = stockStatementStylesSha256(load(body));
  assert(stylesheetSha256 && stylesheetSha256 !== stockAuthority.stockStatement.stylesheetSha256);
  const expiresAt = new Date(Date.parse(observedAt) + 60_000).toISOString();
  const sealed = prepareProgramCaptureSet(binding, recipe, captures, expiresAt, f.acquisition);
  const raw = await runRecipeProgram(recipe.source, programCaptureInput(binding, captures));
  assert.equal(raw.status, "parsed");
  if (raw.status !== "parsed") assert.fail("Stock fixture did not produce an executable result");
  const programEvidence: ProgramSelectionEvidence = {
    version: 1,
    profile: "candidate",
    registrationAuditId: registered.auditId,
    authorityAuditId,
    allowedFields: ["ticketStatus"],
    evidenceAuthority: { stockStatement: { ...witness, stylesheetSha256 } },
    acquisition: f.acquisition,
    expiresAt,
    programSha256: sealed.manifest.programSha256,
    manifestSha256: sealed.sha256,
    baselineSha256: jsonDigest(await f.baseline()),
    outputSha256: jsonDigest(raw.value),
  };
  return {
    ...identity,
    expectedGeneration: 1,
    reason: "Refresh independently reviewed stock stylesheet",
    target: { revision, captures, programEvidence },
  };
}

test("the reviewed stylesheet witness alone can change without rewriting stock or history", async (t) => {
  const f = await fixture(t, undefined, undefined, "stockStatement");
  assert.equal((await f.observe()).result.status, "published");
  const drift = await f.observe({ stockStylesheet: refreshedStockStyle });
  assert.deepEqual(drift.result, { status: "reviewPending" });
  assert(drift.capture.stagedAttempt?.candidate);
  const historicalCandidate = drift.capture.stagedAttempt.candidate;
  const old = await db.importerRecipeCaptureRun.findFirstOrThrow({
    where: { sourceId: f.source.id, revision: 1, pinId: null },
  });
  assert.deepEqual(await dropCaptureBodies(db, old.id), { count: 1 });
  const original = await f.state();
  assert(original.reviewPinId);
  const published = await f.publications();
  const baseline = await f.baseline();
  const input = await prepareStockStylesheetSelection(f, 2);

  await assert.rejects(
    changeRecipeActivation(databaseOf(db), { ...input, expectedGeneration: 0 }),
    /has changed/,
  );
  assert.equal(await findRecipeActivationReceipt(databaseOf(db), input), null);
  assert.deepEqual(await changeRecipeActivation(databaseOf(db), input), {
    sourceId: f.source.id,
    revision: 2,
    generation: 2,
  });
  const { id: auditId } = (await findRecipeActivationReceipt(databaseOf(db), input))!;
  const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: auditId } });
  const written = await db.importerRecipeCaptureRun.findFirstOrThrow({
    where: { sourceId: f.source.id, revision: 2, pinId: null },
  });
  const manifest = readSealedRecipeManifest(written.manifest, written.manifestSha256);
  assert.equal(manifest?.documents[0].observedAt, input.target.captures[0].observedAt);
  assert.equal(manifest?.documents[0].sha256, sha256Text(input.target.captures[0].body));
  const metadata = audit.metadata as { stockStylesheetRefresh: Record<string, unknown> };
  assert.equal(metadata.stockStylesheetRefresh.revision, 1);
  assert.equal(metadata.stockStylesheetRefresh.generation, 1);
  assert.equal(metadata.stockStylesheetRefresh.manifestSha256, f.programEvidence.manifestSha256);
  assert.equal(
    metadata.stockStylesheetRefresh.stylesheetSha256,
    stockAuthority.stockStatement.stylesheetSha256,
  );
  assert.equal(
    metadata.stockStylesheetRefresh.replacementStylesheetSha256,
    stockStatementStylesSha256(load(input.target.captures[0].body)),
  );
  assert.deepEqual(await findRecipeActivationReceipt(databaseOf(db), input), {
    id: audit.id,
    createdAt: audit.createdAt,
    sourceId: f.source.id,
    revision: 2,
    generation: 2,
  });
  const state = await f.state();
  assert.equal(state.reviewPinId, original.reviewPinId);
  assert.deepEqual(state.nextRunAt, original.nextRunAt);
  assert.deepEqual(state.lastAttemptAt, original.lastAttemptAt);
  assert.deepEqual(state.lastSuccessAt, original.lastSuccessAt);
  const remaining = await db.ingestionCandidate.findUniqueOrThrow({
    where: { id: historicalCandidate.id },
  });
  assert.equal(remaining.reviewState, "PENDING");
  assert.deepEqual(remaining.normalized, historicalCandidate.normalized);
  assert.deepEqual(await f.baseline(), baseline);
  assert.deepEqual(await f.publications(), published);
  assert.deepEqual((await f.observe({ stockStylesheet: refreshedStockStyle })).result, {
    status: "unchanged",
  });
  assert.deepEqual(await f.publications(), published);
});

test("an inactive stock source can restore its approved authority", async (t) => {
  const f = await fixture(t, undefined, undefined, "stockStatement");
  const where = { sourceId: f.source.id };
  assert.deepEqual(await db.importerRecipeActivation.findUniqueOrThrow({ where }), {
    ...where,
    revision: 1,
    generation: 1,
  });
  const inactive = { ...where, revision: null, generation: 2 };
  assert.deepEqual(
    await changeRecipeActivation(databaseOf(db), {
      ...where,
      actorId: f.admin.id,
      expectedGeneration: 1,
      reason: "Pause the approved stock recipe",
      target: null,
    }),
    inactive,
  );
  const original = await f.state();
  const baseline = await f.baseline();
  const mismatched = { ...(await prepareStockStylesheetSelection(f, 2)), expectedGeneration: 2 };

  await assert.rejects(
    changeRecipeActivation(databaseOf(db), mismatched),
    /must preserve the current source authority/,
  );
  assert.deepEqual(await db.importerRecipeActivation.findUniqueOrThrow({ where }), inactive);
  assert.equal(await findRecipeActivationReceipt(databaseOf(db), mismatched), null);
  assert.deepEqual(await f.state(), original);

  assert.deepEqual(
    await changeRecipeActivation(databaseOf(db), {
      ...where,
      actorId: f.admin.id,
      expectedGeneration: 2,
      reason: "Restore the previously approved stock recipe",
      target: { revision: 1, captures: f.captures, programEvidence: f.programEvidence },
    }),
    { ...where, revision: 1, generation: 3 },
  );
  assert.deepEqual(await f.baseline(), baseline);
  assert.deepEqual((await f.state()).nextRunAt, original.nextRunAt);
  assert.deepEqual(await f.publications(), []);
});

test("stylesheet refresh rejects changed scope, changed output, unsafe evidence and a live lease", async (t) => {
  const f = await fixture(t, undefined, undefined, "stockStatement");
  const realStockChange = await prepareStockStylesheetSelection(f, 2);
  const unchangedObservation = /must preserve the reviewed stock observation/;
  // The refreshed evidence may not be used to select a different canonical stock value.
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), realStockChange),
    unchangedObservation,
  );
  assert.equal((await f.observe()).result.status, "published");
  const originalPublications = await f.publications();

  const changedOutput = await prepareStockStylesheetSelection(f, 3, {
    body: f
      .html({ stockStylesheet: refreshedStockStyle })
      .replace("</head>", '<meta name="fixture-trace" content="different result"></head>'),
  });
  await assert.rejects(changeRecipeActivation(databaseOf(db), changedOutput), unchangedObservation);
  const changedWitness = await prepareStockStylesheetSelection(f, 4, {
    witness: { ...stockAuthority.stockStatement, statement: { selector: "p", text: stockClaim } },
  });
  const scopeChanged = /must preserve the current source authority/;
  await assert.rejects(changeRecipeActivation(databaseOf(db), changedWitness), scopeChanged);
  const changedEffects = await prepareStockStylesheetSelection(f, 5, {
    effects: ["publication", "otherNotifications", "manualReview", "provider"],
  });
  await assert.rejects(changeRecipeActivation(databaseOf(db), changedEffects), scopeChanged);
  const changedProgram = await prepareStockStylesheetSelection(f, 6, {
    recipe: { ...f.recipe, revision: 6, source: f.recipe.source + "\n/* changed bytes */" },
  });
  await assert.rejects(changeRecipeActivation(databaseOf(db), changedProgram), scopeChanged);
  const changedBinding = await prepareStockStylesheetSelection(f, 7, {
    binding: { ...f.binding, revision: 7 },
  });
  await assert.rejects(changeRecipeActivation(databaseOf(db), changedBinding), scopeChanged);
  const unclearStock = await prepareStockStylesheetSelection(f, 8, {
    body: f.html({
      stockStylesheet: refreshedStockStyle,
      reopenedStock: "Ordinary passes are on sale again.",
    }),
  });
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), unclearStock),
    /Cannot authorize selection/i,
  );

  const active = await prepareStockStylesheetSelection(f, 9);
  await db.festivalSource.update({ where: { id: f.source.id }, data: { nextRunAt: new Date(0) } });
  const claim = await claimRecipeSourceLease(databaseOf(db), {
    ...active,
    owner: randomUUID(),
    ttlMs: 120_000,
  });
  assert(claim);
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), active),
    /cannot replace a live lease/,
  );
  assert.equal(await releaseOwnedSourceLease(databaseOf(db), claim.lease), true);
  const { sourceSha256, pairSha256 } = recipeSourceAuthorityKey(
    f.source,
    1,
    validateStoredRecipeDraft(f.binding, f.recipe, 1),
  );
  await recordRecipeSourceAuthority(databaseOf(db), {
    sourceId: f.source.id,
    revision: 1,
    actorId: f.admin.id,
    review: {
      version: 1,
      sourceSha256,
      pairSha256,
      legacyCommitSha: "5".repeat(40),
      inventoryEvidenceSha256: "6".repeat(64),
      transport: "directEntry",
      fields: ["ticketStatus"],
      effects: ["publication", "otherNotifications", "manualReview"],
    },
  });
  await assert.rejects(changeRecipeActivation(databaseOf(db), active), scopeChanged);
  assert.deepEqual(
    await db.importerRecipeActivation.findUniqueOrThrow({ where: { sourceId: f.source.id } }),
    { sourceId: f.source.id, revision: 1, generation: 1 },
  );
  assert.deepEqual(await f.publications(), originalPublications);
  assert.equal(
    await db.importerRecipeCaptureRun.count({
      where: { sourceId: f.source.id, revision: { gt: 1 } },
    }),
    0,
  );
});

for (const scenario of [
  {
    title: "explicit roster shrink",
    observation: { replacement: true },
    expectedFields: ["lineup"],
  },
  {
    title: "known date movement",
    observation: { range: "08–11.07.2027" },
    expectedFields: ["endDate", "startDate"],
  },
  {
    title: "contradictory edition",
    observation: { contradictoryEdition: true },
    expectedFields: [],
  },
]) {
  test(scenario.title + " stages a scoped review without publication", async (t) => {
    const f = await fixture(t);
    const before = { lineup: await f.lineup(), context: await f.baseline() };
    const observation = scenario.observation.replacement
      ? { ...scenario.observation, lineup: [f.first.name] }
      : scenario.observation;
    const review = await f.observe(observation);
    assert.deepEqual(review.result, { status: "reviewPending" });
    const attempt = review.capture.stagedAttempt;
    assert(attempt?.candidate);
    assert.equal(attempt.status, "REVIEW");
    assert.equal(attempt.candidate.reviewState, "PENDING");
    assert.equal(attempt.candidate.publishable, false);
    assert.equal(attempt.candidate.sourceYear, editionYear);
    assert.deepEqual(
      attempt.candidate.diffs
        .map(({ field, reviewRequired }) => {
          assert.equal(reviewRequired, true);
          return field;
        })
        .sort(),
      scenario.expectedFields,
    );
    if (scenario.observation.contradictoryEdition) {
      assert.deepEqual(review.manifest.programResult?.outcome, {
        status: "candidate",
        diagnostic: true,
      });
      assert.deepEqual(attempt.candidate.warnings, ["Conflicting official edition notices"]);
    }
    assert.equal(review.current.reviewPinId, review.lease.pin.attemptId);
    assert.equal(review.current.consecutiveFailures, 0);
    const inspected = await inspectStagedRecipeReview(databaseOf(db), {
      candidateId: attempt.candidate.id,
      actorId: f.admin.id,
    });
    assert(inspected.status === "pendingMatch");
    assert.equal(inspected.captureId, review.capture.id);
    assert.equal(inspected.manifestSha256, review.capture.manifestSha256);
    if (scenario.observation.replacement) {
      assert.deepEqual(
        await inspectProgramCandidateReview(databaseOf(db), {
          candidateId: attempt.candidate.id,
          actorId: f.admin.id,
          captureId: review.capture.id,
          manifestSha256: review.capture.manifestSha256,
        }),
        { status: "blocked", reason: "candidateDecisionUnproven" },
      );
    }
    if (scenario.observation.contradictoryEdition) {
      assert(review.event?.profile === "candidate");
      assert.equal(review.event.decision, "warningHold");
    }
    if (scenario.observation.replacement) {
      assert.equal(review.event, null);
      assert.equal(
        await db.operationalState.count({
          where: { key: "import-candidate-review-v1-recipe-" + review.lease.pin.attemptId },
        }),
        0,
      );
    }
    assert.deepEqual(await f.publications(), []);
    assert.deepEqual({ lineup: await f.lineup(), context: await f.baseline() }, before);
    assert.equal(await db.editionProvenance.count({ where: { editionId: f.edition.id } }), 0);
  });
}

test("protected chained selection, publication, repair and rollback retain all three roles", async (t) => {
  await exerciseChainedSelection(t, false);
});

test("signed chained creation rechecks ownership, rolls back and appends unresolved names once", async (t) => {
  await exerciseChainedSelection(t, true);
});

async function exerciseChainedSelection(t: TestContext, creation: boolean) {
  const slug = "fixture-chain-" + randomUUID().replaceAll("-", "");
  const origin = "https://" + slug + ".example.test";
  const articlePath = "/news/first/";
  const revisedPath = "/news/second/";
  const sourceUrl = origin + "/edition/";
  const dates = { startDate, endDate };
  const newArtist = "Fixture Announced " + slug;
  const missing = "Fixture Debut " + slug;
  const credits = creation ? [newArtist, missing] : [newArtist];
  const oldArtist = "Fixture Headliner " + slug;
  const regularArtist = "Fixture Lineup " + slug;
  const binding = recipeBinding.parse({
    version: 1,
    bindingId: slug,
    revision: 1,
    origin,
    entryPath: "/edition/",
    editionYear,
    documentPaths: ["/edition/", "/news/"],
    linkedHtmlChain: {
      first: {
        kind: "pinnedLink",
        role: "updates",
        selector: "a",
        scope: "main",
        targetPath: "/news/",
      },
      second: {
        role: "announcement",
        selector: "a",
        scope: "main",
        pathPrefix: "/news/",
        discovery: `function parse({documents: [{body}]}) {
          return {path: /href="([^"]+)"/.exec(body)?.[1] ?? null};
        }`,
      },
    },
  });
  const failureMarker =
    'if (article.body.includes("revised-layout")) throw Error("fixture layout");';
  const recipe = {
    version: 2,
    recipeId: slug,
    revision: 1,
    engine: RECIPE_PROGRAM_ENGINE,
    source: `function parse({editionYear, documents: [entry, updates, article]}) {
      ${failureMarker}
      const lineup = [...article.body.matchAll(/<li>([^<]+)<\\/li>/g)].map((item) => item[1]);
      return {candidate: {
        schemaVersion: 1, festivalSlug: ${JSON.stringify(slug)}, sourceUrl: entry.url,
        fetchedAt: entry.observedAt, warnings: [], observedEditionYears: [editionYear],
        fieldEditionYears: {lineup: [editionYear]}, status: "partial", lineupScope: "announcement",
        artistListMode: "additive", lineup, ticketStatus: "available", ticketsUrl: entry.url,
        ticketSupplement: {sourceUrl: entry.url, ticketUrl: entry.url, editionYear},
        evidence: ["lineup", "status", "ticketsUrl", "ticketStatus"].map((field) => ({
          field, sourceUrl: field === "lineup" ? article.url : entry.url, observedAt: entry.observedAt,
        })),
      }};
    }`,
    verificationExecution: "perDocument",
    verification: `function parse({editionYear, documents: [{body, stepId, url, observedAt}]}) {
      const report = {status: "confirmed", editionYear, interval: null,
        documents: [{role: stepId, url, observedAt}], claims: []};
      function claim(field, value, excerpt) { return {field, value, role: stepId, excerpt}; }
      if (stepId === "updates") return report;
      if (stepId === "entry" && body.includes(">Ordinary admission available<")) {
        report.claims = [claim("ticketsUrl", url, "Ordinary admission available"),
          claim("ticketStatus", "available", "Ordinary admission available")];
        if (body.includes("<ol>")) {
          const html = cheerio.load(body);
          const event = JSON.parse(html("script").text());
          report.artistRoster = {
            interval: event.interval,
            visible: html("ol li").toArray().map((n) => html(n).text()),
            performers: event.performers
          };
        }
        return report;
      }
      const html = cheerio.load(body);
      const announcement = html("article ul li").toArray().map((n) => html(n).text());
      if (stepId !== "announcement" || !body.includes(">2027 announced artists<") || !announcement.length)
        return {status: "withheld"};
      report.interval = ${JSON.stringify(dates)};
      report.claims = [claim("lineup", announcement, announcement.join(", ")),
        claim("status", "partial", "2027 announced artists")];
      return {...report, artistListMode: "additive", lineupScope: "announcement"};
    }`,
  };
  function fixtureTransport(revised = false) {
    const calls: string[] = [];
    const path = revised ? revisedPath : articlePath;
    const listed = credits.map((name) => "<li>" + name + "</li>").join("");
    const structured = JSON.stringify({ interval: dates, performers: credits.toReversed() });
    const proof = creation
      ? "<ol>" + listed + '</ol><script type="application/ld+json">' + structured + "</script>"
      : "";
    const pages = new Map([
      [
        sourceUrl,
        '<main><a href="/news/">News</a><p>Ordinary admission available</p>' + proof + "</main>",
      ],
      [origin + "/news/", `<main><a href="${path}">Announcement</a></main>`],
      [
        origin + path,
        `<article${revised ? ' class="revised-layout"' : ""}>
        <h1>2027 announced artists</h1><p>${startDate} – ${endDate}</p><ul>${listed}</ul></article>`,
      ],
    ]);
    function request(url: string) {
      calls.push(url);
      const html = pages.get(url);
      assert(html, "Fixture transport must only receive bound requests");
      const response = new Response(html, {
        headers: { "content-type": "text/html;charset=UTF-8" },
      });
      return Promise.resolve(Object.defineProperty(response, "url", { value: url }));
    }
    return { request, calls, urls: [...pages.keys()] };
  }
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Chained fixture",
      country: "France",
      countryCode: "FR",
      officialUrl: sourceUrl,
      genres: [],
    },
  });
  const edition = await db.festivalEdition.create({
    data: {
      festivalId: festival.id,
      year: editionYear,
      recordState: "CURRENT",
      startDate: new Date(startDate),
      endDate: new Date(endDate),
      status: "PARTIAL",
      completeness: "PARTIAL",
      sourceUpdatedAt: new Date("2026-01-01"),
      ticketStatus: "SOLD_OUT",
      ticketsUrl: sourceUrl,
    },
  });
  const source = await db.festivalSource.create({
    data: {
      festivalId: festival.id,
      festivalSlug: slug,
      editionId: edition.id,
      editionYear,
      url: sourceUrl,
      strategies: ["json_ld_event", "html_fallback"],
      parserKey: "json_ld_event+html_fallback",
      refreshPolicy: "daily",
      cadenceSeconds,
      nextRunAt: new Date(0),
      enabled: true,
      configurationBackfilledAt: new Date(),
    },
  });
  const [headliner, existing, added] = await Promise.all(
    [oldArtist, regularArtist, newArtist].map((name, position) =>
      db.artist.create({
        data: {
          slug: slug + "-" + position,
          name,
          aliases: [],
          genres: [],
          recentSetlists: [],
          freshness: {},
          identityState: "LINKED",
        },
      }),
    ),
  );
  await db.lineupEntry.createMany({
    data: [
      { editionId: edition.id, artistId: headliner.id, billing: "HEADLINER", position: 0 },
      { editionId: edition.id, artistId: existing.id, billing: "LINEUP", position: 0 },
    ],
  });
  const { auditId: registrationAuditId } = await operatorRequest({
    operation: "register",
    sourceId: source.id,
    editionId: edition.id,
    binding,
    recipe,
  });
  const draft = { ...validateStoredRecipeDraft(binding, recipe, 1), editionId: edition.id };
  const scoped = await readProgramSelectionSource(databaseOf(db), source.id, draft);
  assert(scoped);
  const { sourceSha256, pairSha256, verificationSha256 } = scoped.scopeKey;
  const { id: authorityAuditId } = await operatorRequest({
    operation: "recordSourceAuthority",
    sourceId: source.id,
    revision: 1,
    review: {
      version: 1,
      sourceSha256,
      pairSha256,
      verificationSha256,
      legacyCommitSha: sourceCommit,
      inventoryEvidenceSha256: "a".repeat(64),
      transport: "composedDocuments",
      fields: ["lineup", "ordinaryAdmission", "status"],
      effects: [
        "publication",
        "manualReview",
        "otherNotifications",
        ...(creation ? ["artistCreation"] : []),
      ],
    },
  });
  async function selectOriginal(expectedGeneration: number) {
    const fixture = fixtureTransport();
    const acquire = createProgramAcquirer(fixture.request, createLocalRecipeOriginBudget(Date.now));
    const { captures, acquisition, failures } = await acquire(binding);
    assert.deepEqual(failures, []);
    assert.deepEqual(fixture.calls, fixture.urls);
    const chainProof = await proveProgramHtmlChainCaptures(binding, captures);
    const preview = await runRecipeProgram(
      recipe.source,
      programCaptureInput(binding, captures, chainProof),
    );
    assert(preview.status === "parsed");
    const expiresAt = new Date(Date.now() + 180_000).toISOString();
    const control = prepareProgramCaptureSet(
      binding,
      recipe,
      captures,
      expiresAt,
      acquisition,
      undefined,
      chainProof,
    );
    const baseline = await readRecipeCatalogueContext(databaseOf(db), edition.id, 4);
    const target = {
      revision: 1,
      captures,
      programEvidence: programSelectionEvidence.parse({
        version: 1,
        registrationAuditId,
        authorityAuditId,
        programSha256: draft.programSha256,
        manifestSha256: control.sha256,
        baselineSha256: jsonDigest(baseline),
        outputSha256: jsonDigest(preview.value),
        expiresAt,
        acquisition,
        profile: "candidate",
        allowedFields: ["lineup", "status", "ticketsUrl", "ticketStatus"],
        evidenceAuthority: {
          storedVerification: {
            partialAnnouncement: true,
            ...(creation && { reviewArtistCreation: true }),
            sha256: verificationSha256,
            documentRoles: {
              lineup: "announcement",
              status: "announcement",
              ticketsUrl: "entry",
              ticketStatus: "entry",
            },
          },
        },
      }),
    };
    const select = {
      operation: "select",
      sourceId: source.id,
      expectedGeneration,
      target,
      reason: "Reviewed official fixture",
    };
    await operatorRequest({ ...select, target: { ...target, captures: captures.slice(0, 2) } }, 3);
    assert.equal(
      (await operatorRequest({ operation: "selection", sourceId: source.id })).selection.generation,
      expectedGeneration,
    );
    const selected = await operatorRequest(select);
    assert.equal(selected.generation, expectedGeneration + 1);
    assert.equal(selected.revision, target.revision);
    const { receipt } = await operatorRequest({ ...select, operation: "selectionReceipt" });
    assert.equal(receipt.generation, selected.generation);
    const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: receipt.id } });
    const after = audit.afterValue as { documents: unknown[] };
    assert.equal(after.documents.length, 3);
    assert.deepEqual(
      (await operatorRequest({ ...select, operation: "selectionReceipt" })).receipt,
      receipt,
    );
  }
  await selectOriginal(0);

  const lineup = () =>
    db.lineupEntry.findMany({
      where: { editionId: edition.id },
      orderBy: [{ billing: "asc" }, { position: "asc" }],
      select: { id: true, artistId: true, billing: true, position: true },
    });
  const publications = () =>
    db.catalogPublication.findMany({
      where: { festivalSlug: slug },
      orderBy: { createdAt: "asc" },
      include: { playlistRefresh: true, notificationOutbox: true },
    });
  const readEdition = () =>
    db.festivalEdition.findUniqueOrThrow({
      where: { id: edition.id },
      select: {
        ticketStatus: true,
        ticketsUrl: true,
        status: true,
        completeness: true,
        startDate: true,
        endDate: true,
      },
    });
  // Independently resolved canonical stock lets each native decision be observed on its own.
  const seedStock = (ticketStatus: "AVAILABLE" | "SOLD_OUT") =>
    db.festivalEdition.update({ where: { id: edition.id }, data: { ticketStatus } });
  async function observe(revised = false) {
    await db.festivalSource.update({ where: { id: source.id }, data: { nextRunAt: new Date(0) } });
    const lease = await claimRecipeSourceLease(databaseOf(db), {
      sourceId: source.id,
      editionId: edition.id,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(lease);
    const fixture = fixtureTransport(revised);
    const result = await executeDueRecipe(
      databaseOf(db),
      lease,
      { trigger: "SCHEDULE", sourceCommit },
      () => fixture.request,
    );
    assert.deepEqual(fixture.calls, fixture.urls);
    return {
      lease,
      result,
      event: await readRecipeImportEvent(databaseOf(db), lease.pin.attemptId),
    };
  }
  const original = await lineup();
  const before = await readEdition();
  const mixed = await observe();
  assert.deepEqual(mixed.result, { status: "reviewPending" });
  assert.equal(mixed.event, null);
  assert.deepEqual(await lineup(), original);
  assert.deepEqual(await readEdition(), before);
  assert.deepEqual(await publications(), []);

  await seedStock("AVAILABLE");
  const roster = await observe();
  assert.deepEqual(roster.result, { status: "reviewPending" });
  assert(roster.event?.profile === "candidate");
  const event = programCandidateReviewEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), roster.event)).event,
  );
  assert.equal((await readiness(event)).ready, true);
  const inspect = { operation: "inspectProgramCandidateEvent", event };
  const ready = await operatorRequest(inspect);
  assert.equal(ready.status, "ready");
  assert.equal(ready.additions[0].artists[0].id, added.id);
  assert.equal(ready.additions[0].evidence.sourceUrl, origin + articlePath);
  const namesCreated = () =>
    db.artist.findMany({
      where: { name: missing },
      select: { id: true, name: true, identityState: true, aliases: true },
    });
  if (creation) {
    assert.deepEqual(ready.additions[0].artists[1], { id: null, name: missing, ownerCount: 0 });
    const proof = ready.additions[0].creationEvidence;
    assert.equal(proof.sourceUrl, sourceUrl);
    assert.equal(proof.verificationSha256, verificationSha256);
    assert.deepEqual(proof.interval, dates);
    assert.deepEqual(
      proof.credits,
      credits.map((name, i) => ({ name, visibleIndex: i, performerIndex: 1 - i })),
    );
    assert.deepEqual(await namesCreated(), []);
  }
  const approve = {
    operation: "approveProgramRosterEvent",
    event,
    decisionSha256: ready.intent.decisionSha256,
  };
  assert.equal(
    (await operatorRequest({ ...approve, decisionSha256: "f".repeat(64) }, 3)).reason,
    "intentMismatch",
  );
  assert.deepEqual(await lineup(), original);
  if (creation) {
    await db.artist.update({ where: { id: added.id }, data: { aliases: [missing] } });
    assert.equal((await operatorRequest(approve, 3)).status, "blocked");
    await db.artist.update({ where: { id: added.id }, data: { aliases: [] } });
    await assert.rejects(
      withRefusedInserts(db, "CatalogPublication", () =>
        reviewProgramRosterEvent(databaseOf(db), { ...approve, actorId: OPERATOR_ID }),
      ),
      /injected insert failure/,
    );
    assert.deepEqual(await namesCreated(), []);
    assert.deepEqual(await lineup(), original);
    assert.deepEqual(await publications(), []);
  }
  const rosterReceipt = await operatorRequest(approve);
  assert.equal(rosterReceipt.status, "approved");
  assert.deepEqual(await operatorRequest(approve), rosterReceipt);
  const canonical = await lineup();
  if (creation) {
    const [created, ...others] = await namesCreated();
    assert.equal(others.length, 0);
    assert.deepEqual(created, {
      id: created.id,
      name: missing,
      aliases: [],
      identityState: "UNRESOLVED",
    });
    assert.deepEqual(
      canonical.filter(({ artistId }) => ![added.id, created.id].includes(artistId)),
      original,
    );
    assert.deepEqual(
      canonical.slice(-2).map(({ artistId, billing, position }) => [artistId, billing, position]),
      [
        [added.id, "LINEUP", 1],
        [created.id, "LINEUP", 2],
      ],
    );
    const [publication] = await publications();
    const audit = await db.adminAuditEntry.findUniqueOrThrow({
      where: { id: rosterReceipt.auditId },
    });
    for (const data of [publication.evidence, audit.metadata])
      assert.deepEqual((data as { createdArtists: unknown }).createdArtists, [
        { id: created.id, name: missing },
      ]);
    assert.equal(publication.playlistRefresh, null);
    assert.equal(publication.notificationOutbox.length, 2);
    assert.deepEqual((await observe()).result, { status: "unchanged" });
    assert.deepEqual(await publications(), [publication]);
    assert.deepEqual(await namesCreated(), [created]);
    return;
  }
  assert.deepEqual(
    canonical.filter(({ artistId }) => artistId !== added.id),
    original,
  );
  assert.equal(canonical.find(({ artistId }) => artistId === added.id)?.position, 1);
  assert.deepEqual((await observe()).result, { status: "unchanged" });

  await seedStock("SOLD_OUT");
  const ticket = await observe();
  assert.equal(ticket.result.status, "published");
  assert.equal(ticket.event, null);
  assert.deepEqual(await lineup(), canonical);
  assert.deepEqual(await readEdition(), { ...before, ticketStatus: "AVAILABLE" });
  assert.deepEqual((await observe()).result, { status: "unchanged" });
  const timeline = await publications();
  assert.deepEqual(
    timeline.map(({ fields }) => fields),
    [["lineup"], ["ticketStatus"]],
  );
  assert(timeline.every(({ playlistRefresh }) => !playlistRefresh));
  assert.equal(timeline[0].notificationOutbox.length, 1);

  const fault = await observe(true);
  assert.deepEqual(fault.result, { status: "failed", reason: "parser_error" });
  assert(fault.event?.profile === "program-repair");
  const repair = programRepairEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), fault.event)).event,
  );
  assert.equal((await readiness(repair)).ready, true);
  const inspectRepair = { operation: "inspectProgramRepairEvent", event: repair };
  const repairCase = await operatorRequest(inspectRepair);
  assert.equal(repairCase.status, "readyChain");
  assert.deepEqual(
    repairCase.healthy.chainedHtml.map((item: { url: string }) => item.url),
    [origin + "/news/", origin + articlePath],
  );
  assert.deepEqual(
    repairCase.failed.chainedHtml.map((item: { url: string }) => item.url),
    [origin + "/news/", origin + revisedPath],
  );
  const { nextRunAt } = await db.festivalSource.findUniqueOrThrow({ where: { id: source.id } });
  const apply = {
    operation: "applyProgramRepairEvent",
    event: repair,
    caseId: repairCase.caseId,
    source: recipe.source.replace(failureMarker, ""),
  };
  const applied = await operatorRequest(apply);
  assert.equal(applied.status, "applied");
  assert.equal(applied.generation, 2);
  assert.equal(applied.revision, 2);
  assert.deepEqual(await operatorRequest(apply), applied);
  assert.deepEqual(
    (await db.festivalSource.findUniqueOrThrow({ where: { id: source.id } })).nextRunAt,
    nextRunAt,
  );
  const repaired = await observe(true);
  assert.equal(repaired.lease.pin.revision, 2);
  assert.deepEqual(repaired.result, { status: "unchanged" });

  await selectOriginal(2);
  const rolledBack = await observe();
  assert.equal(rolledBack.lease.pin.revision, 1);
  assert.equal(rolledBack.lease.pin.generation, 3);
  assert.deepEqual(rolledBack.result, { status: "unchanged" });
  assert.deepEqual(await lineup(), canonical);
  assert.deepEqual(await readEdition(), { ...before, ticketStatus: "AVAILABLE" });
  assert.deepEqual(await publications(), timeline);
}

test("complete candidate hold binds facts and policy reasons without approving any change", async (t) => {
  const f = await fixture(t, undefined, undefined, "complete");
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  const original = await f.baseline();
  const healthy = await f.observe();
  assert.deepEqual(healthy.result, { status: "unchanged" });
  const warning = { warningOnly: true, range: "06–10.07.2027" };
  const pending = await f.observe(warning);
  assert.deepEqual(pending.result, { status: "reviewPending" });
  assert(pending.capture.stagedAttempt?.candidate?.diffs.length);
  assert.equal(pending.event?.profile, "candidate");
  async function inspect({ event: queued }: typeof pending) {
    assert(queued?.profile === "candidate");
    assert.equal(queued.decision, "completeCandidateHold");
    const event = programCandidateReviewEvent.parse(
      (await prepareRecipeImportEvent(databaseOf(db), queued)).event,
    );
    assert.deepEqual(await readiness(event), { ready: true, obsolete: false });
    const inspect = { operation: "inspectProgramCandidateEvent", event };
    const proof = await operatorRequest(inspect);
    assert.equal(proof.status, "ready");
    assert.equal(proof.reason, "unresolvedCandidate");
    const hold = {
      operation: "holdProgramCandidateEvent",
      event,
      decisionSha256: proof.decisionSha256,
    };
    return { event, inspect, proof, hold };
  }
  const first = await inspect(pending);
  assert(
    await db.operationalState.findUnique({
      where: { key: "import-candidate-review-v2-recipe-" + first.event.attemptId },
    }),
  );
  const candidateWhere = { id: first.event.candidateId };
  const readHeldCandidate = () =>
    db.ingestionCandidate.findUniqueOrThrow({
      where: candidateWhere,
      include: { diffs: { orderBy: { id: "asc" } }, evidence: { orderBy: { id: "asc" } } },
    });
  const heldCandidate = await readHeldCandidate();
  await db.ingestionCandidate.update({
    where: candidateWhere,
    data: { warnings: ["Changed after staging"] },
  });
  assert.equal((await operatorRequest(first.hold, 3)).reason, "candidateDecisionUnproven");
  await db.ingestionCandidate.update({
    where: candidateWhere,
    data: { warnings: ["Check poster"] },
  });
  assert.deepEqual(first.proof.warnings, ["Check poster"]);
  assert.equal(first.proof.changeCount, 1);
  assert.deepEqual(
    await operatorRequest(
      { ...first.hold, operation: "approveProgramCandidateEvent", confirmDateCorrection: true },
      3,
    ),
    { status: "blocked", reason: "eventMismatch" },
  );
  assert.equal(
    (await operatorRequest({ ...first.hold, decisionSha256: "f".repeat(64) }, 3)).reason,
    "intentMismatch",
  );
  const terminal = await operatorRequest(first.hold);
  assert.deepEqual(await readHeldCandidate(), heldCandidate);
  assert.equal(terminal.status, "held");
  assert.equal(terminal.reason, "unresolvedCandidate");
  assert.deepEqual(await readiness(first.event), { ready: false, obsolete: true });
  assert.deepEqual(await f.state(), pending.current);
  await db.importerRecipeCaptureBody.deleteMany({ where: { runId: first.event.captureId } });
  assert.deepEqual(await operatorRequest(first.hold), terminal);
  assert.deepEqual(await operatorRequest(first.inspect), terminal);
  assert.equal(
    (await operatorRequest({ ...first.hold, decisionSha256: "f".repeat(64) }, 3)).reason,
    "decisionConflict",
  );
  assert.equal((await f.observe({ ...warning, stockUnknown: true })).event, null);
  const noDiff = await inspect(await f.observe({ warningOnly: true }));
  assert.equal(noDiff.proof.changeCount, 0);
  assert.equal((await operatorRequest(noDiff.hold)).status, "held");
  assert.equal((await f.observe({ warningOnly: true })).event, null);
  const mixed = { range: warning.range, lineup: f.originalBill.slice(0, 2) };
  const withWarning = await inspect(await f.observe({ ...mixed, warningOnly: true }));
  assert.equal((await operatorRequest(withWarning.hold)).status, "held");
  const policyOnly = await inspect(await f.observe(mixed));
  assert.deepEqual(policyOnly.proof.warnings, []);
  assert(policyOnly.proof.reviewReasons.length >= 2);
  assert.equal((await operatorRequest(policyOnly.hold)).status, "held");
  assert.equal((await f.observe(mixed)).event, null);
  const failed = await f.observe({ movedDateLocator: true });
  assert(failed.event?.profile === "program-repair");
  const repair = await reviewProgramRepairEvent(databaseOf(db), {
    operation: "inspectProgramRepairEvent",
    actorId: OPERATOR_ID,
    event: programRepairEvent.parse(
      (await prepareRecipeImportEvent(databaseOf(db), failed.event)).event,
    ),
  });
  assert(repair.status === "ready", JSON.stringify(repair));
  assert.equal(repair.healthy.sha256, healthy.manifest.documents[0].sha256);
  const correction = await f.observe({ range: warning.range });
  assert(correction.event?.profile === "candidate" && !correction.event.decision);
  const returned = await inspect(await f.observe(warning));
  await db.festivalSource.update({ where: { id: f.source.id }, data: { enabled: false } });
  assert.deepEqual(await readiness(returned.event), { ready: false, obsolete: true });
  assert.equal((await operatorRequest(returned.hold, 3)).status, "blocked");
  await assertDatesConfirmedOnce(f, healthy);
  assert.deepEqual(await f.baseline(), original);
  assert.deepEqual(await f.publications(), []);
});

test("complete candidate hold retains a review-only date and expires on rollback", async (t) => {
  const f = await fixture(t, undefined, undefined, "complete", "/tickets", true);
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  const pending = await f.observe({ range: "06–10.07.2027" });
  assert(
    pending.event?.profile === "candidate" && pending.event.decision === "completeCandidateHold",
  );
  const event = programCandidateReviewEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), pending.event)).event,
  );
  const inspect = {
    operation: "inspectProgramCandidateEvent" as const,
    actorId: OPERATOR_ID,
    event,
  };
  const proof = await reviewProgramCandidateHold(databaseOf(db), inspect);
  assert(proof.status === "ready");
  await changeRecipeActivation(databaseOf(db), {
    sourceId: f.source.id,
    actorId: f.admin.id,
    expectedGeneration: event.generation,
    target: null,
    reason: "Retire the reviewed source before a hold is submitted",
  });
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), event), {
    ready: false,
    obsolete: true,
  });
  const result = await reviewProgramCandidateHold(databaseOf(db), {
    actorId: OPERATOR_ID,
    event,
    operation: "holdProgramCandidateEvent",
    decisionSha256: proof.decisionSha256,
  });
  assert.equal(result.status, "blocked");
  assert.deepEqual(await f.publications(), []);
});

test("a recognized holding page stays quiet and repairs only with independent confirmation", async (t) => {
  const f = await fixture(t, undefined, undefined, "quiet");
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  const original = await f.baseline();
  const observed = await f.observe();
  assert.deepEqual(observed.result, { status: "unchanged" });
  assert.equal(observed.event, null);
  assert.deepEqual(observed.capture.stagedAttempt?.candidate?.diffs, []);
  assert.deepEqual(observed.capture.stagedAttempt?.candidate?.evidence, []);
  assert.equal(await sourceCheckedAt(db, f.edition.id), null);
  const failed = await f.observe({ movedDateLocator: true });
  assert.deepEqual(failed.result, { status: "failed", reason: "parser_error" });
  assert(failed.event?.profile === "program-repair");
  const event = programRepairEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), failed.event)).event,
  );
  const opened = await operatorRequest({ operation: "inspectProgramRepairEvent", event });
  assert.equal(opened.status, "ready");
  const apply = { operation: "applyProgramRepairEvent", event, caseId: opened.caseId };
  const source = f.recipe.source.replace(".notice", ".notice, .revised");
  const fixed = await operatorRequest({ ...apply, source });
  assert.equal(fixed.status, "applied");
  assert.deepEqual(await operatorRequest({ ...apply, source }), fixed);
  const replay = await f.observe({ movedDateLocator: true });
  assert.deepEqual(replay.result, { status: "unchanged" });
  assert.equal(replay.event, null);
  const other = await f.observe({ contradictoryEdition: true });
  assert.deepEqual(other.result, { status: "failed", reason: "parser_error" });
  assert.equal(other.capture.stagedAttempt, null);
  assert.deepEqual(await f.publications(), []);
  assert.deepEqual(await f.baseline(), original);
  // Only a recognized holding page tells operators that the organizer has announced nothing.
  await db.lineupEntry.deleteMany({ where: { editionId: f.edition.id } });
  assert.equal(await missingFactReason(db, f.edition.id), "checkFailed");
  assert.deepEqual((await f.observe()).result, { status: "unchanged" });
  assert.equal(await missingFactReason(db, f.edition.id), "nothingAnnounced");
});

test("a verified no-fact program holds once and repairs the parser with no publication authority", async (t) => {
  const f = await fixture(t, undefined, undefined, "diagnostic");
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  const original = await f.baseline();
  const pending = await f.observe();
  assert.deepEqual(pending.result, { status: "reviewPending" });
  assert(pending.event?.profile === "candidate" && pending.event.decision === "warningHold");
  assert.deepEqual(pending.capture.stagedAttempt?.candidate?.diffs, []);
  assert.deepEqual(pending.capture.stagedAttempt?.candidate?.evidence, []);
  const event = programCandidateReviewEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), pending.event)).event,
  );
  assert.deepEqual(await readiness(event), { ready: true, obsolete: false });
  const inspected = await operatorRequest({ operation: "inspectProgramCandidateEvent", event });
  assert.deepEqual(inspected.warnings, ["Announcement 2027 pending"]);
  const hold = {
    operation: "holdProgramCandidateEvent",
    event,
    decisionSha256: inspected.decisionSha256,
  };
  const receipt = await operatorRequest(hold);
  assert.equal(receipt.status, "held");
  assert.equal(receipt.reason, "noFacts");
  assert.deepEqual(await operatorRequest(hold), receipt);
  assert.deepEqual(await f.state(), pending.current);
  const repeated = await f.observe();
  assert.equal(repeated.event, null);
  assert.deepEqual(repeated.result, { status: "reviewPending" });
  const failed = await f.observe({ movedDateLocator: true });
  assert.deepEqual(failed.result, { status: "failed", reason: "parser_error" });
  assert(failed.event?.profile === "program-repair");
  const repair = programRepairEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), failed.event)).event,
  );
  const opened = await operatorRequest({ operation: "inspectProgramRepairEvent", event: repair });
  assert.equal(opened.status, "ready");
  const apply = { operation: "applyProgramRepairEvent", event: repair, caseId: opened.caseId };
  const fixed = f.recipe.source.replace(".notice", ".notice, .revised");
  const widened = fixed.replace(
    "warnings:[notice]",
    'warnings:[notice],...(doc.body.includes("revised") && {ticketsUrl:doc.url})',
  );
  assert.equal(
    (await operatorRequest({ ...apply, source: widened }, 3)).reason,
    "replacementUnproven",
  );
  assert.deepEqual(await f.state(), failed.current);
  const applied = await operatorRequest({ ...apply, source: fixed });
  assert.equal(applied.status, "applied");
  assert.deepEqual(await operatorRequest({ ...apply, source: fixed }), applied);
  assert.equal((await f.state()).nextRunAt?.toISOString(), failed.current.nextRunAt?.toISOString());
  const restored = await f.observe({ movedDateLocator: true });
  assert.equal(restored.lease.pin.revision, applied.revision);
  assert.deepEqual(restored.result, { status: "reviewPending" });
  const disagreement = await f.observe({ contradictoryEdition: true });
  assert.deepEqual(disagreement.result, { status: "failed", reason: "parser_error" });
  assert.equal(disagreement.capture.stagedAttempt, null);
  assert(disagreement.event?.profile === "program-repair");
  const veto = programRepairEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), disagreement.event)).event,
  );
  const fault = await operatorRequest({ operation: "inspectProgramRepairEvent", event: veto });
  assert.equal(fault.status, "ready");
  assert.equal(
    (
      await operatorRequest(
        { ...apply, event: veto, caseId: fault.caseId, source: fixed + "\n;" },
        3,
      )
    ).reason,
    "replacementUnproven",
  );
  assert.deepEqual(await f.publications(), []);
  assert.deepEqual(await f.baseline(), original);
});

test("a stored recipe proposes a pause for review and repeated runs change nothing", async (t) => {
  const f = await fixture(t, undefined, undefined, "pause");
  const editionId = f.edition.id;
  const proposals = () =>
    db.editionLifecycleProposalSnapshot.findMany({
      where: { editionId },
      orderBy: { observedAt: "asc" },
    });
  const publicState = async () => ({
    baseline: await f.baseline(),
    publications: await f.publications(),
    notifications: await db.notificationEvent.count(),
    outbox: await db.ingestionNotificationOutbox.count(),
  });
  t.after(async () => {
    await db.editionLifecycleReviewDecision.deleteMany({ where: { snapshot: { editionId } } });
    await db.editionLifecycleProposalSnapshot.deleteMany({ where: { editionId } });
  });
  const original = await publicState();
  const contradictory = await f.observe({ contradictoryEdition: true });
  assert.deepEqual(contradictory.result, { status: "failed", reason: "parser_error" });
  assert.deepEqual(await proposals(), []);

  const { result, capture, manifest } = await f.observe();
  assert.deepEqual(result, { status: "reviewPending" });
  const pending = await readPendingEditionLifecycle(databaseOf(db), editionId);
  assert(pending);
  assert.equal(pending.reviewState, "pending");
  assert.equal(pending.eligibleForReview, true);
  assert.deepEqual(pending.proposal, {
    festivalSlug: f.slug,
    editionYear,
    lifecycle: "hiatus",
    announcedReturnYear: 2028,
    alternativeEvent: null,
    sourceUrl: f.url,
    observedAt: manifest.documents[0].observedAt,
    excerpt: pauseNotice,
  });
  assert.equal(capture.stagedAttempt?.candidate?.publishable, false);
  const readApproved = async () =>
    (await readApprovedEditionLifecyclesInSnapshot(databaseOf(db), [editionId])).get(editionId);
  assert.equal(await readApproved(), undefined);
  await f.observe();
  assert.equal((await proposals()).length, 1);

  // An undecided proposal expires after a day. The next run records the same announcement again.
  await db.editionLifecycleProposalSnapshot.deleteMany({ where: { editionId } });
  await stageEditionLifecycle(databaseOf(db), {
    editionId,
    parserVersion: "native-candidate@1",
    proposal: {
      ...pending.proposal,
      observedAt: new Date(Date.now() - 25 * 3_600_000).toISOString(),
    },
  });
  await f.observe();
  const [expired, current, ...others] = await proposals();
  assert(expired.observedAt < current.observedAt);
  assert.deepEqual(others, []);
  assert.deepEqual(await publicState(), original);

  const allowlist = process.env.ADMIN_EMAILS;
  process.env.ADMIN_EMAILS = f.admin.email;
  t.after(() => {
    if (allowlist === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = allowlist;
  });
  await decideEditionLifecycle(databaseOf(db), {
    snapshotId: current.id,
    expectedContentHash: current.contentHash,
    decision: "approve",
    actorId: f.admin.id,
  });
  const approved = await readApproved();
  assert.equal(approved?.observedAt, current.observedAt.toISOString());
  assert.equal(approved?.announcedReturnYear, 2028);
  await f.observe();
  assert.equal((await proposals()).length, 2);
  assert.deepEqual(await readApproved(), approved);
  assert.deepEqual(await publicState(), original);

  // The review compares the announcement with the official address of the festival.
  await db.festival.update({
    where: { slug: f.slug },
    data: { officialUrl: f.url + "other/" },
  });
  await assert.rejects(f.observe(), /no matching approval/);
  await db.festival.update({ where: { slug: f.slug }, data: { officialUrl: f.url } });
});

test("an exact no-fact diagnostic reaches the protected operator HTTP hold once per episode", async (t) => {
  const f = await fixture(t);
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  const original = {
    lineup: await f.lineup(),
    context: await f.baseline(),
    publications: await f.publications(),
  };
  const pending = await f.observe({ contradictoryEdition: true });
  assert(pending.event?.profile === "candidate");
  assert.equal(pending.event.decision, "warningHold");
  const event = programCandidateReviewEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), pending.event)).event,
  );
  const diagnosticKey = "import-candidate-diagnostic-v1-recipe-" + event.attemptId;
  const queued = () => db.operationalState.findUniqueOrThrow({ where: { key: diagnosticKey } });
  // Release 32210aed only recognizes these namespaces when it selects a pending row to lease.
  const selectedByPredecessor = await db.$queryRaw<{ key: string }[]>`
    SELECT key FROM "OperationalState"
    WHERE key = ${diagnosticKey} AND payload->>'status' = 'pending'
      AND (key LIKE 'import-event-%' OR key LIKE 'import-date-review-v1-%' OR key LIKE 'import-candidate-review-v1-%')
  `;
  assert.deepEqual(selectedByPredecessor, []);
  const queuedBefore = await queued();
  assert.equal((queuedBefore.payload as { status: string }).status, "pending");
  // Other integration cases use this database, so put this fixture first in the real drain order.
  const prioritize = new Date(0);
  await db.operationalState.update({
    where: { key: diagnosticKey },
    data: { updatedAt: prioritize },
  });
  const sends: RecipeDispatchEvent[] = [];
  const rejected = await drainImportEvents(
    databaseOf(db),
    async (message) => {
      sends.push(message);
      throw new Error("Previous receiver rejected the diagnostic envelope");
    },
    1,
  );
  assert.deepEqual(rejected, { delivered: 0, failed: 1 });
  assert.deepEqual(sends, [event]);
  const pendingRetry = (await queued()).payload as { status: string; notBefore: string };
  assert.equal(pendingRetry.status, "pending");
  assert(Date.parse(pendingRetry.notBefore) > Date.now());
  await db.operationalState.update({
    where: { key: diagnosticKey },
    data: {
      payload: { ...pendingRetry, notBefore: prioritize.toISOString() },
      updatedAt: prioritize,
    },
  });
  const accepted: RecipeDispatchEvent[] = [];
  const delivered = await drainImportEvents(
    databaseOf(db),
    async (message) => {
      accepted.push(message);
    },
    1,
  );
  assert.deepEqual(delivered, { delivered: 1, failed: 0 });
  assert.deepEqual(accepted, [event]);
  assert.equal(((await queued()).payload as { status: string }).status, "done");
  assert(
    await db.operationalState.findUnique({ where: { key: "import-dispatch-" + event.eventId } }),
  );

  const pendingCapture = pending.capture.stagedAttempt?.candidate;
  assert(pendingCapture);
  const inspect = { operation: "inspectProgramCandidateEvent" as const, event };
  assert.deepEqual(
    await reviewProgramCandidateHold(databaseOf(db), { ...inspect, actorId: f.admin.id }),
    {
      status: "blocked",
      reason: "eventMismatch",
    },
  );
  assert.deepEqual(
    await verifyDispatchEvent(databaseOf(db), { ...event, generation: event.generation + 1 }),
    {
      ready: false,
      obsolete: true,
    },
  );
  assert.equal(pending.current.consecutiveFailures, 0);
  assert.equal(pending.current.lastError, null);
  assert.equal(
    pending.current.nextRunAt!.getTime() - pending.current.lastSuccessAt!.getTime(),
    cadenceSeconds * 1_000,
  );

  assert.deepEqual(await readiness(event), { ready: true, obsolete: false });
  const anonymous = await postRecipeCommand(inspect, { origin: process.env.APP_URL! });
  assert.equal(anonymous.status, 401);
  const proof = await operatorRequest(inspect);
  assert.equal(proof.status, "ready");
  assert.equal(proof.reason, "noFacts");
  assert.deepEqual(proof.warnings, ["Conflicting official edition notices"]);
  assert.equal(Object.hasOwn(proof, "changes"), false);
  const hold = {
    operation: "holdProgramCandidateEvent",
    event,
    decisionSha256: proof.decisionSha256,
  };
  assert.deepEqual(
    await operatorRequest(
      {
        operation: "approveProgramCandidateEvent",
        event,
        decisionSha256: hold.decisionSha256,
        confirmDateCorrection: true,
      },
      3,
    ),
    { status: "blocked", reason: "eventMismatch" },
  );
  assert.deepEqual(await operatorRequest({ ...hold, decisionSha256: "f".repeat(64) }, 3), {
    status: "blocked",
    reason: "intentMismatch",
  });
  const terminal = await operatorRequest(hold);
  assert.equal(terminal.status, "held");
  assert.equal(terminal.reason, "noFacts");
  assert.deepEqual(await readiness(event), { ready: false, obsolete: true });
  assert.deepEqual(await operatorRequest(hold), terminal);
  assert.deepEqual(await operatorRequest(inspect), terminal);
  assert.deepEqual(await f.state(), pending.current);
  await db.importerRecipeCaptureBody.deleteMany({ where: { runId: event.captureId } });
  assert.deepEqual(await operatorRequest(hold), terminal);

  const repeated = await f.observe({ contradictoryEdition: true });
  assert.deepEqual(repeated.result, { status: "reviewPending" });
  assert.equal(repeated.event, null);
  assert.equal(
    repeated.current.nextRunAt!.getTime() - repeated.current.lastSuccessAt!.getTime(),
    cadenceSeconds * 1_000,
  );
  assert.equal(
    await db.adminAuditEntry.count({
      where: {
        action: programCandidateHoldAction,
        actorId: OPERATOR_ID,
        target: pendingCapture.id,
      },
    }),
    1,
  );

  const confirming = await f.observe();
  assert.deepEqual(confirming.result, { status: "unchanged" });
  const next = await f.observe({ contradictoryEdition: true });
  assert(next.event?.profile === "candidate");
  const nextEvent = programCandidateReviewEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), next.event)).event,
  );
  assert.deepEqual(await readiness(nextEvent), { ready: true, obsolete: false });
  const nextInspect = { ...inspect, event: nextEvent };
  await db.importerRecipeCaptureBody.deleteMany({ where: { runId: nextEvent.captureId } });
  assert.deepEqual(await readiness(nextEvent), { ready: false, obsolete: true });
  assert.equal((await operatorRequest(nextInspect, 3)).reason, "replayUnavailable");

  const unheld = await f.observe({ contradictoryEdition: true });
  assert(unheld.event?.profile === "candidate");
  const stale = programCandidateReviewEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), unheld.event)).event,
  );
  await changeRecipeActivation(databaseOf(db), {
    sourceId: f.source.id,
    actorId: f.admin.id,
    expectedGeneration: stale.generation,
    target: null,
    reason: "Verify a previously queued warning cannot survive an actual selection change",
  });
  assert.deepEqual(await readiness(stale), { ready: false, obsolete: true });
  assert.equal(
    (await operatorRequest({ ...inspect, event: stale }, 3)).reason,
    "attemptNotCurrent",
  );
  assert.deepEqual(
    { lineup: await f.lineup(), context: await f.baseline(), publications: await f.publications() },
    original,
  );
  await assertDatesConfirmedOnce(f, confirming);
});

test("known-date approval binds exact whole-candidate evidence and applies the safe addition once", async (t) => {
  const f = await fixture(t);
  const before = { lineup: await f.lineup(), context: await f.baseline() };
  const range = "08–11.07.2027";
  const observed = await f.observe({ range, lineup: [f.addition.aliases[0], ...f.originalBill] });
  assert.deepEqual(observed.result, { status: "reviewPending" });
  const pending = observed.capture.stagedAttempt?.candidate;
  assert(pending?.reviewState === "PENDING");
  const key = {
    actorId: f.admin.id,
    candidateId: pending.id,
    captureId: observed.capture.id,
    manifestSha256: observed.capture.manifestSha256,
  };
  const inspect = await inspectProgramCandidateReview(databaseOf(db), key);
  assert(inspect.status === "ready", JSON.stringify(inspect));
  assert.equal(inspect.requiresDateCorrection, true);
  assert.equal(inspect.intent.captureId, key.captureId);
  assert.equal(inspect.intent.manifestSha256, key.manifestSha256);
  assert.deepEqual(
    inspect.changes.map(({ field, before, after, reviewRequired }) => ({
      field,
      before,
      after,
      reviewRequired,
    })),
    [
      { field: "startDate", before: startDate, after: "2027-07-08", reviewRequired: true },
      { field: "endDate", before: endDate, after: "2027-07-11", reviewRequired: true },
      { field: "lineup", before: undefined, after: f.addition.name, reviewRequired: false },
    ],
  );
  const dateEvidence = inspect.evidence.filter(({ field }) =>
    ["startDate", "endDate"].includes(field),
  );
  const observedAt = observed.manifest.documents[0].observedAt;
  const excerpt = editionText + " | " + range;
  assert.deepEqual(
    dateEvidence.map(({ field, sourceUrl, observedAt, excerpt, adapter }) => ({
      field,
      sourceUrl,
      observedAt,
      excerpt,
      adapter,
    })),
    [
      { field: "startDate", sourceUrl: f.url, observedAt, excerpt, adapter: "recipe-program" },
      { field: "endDate", sourceUrl: f.url, observedAt, excerpt, adapter: "recipe-program" },
    ],
  );

  const command = {
    actorId: f.admin.id,
    candidateId: pending.id,
    intent: inspect.intent,
    confirmDateCorrection: true,
  };
  assert.deepEqual(
    await approveProgramCandidateReview(databaseOf(db), {
      ...command,
      confirmDateCorrection: false,
    }),
    {
      status: "blocked",
      reason: "dateCorrectionConfirmationRequired",
    },
  );
  const newer = await db.editionProvenance.create({
    data: {
      editionId: f.edition.id,
      field: "startDate",
      url: f.url,
      checkedAt: new Date(Date.parse(observedAt) + 60_000),
      note: "A newer official observation",
    },
  });
  try {
    assert.deepEqual(await approveProgramCandidateReview(databaseOf(db), command), {
      status: "blocked",
      reason: "dateFreshnessStale",
    });
  } finally {
    await db.editionProvenance.delete({ where: { id: newer.id } });
  }
  assert.deepEqual({ lineup: await f.lineup(), context: await f.baseline() }, before);
  assert.deepEqual(await f.publications(), []);

  const receipt = await approveProgramCandidateReview(databaseOf(db), command);
  assert(receipt.status === "approved" && receipt.publicationId, JSON.stringify(receipt));
  const [publication] = await f.publications();
  assert.equal(publication.id, receipt.publicationId);
  assert.equal(publication.sourceId, recipeReviewPublicationKey(pending.id));
  assert.deepEqual([...publication.fields].sort(), ["endDate", "lineup", "startDate"]);
  assert.deepEqual(publication.affectedArtistIds, [f.addition.id]);
  assert.equal(publication.playlistRefresh?.status, "PENDING");
  const notifications = publication.notificationOutbox.map(
    ({ event }) => event as unknown as PublishedNotificationEvent,
  );
  assert.deepEqual(notifications.map(({ type, message }) => [type, message]).sort(), [
    ["ARTIST_ADDED", "artist added: " + f.addition.name],
    ["FESTIVAL_DATE_MOVED", "festival dates moved: 2027-07-08 to 2027-07-11"],
  ]);
  assert(notifications.every(({ payload }) => payload.editionYear === editionYear));
  const provenance = await db.editionProvenance.findMany({
    where: { editionId: f.edition.id, field: { in: ["startDate", "endDate"] } },
    orderBy: { field: "asc" },
    select: { field: true, checkedAt: true, url: true, note: true },
  });
  assert.deepEqual(
    provenance,
    ["endDate", "startDate"].map((field) => ({
      field,
      checkedAt: new Date(observedAt),
      url: f.url,
      note: excerpt,
    })),
  );
  const edition = await db.festivalEdition.findUniqueOrThrow({ where: { id: f.edition.id } });
  assert.equal(edition.startDate?.toISOString().slice(0, 10), "2027-07-08");
  assert.equal(edition.endDate?.toISOString().slice(0, 10), "2027-07-11");
  assert.equal(edition.ticketStatus, "AVAILABLE");
  assert.equal(edition.ticketsUrl, f.ticketsUrl);
  const roster = await f.lineup();
  assert.deepEqual(
    roster.filter(({ artistId }) => artistId !== f.addition.id),
    before.lineup,
  );
  assert.equal(roster.find(({ artistId }) => artistId === f.addition.id)?.position, 2);
  assert.deepEqual(await f.state(), observed.current);
  const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: receipt.auditId } });
  assert.equal(audit.action, programCandidateApprovalAction);
  assert.equal(audit.actorId, f.admin.id);
  assert.equal(audit.target, pending.id);
  const decided = await db.ingestionCandidate.findUniqueOrThrow({ where: { id: pending.id } });
  assert.equal(decided.reviewState, "PUBLISHED");
  assert.equal(decided.reviewActor, f.admin.id);
  assert(decided.reviewedAt);
  const reviewedAt = decided.reviewedAt.toISOString();
  assert.deepEqual(await dropCaptureBodies(db, observed.capture.id), { count: 2 });
  assert.deepEqual(await approveProgramCandidateReview(databaseOf(db), command), receipt);
  assert.deepEqual(await inspectProgramCandidateReview(databaseOf(db), key), {
    ...receipt,
    intent: command.intent,
    reviewedAt,
  });
  assert.deepEqual(await inspectStagedRecipeReview(databaseOf(db), key), {
    ...receipt,
    captureId: key.captureId,
    manifestSha256: key.manifestSha256,
    reviewedAt,
  });
  assert.equal((await f.publications()).length, 1);
});

test("the versioned candidate wake carries one exact protected date-review decision", async (t) => {
  const f = await fixture(t);
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  const observed = await f.observe({ range: "08–11.07.2027" });
  assert.deepEqual(observed.result, { status: "reviewPending" });
  const candidate = observed.capture.stagedAttempt?.candidate;
  assert(candidate?.reviewState === "PENDING" && observed.event?.profile === "candidate");
  const outbox = observed.event;
  const attemptId = observed.lease.pin.attemptId;
  const outboxKey = "import-candidate-review-v1-recipe-" + attemptId;
  const row = await db.operationalState.findUniqueOrThrow({ where: { key: outboxKey } });
  assert.deepEqual(row.payload, { ...outbox, status: "pending", notBefore: outbox.completedAt });
  const legacyRows = await db.$queryRaw<{ key: string }[]>`
    SELECT key FROM "OperationalState"
    WHERE key LIKE 'import-event-%' AND key = ${outboxKey} AND payload->>'status' = 'pending'
  `;
  assert.deepEqual(legacyRows, []);
  const now = new Date();
  assert.deepEqual(
    await prepareRecipeImportEvent(databaseOf(db), outbox, now, {
      outboxKey: "import-event-recipe-" + attemptId,
    }),
    { reason: "contract_mismatch" },
  );
  const prepared = await prepareRecipeImportEvent(databaseOf(db), outbox, now, { outboxKey });
  const event = programCandidateReviewEvent.parse(prepared.event);
  const dispatch = {
    kind: "recipe",
    notice: "review",
    profile: "candidate",
    sourceId: f.source.id,
    editionId: f.edition.id,
    candidateId: candidate.id,
    attemptId,
    generation: observed.lease.pin.generation,
    captureId: observed.capture.id,
    manifestSha256: observed.capture.manifestSha256,
  };
  assert.deepEqual(prepared, {
    event: {
      ...dispatch,
      eventId: fingerprint({ version: 1, ...dispatch, completedAt: outbox.completedAt }),
    },
  });
  const forged = { ...event, eventId: "0".repeat(64) };
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), event), {
    ready: true,
    obsolete: false,
  });
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), forged), {
    ready: false,
    obsolete: true,
  });
  const key = {
    actorId: OPERATOR_ID,
    candidateId: event.candidateId,
    captureId: event.captureId,
    manifestSha256: event.manifestSha256,
  };
  assert.deepEqual(
    await inspectProgramCandidateReview(databaseOf(db), { ...key, actorId: f.admin.id }, event),
    {
      status: "blocked",
      reason: "eventMismatch",
    },
  );
  assert.deepEqual(await inspectProgramCandidateReview(databaseOf(db), key, forged), {
    status: "blocked",
    reason: "eventMismatch",
  });
  const review = await inspectProgramCandidateReview(databaseOf(db), key, event);
  assert(review.status === "ready", JSON.stringify(review));
  assert.deepEqual(review.binding, {
    editionId: f.edition.id,
    editionYear,
    festivalSlug: f.slug,
    revision: observed.lease.pin.revision,
    generation: event.generation,
  });
  assert.deepEqual(review.before, { startDate, endDate });
  assert.deepEqual(review.after, { startDate: "2027-07-08", endDate: "2027-07-11" });
  assert.equal(review.requiresDateCorrection, true);
  assert.deepEqual(
    review.evidence
      .filter(({ field }) => ["startDate", "endDate"].includes(field))
      .map(({ excerpt }) => excerpt),
    [editionText + " | 08–11.07.2027", editionText + " | 08–11.07.2027"],
  );
  const command = {
    actorId: OPERATOR_ID,
    candidateId: event.candidateId,
    intent: review.intent,
    confirmDateCorrection: true,
    event,
  };
  assert.deepEqual(
    await approveProgramCandidateReview(databaseOf(db), { ...command, actorId: f.admin.id }),
    {
      status: "blocked",
      reason: "eventMismatch",
    },
  );
  assert.deepEqual(
    await approveProgramCandidateReview(databaseOf(db), { ...command, event: forged }),
    {
      status: "blocked",
      reason: "eventMismatch",
    },
  );
  assert.deepEqual(
    await approveProgramCandidateReview(databaseOf(db), {
      ...command,
      confirmDateCorrection: false,
    }),
    {
      status: "blocked",
      reason: "dateCorrectionConfirmationRequired",
    },
  );
  assert.deepEqual(await f.publications(), []);

  // Give this fixture the first outbox slot on a database shared with other synthetic suites.
  await db.operationalState.update({ where: { key: outboxKey }, data: { updatedAt: new Date(0) } });
  const sent: RecipeDispatchEvent[] = [];
  assert.deepEqual(
    await drainImportEvents(
      databaseOf(db),
      async (outgoing) => {
        sent.push(outgoing);
      },
      1,
    ),
    {
      delivered: 1,
      failed: 0,
    },
  );
  assert.deepEqual(sent, [event]);
  const receipt = await approveProgramCandidateReview(databaseOf(db), command);
  assert(receipt.status === "approved" && receipt.publicationId);
  assert.equal(receipt.decisionSource, "candidateEvent");
  const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: receipt.auditId } });
  assert.equal(audit.actorId, OPERATOR_ID);
  assert.equal((audit.metadata as { eventId: string }).eventId, event.eventId);
  assert.deepEqual(await approveProgramCandidateReview(databaseOf(db), command), receipt);
  const terminal = await inspectProgramCandidateReview(databaseOf(db), key, event);
  assert(terminal.status === "approved" && terminal.decisionSource === "candidateEvent");
  assert.equal(terminal.auditId, receipt.auditId);
  assert.equal(terminal.publicationId, receipt.publicationId);
  assert.deepEqual(terminal.intent, command.intent);
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), event), {
    ready: false,
    obsolete: true,
  });
  assert.equal((await f.publications()).length, 1);
});

test("failed official evidence uses the native parser failure and leaves the catalogue intact", async (t) => {
  const f = await fixture(t);
  const healthy = await f.observe();
  assert.deepEqual(healthy.result, { status: "unchanged" });
  const before = { lineup: await f.lineup(), context: await f.baseline() };
  const failed = await f.observe({ hiddenDate: true });
  assert.deepEqual(failed.result, { status: "failed", reason: "parser_error" });
  assert.deepEqual(failed.manifest.programResult?.outcome, {
    status: "failed",
    reason: "programCandidateEvidenceUnproven",
  });
  assert.equal(failed.capture.stagedAttempt, null);
  assert.equal(failed.current.reviewPinId, null);
  assert.equal(failed.current.consecutiveFailures, 1);
  assert.equal(failed.current.lastError, "parser_error");
  assert.deepEqual(failed.current.lastSuccessAt, healthy.current.lastSuccessAt);
  assert.equal(
    failed.current.nextRunAt!.getTime() - failed.current.lastAttemptAt!.getTime(),
    3_600_000,
  );
  assert(failed.event?.profile === "program-repair");
  const audit = await readProgramFailureAudit(databaseOf(db), {
    sourceId: f.source.id,
    failureAuditId: failed.event.failureAuditId,
  });
  assert.equal(audit?.captureId, failed.capture.id);
  assert.equal(audit?.attemptPinId, failed.lease.pin.attemptId);
  assert.equal(audit?.reason, "programCandidateEvidenceUnproven");
  assert.deepEqual(await f.publications(), []);
  assert.deepEqual({ lineup: await f.lineup(), context: await f.baseline() }, before);
});

test("the protected repair replays both sealed whole candidates and preserves the ordinary retry", async (t) => {
  const f = await fixture(t, "/official-entry/");
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  const older = await f.observe();
  assert.deepEqual(older.result, { status: "unchanged" });
  const dateChange = { range: "08–11.07.2027" };
  const healthy = await f.observe(dateChange);
  assert.deepEqual(healthy.result, { status: "reviewPending" });
  assert.equal(
    healthy.capture.expiresAt.getTime() - Date.parse(healthy.manifest.documents[0].observedAt),
    MAX_VERIFIED_PROGRAM_CAPTURE_RETENTION_MS,
  );
  const correctionCandidate = healthy.capture.stagedAttempt?.candidate;
  assert(correctionCandidate);
  const correctionKey = {
    actorId: f.admin.id,
    candidateId: correctionCandidate.id,
    captureId: healthy.capture.id,
    manifestSha256: healthy.capture.manifestSha256,
  };
  const correction = await inspectProgramCandidateReview(databaseOf(db), correctionKey);
  assert(correction.status === "ready");
  const correctionReceipt = await approveProgramCandidateReview(databaseOf(db), {
    ...correctionKey,
    intent: correction.intent,
    confirmDateCorrection: true,
  });
  assert(correctionReceipt.status === "approved");
  const canonical = { lineup: await f.lineup(), context: await f.baseline() };
  const publications = await f.publications();
  assert.equal(publications.length, 1);
  const original = await readActiveStoredRecipe(databaseOf(db), f.source.id, "preview");
  assert(original);
  const movedMarkup = { ...dateChange, movedDateLocator: true };
  const failed = await f.observe(movedMarkup);
  assert.deepEqual(failed.result, { status: "failed", reason: "parser_error" });
  assert.deepEqual(failed.manifest.programResult?.outcome, {
    status: "failed",
    reason: "programCandidateEvidenceUnproven",
  });
  assert(failed.event?.profile === "program-repair");
  const event = programRepairEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), failed.event)).event,
  );
  const inspect = { operation: "inspectProgramRepairEvent" as const, actorId: OPERATOR_ID, event };
  await assert.rejects(
    reviewProgramRepairEvent(databaseOf(db), { ...inspect, actorId: f.admin.id }),
    /require the operator/,
  );
  const ready = await reviewProgramRepairEvent(databaseOf(db), inspect);
  assert(ready.status === "ready", JSON.stringify(ready));
  assert.equal(ready.revision, original.revision);
  assert.equal(ready.generation, original.generation);
  assert.equal(ready.program.sha256, original.programSha256);
  assert.equal(ready.healthy.sha256, healthy.manifest.documents[0].sha256);
  assert.equal(ready.failed.sha256, failed.manifest.documents[0].sha256);
  const boundCase = await readProgramRepairCase(databaseOf(db), {
    actorId: OPERATOR_ID,
    sourceId: f.source.id,
    caseId: ready.caseId,
  });
  assert(boundCase.status === "ready");
  assert.equal(boundCase.healthy.captureId, healthy.capture.id);
  assert.equal(boundCase.healthy.manifestSha256, healthy.capture.manifestSha256);
  assert.equal(boundCase.healthy.dateApprovalAuditId, correctionReceipt.auditId);
  assert.equal(boundCase.failed.captureId, failed.capture.id);
  assert.equal(boundCase.failed.manifestSha256, failed.capture.manifestSha256);
  assert.equal(boundCase.retryAt, failed.current.nextRunAt?.toISOString());
  assert.equal(
    ready.failed.text,
    ready.healthy.text.replace('class="interval"', 'class="edition-dates"'),
  );
  const source = ready.program.text.replace(
    'const intervalSelector = ".interval";',
    'const intervalSelector = html(".interval").length ? ".interval" : ".edition-dates";',
  );
  assert.notEqual(source, ready.program.text);
  const healthyControl = programCaptureInput(original.binding, [
    {
      url: f.url,
      format: "html",
      observedAt: healthy.manifest.documents[0].observedAt,
      body: ready.healthy.text,
    },
  ]);
  const originalControl = await runRecipeProgram(ready.program.text, healthyControl);
  assert(originalControl.status === "parsed");
  assert.deepEqual(await runRecipeProgram(source, healthyControl), originalControl);

  const apply = {
    operation: "applyProgramRepairEvent" as const,
    actorId: OPERATOR_ID,
    event,
    caseId: ready.caseId,
    source,
  };
  const receipt = await reviewProgramRepairEvent(databaseOf(db), apply);
  assert(receipt.status === "applied", JSON.stringify(receipt));
  assert.equal(receipt.eventId, event.eventId);
  assert.equal(receipt.caseId, ready.caseId);
  assert.equal(receipt.revision, original.revision + 1);
  assert.equal(receipt.generation, original.generation + 1);
  assert.equal(receipt.programSha256, sha256Text(source));
  assert.deepEqual(await reviewProgramRepairEvent(databaseOf(db), apply), receipt);
  const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: receipt.auditId } });
  assert.equal(audit.action, recipeSelectionAction);
  assert.equal(audit.actorId, OPERATOR_ID);
  assert.equal(audit.resourceKey, f.source.id);
  const active = await readActiveStoredRecipe(databaseOf(db), f.source.id, "preview");
  assert(active);
  assert.equal(active.revision, receipt.revision);
  assert.equal(active.generation, receipt.generation);
  assert.equal(active.recipe.source, source);
  assert.deepEqual(active.programAuthority, original.programAuthority);
  const { legacyReviewAfter: _after, ...afterRepair } = await f.state();
  const { legacyReviewAfter: _before, ...beforeRepair } = failed.current;
  assert.deepEqual(afterRepair, beforeRepair);
  assert.deepEqual({ lineup: await f.lineup(), context: await f.baseline() }, canonical);
  assert.deepEqual(await f.publications(), publications);

  const attempt = {
    sourceId: f.source.id,
    editionId: f.edition.id,
    owner: randomUUID(),
    ttlMs: 120_000,
  };
  assert(failed.current.nextRunAt && failed.current.nextRunAt > new Date());
  assert.equal(await claimRecipeSourceLease(databaseOf(db), attempt), null);
  // Move only the disposable fixture's clock slot into reach. The repair itself retained the original deadline.
  const nowDue = new Date();
  await db.festivalSource.update({ where: { id: f.source.id }, data: { nextRunAt: nowDue } });
  const claim = await claimNextDueSource(databaseOf(db), {
    owner: attempt.owner,
    ttlMs: attempt.ttlMs,
    now: nowDue,
  });
  assert(claim?.kind === "recipe" && claim.pin.sourceId === f.source.id);
  assert.equal(claim.pin.revision, receipt.revision);
  assert.equal(claim.pin.generation, receipt.generation);
  const accepted = await f.observe(movedMarkup, claim);
  assert.deepEqual(accepted.result, { status: "unchanged" });
  assert.deepEqual(accepted.manifest.programResult?.outcome, {
    status: "candidate",
    diagnostic: false,
  });
  assert.equal(accepted.manifest.programSha256, receipt.programSha256);
  assert.equal(accepted.capture.stagedAttempt?.status, "UNCHANGED");
  assert.equal(accepted.current.consecutiveFailures, 0);
  assert.equal(accepted.current.lastError, null);
  assert.equal(
    accepted.current.nextRunAt!.getTime() - accepted.current.lastSuccessAt!.getTime(),
    cadenceSeconds * 1_000,
  );
  assert.equal(accepted.event, null);
  assert.deepEqual(await reviewProgramRepairEvent(databaseOf(db), apply), receipt);
  assert.deepEqual({ lineup: await f.lineup(), context: await f.baseline() }, canonical);
  assert.deepEqual(await f.publications(), publications);
});

test("a verified warning with no diffs remains an exact protected program repair control", async (t) => {
  const f = await fixture(t);
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  const baseline = await f.baseline();
  const healthy = await f.observe({ warningOnly: true });
  assert.deepEqual(healthy.result, { status: "reviewPending" });
  assert.equal(healthy.capture.stagedAttempt?.status, "REVIEW");
  const candidate = healthy.capture.stagedAttempt?.candidate;
  assert(candidate);
  assert.deepEqual(candidate.diffs, []);
  assert.equal(candidate.reviewState, "PENDING");
  assert.equal(healthy.event, null);
  assert.equal(healthy.current.reviewPinId, healthy.lease.pin.attemptId);
  const diagnostic = await f.observe({ contradictoryEdition: true });
  assert.deepEqual(diagnostic.result, { status: "reviewPending" });
  assert(diagnostic.event?.profile === "candidate");
  const diagnosticAttempt = diagnostic.capture.stagedAttempt;
  const diagnosticCandidate = diagnosticAttempt?.candidate;
  assert(diagnosticCandidate);
  await db.importerRecipeCaptureBody.deleteMany({ where: { runId: diagnostic.capture.id } });

  const subsequentDiagnostic = await f.observe({ contradictoryEdition: true });
  const newestDiagnostic = subsequentDiagnostic.capture.stagedAttempt?.candidate;
  assert(newestDiagnostic);
  assert.equal(
    diagnostic.current.nextRunAt!.getTime() - diagnostic.current.lastSuccessAt!.getTime(),
    cadenceSeconds * 1_000,
  );
  const failed = await f.observe({ warningOnly: true, movedDateLocator: true });
  assert.deepEqual(failed.result, { status: "failed", reason: "parser_error" });
  assert(failed.event?.profile === "program-repair");
  const event = programRepairEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), failed.event)).event,
  );
  const inspect = { operation: "inspectProgramRepairEvent" as const, actorId: OPERATOR_ID, event };
  const diagnosticWhere = { id: newestDiagnostic.id };
  await db.ingestionCandidate.update({
    where: diagnosticWhere,
    data: { normalized: { changedBeforeRepair: true } },
  });
  assert.deepEqual(await reviewProgramRepairEvent(databaseOf(db), inspect), {
    status: "blocked",
    reason: "healthyCaptureUnavailable",
  });
  await db.ingestionCandidate.update({
    where: diagnosticWhere,
    data: { normalized: JSON.parse(JSON.stringify(newestDiagnostic.normalized)) },
  });
  const where = { id: candidate.id };
  await db.ingestionCandidate.update({ where, data: { warnings: ["Different warning"] } });
  assert.deepEqual(await reviewProgramRepairEvent(databaseOf(db), inspect), {
    status: "blocked",
    reason: "healthyCaptureUnavailable",
  });
  await db.ingestionCandidate.update({
    where,
    data: { warnings: ["Lineup poster has no performer text"] },
  });
  const ready = await reviewProgramRepairEvent(databaseOf(db), inspect);
  assert(ready.status === "ready", JSON.stringify(ready));
  const bound = await readProgramRepairCase(databaseOf(db), {
    actorId: OPERATOR_ID,
    sourceId: f.source.id,
    caseId: ready.caseId,
  });
  assert(bound.status === "ready");
  assert.equal(bound.healthy.captureId, healthy.capture.id);
  assert.equal(bound.healthy.manifestSha256, healthy.capture.manifestSha256);
  const source = ready.program.text.replace(
    'const intervalSelector = ".interval";',
    'const intervalSelector = html(".interval").length ? ".interval" : ".edition-dates";',
  );
  const apply = {
    operation: "applyProgramRepairEvent" as const,
    actorId: OPERATOR_ID,
    event,
    caseId: ready.caseId,
    source,
  };
  const accepted = await reviewProgramRepairEvent(databaseOf(db), apply);
  assert(accepted.status === "applied", JSON.stringify(accepted));
  assert.deepEqual(await reviewProgramRepairEvent(databaseOf(db), apply), accepted);
  assert.equal((await f.state()).nextRunAt?.toISOString(), failed.current.nextRunAt?.toISOString());
  assert.equal((await db.ingestionCandidate.findUniqueOrThrow({ where })).reviewState, "PENDING");
  assert.deepEqual(await f.publications(), []);
  assert.deepEqual(await f.baseline(), baseline);
});

for (const mode of ["siblings", "selected", "localized"]) {
  test(
    "optional HTML " + mode + " binds the current worker, missing roles, repair and replay",
    async (t) => {
      const f = await fixture(t);
      const origin = new URL(f.url).origin;
      const url = origin + "/optional/";
      const localized = mode === "localized";
      const selected = mode === "selected";
      const entryUrl = localized ? origin + "/locale/" : url;
      const news = "/news/2027-release/";
      const article = selected
        ? {
            kind: "selectedLink",
            role: "article",
            selector: "a",
            pathPrefix: "/news/",
            discovery: `function parse({documents:[entry]}){
        const path=cheerio.load(entry.body)("a.current").attr("href");
        return {path:path||null};
      }`,
          }
        : {
            kind: "firstEditionLink",
            role: "article",
            selector: "a",
            scope: { selector: "section", heading: "h2", text: "News" },
            pathPrefixes: ["/news/{year}-"],
          };
      const stock = { kind: "pinnedLink", role: "stock", targetPath: "/tickets", selector: "a" };
      const binding = recipeBinding.parse({
        ...f.binding,
        entryPath: "/optional/",
        documentPaths: mode === "siblings" ? ["/optional/", "/tickets"] : ["/optional/"],
        ...(localized && { entryFetchPath: "/locale/" }),
        linkedHtml: { children: localized ? [stock] : selected ? [article] : [article, stock] },
      });
      const source = await db.festivalSource.create({
        data: {
          festivalId: f.edition.festivalId,
          festivalSlug: f.slug,
          editionId: f.edition.id,
          editionYear,
          url,
          strategies: f.source.strategies,
          parserKey: f.source.parserKey,
          refreshPolicy: "daily",
          cadenceSeconds,
          enabled: true,
          nextRunAt: new Date(0),
          configurationBackfilledAt: new Date(),
        },
      });
      const where = { id: source.id };
      const scope = { sourceId: source.id, actorId: f.admin.id, editionId: f.edition.id };
      await db.user.upsert({
        where: { id: OPERATOR_ID },
        create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
        update: { email: OPERATOR_EMAIL, role: "ADMIN" },
      });
      t.after(async () => {
        await db.importerRecipeCaptureBody.deleteMany({ where: { run: { sourceId: source.id } } });
        await db.festivalSource.update({ where, data: { enabled: false } });
      });
      const recipe = {
        ...f.recipe,
        source: `function parse({editionYear,documents}){
        const [entry]=documents, end=documents.find(d=>d.stepId==="article");
        const stock=documents.find(d=>d.stepId==="stock");
        if(entry.body.includes("changed"))throw new Error("Old layout");
        const facts={startDate:entry.body.slice(0,10)};
        if(end) facts.endDate=end.body;
        if(stock?.body.startsWith("<a "))facts.ticketsUrl=new URL("/other",stock.url).href;
        else if(stock) Object.assign(facts,{ticketsUrl:stock.url,ticketStatus:stock.body});
        return {candidate:{
          festivalSlug:${JSON.stringify(f.slug)},schemaVersion:1,sourceUrl:entry.url,fetchedAt:entry.observedAt,
          ...facts,warnings:[],observedEditionYears:[editionYear],
          evidence:Object.keys(facts).map(field=>({
            field,sourceUrl:field==="startDate"?entry.url:field==="endDate"?end.url:stock.url,
            observedAt:entry.observedAt,
          })),
        }};
      }`,
        verification: `function parse({editionYear,documents}){
        const [entry]=documents;
        const claims=[{field:"startDate",value:entry.body.split("<")[0],role:"entry",excerpt:"Current dates"}];
        const optionalHtml=${JSON.stringify(binding.linkedHtml!.children.map(({ role }) => role))}.map(role=>{
          const item=documents.find(doc=>doc.stepId===role);
          if(!item) {
            if(entry.body.includes(role==="article"?'href="/news/':'href="/tickets"'))throw Error("Missing");
            return {role,outcome:"absent"};
          }
          if(!entry.body.includes('href="'+item.url.slice(new URL(entry.url).origin.length)+'"'))throw Error("Link");
          if(role==="article") claims.push({field:"endDate",value:item.body,role,excerpt:"End of event"});
          else if(item.body.startsWith("<a ")){
            const href=cheerio.load(item.body)("a").attr("href");
            claims.push({field:"ticketsUrl",value:new URL(href,item.url).href,role,excerpt:"Ticket information"});
          }
          else claims.push({field:"ticketsUrl",value:item.url,role,excerpt:"Official pass"},
            {field:"ticketStatus",value:item.body,role,excerpt:"Ordinary admission"});
          return {role,outcome:"approved",url:item.url};
        });
        return {status:"confirmed",editionYear,requiredFields:["startDate"],warnings:[],optionalHtml,
          documents:documents.map(doc=>({role:doc.stepId,url:doc.url,observedAt:doc.observedAt})),
          claims,editionInterval:{startDate:"2027-07-07",endDate:"2027-07-10"},
          ...(claims.some(({field})=>field==="ticketsUrl")&&{
            ordinaryAdmission:claims.some(({field})=>field==="ticketStatus")
          }),
        };
      }`,
      };
      const stored = await registerRecipeDraft(databaseOf(db), scope, binding, recipe);
      assert("auditId" in stored);
      const { sourceSha256, pairSha256, verificationSha256 } = recipeSourceAuthorityKey(
        source,
        1,
        validateStoredRecipeDraft(binding, recipe, 1),
      );
      const authority = await recordRecipeSourceAuthority(databaseOf(db), {
        ...scope,
        revision: 1,
        review: {
          version: 1,
          sourceSha256,
          pairSha256,
          verificationSha256,
          legacyCommitSha: "1".repeat(40),
          inventoryEvidenceSha256: "2".repeat(64),
          transport: "composedDocuments",
          fields: [
            "startDate",
            ...(localized ? [] : ["endDate"]),
            ...(selected ? [] : ["ordinaryAdmission"]),
          ],
          effects: ["publication", "manualReview", "otherNotifications", "dateMovedNotification"],
        },
      });
      const calls: string[] = [];
      let include = true;
      let changed = false;
      let status = "available";
      const request = async (target: string) => {
        calls.push(target);
        assert([entryUrl, f.ticketsUrl, origin + news].includes(target));
        const body =
          target === entryUrl
            ? startDate +
              "<main><section><h2>News</h2>" +
              (include && !localized ? '<a class="current" href="' + news + '">Notice</a>' : "") +
              "</section>" +
              (include && !selected ? '<a href="/tickets">Tickets</a>' : "") +
              (changed ? "changed" : "") +
              "</main>"
            : target === f.ticketsUrl
              ? status
              : endDate;
        return new Response(body, { headers: { "content-type": "text/html" } });
      };
      const { captures, acquisition } = await createProgramAcquirer(
        request,
        createLocalRecipeOriginBudget(Date.now),
      )(binding);
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      const chooser = selected ? await proveProgramHtmlChainCaptures(binding, captures) : undefined;
      const sealed = prepareProgramCaptureSet(
        binding,
        recipe,
        captures,
        expiresAt,
        acquisition,
        undefined,
        chooser,
      );
      const result = await runRecipeProgram(
        recipe.source,
        programCaptureInput(binding, captures, chooser),
      );
      assert(result.status === "parsed");
      const documentRoles = {
        startDate: "entry",
        ...(!localized && { endDate: "article" }),
        ...(!selected && { ticketsUrl: "stock", ticketStatus: "stock" }),
      };
      const programEvidence = programSelectionEvidence.parse({
        version: 1,
        profile: "candidate",
        registrationAuditId: stored.auditId,
        authorityAuditId: authority.id,
        allowedFields: Object.keys(documentRoles),
        acquisition,
        expiresAt,
        programSha256: sealed.manifest.programSha256,
        evidenceAuthority: {
          storedVerification: {
            sha256: verificationSha256,
            documentRoles,
            completeCandidate: { requiredFields: ["startDate"], optionalHtml: true },
          },
        },
        manifestSha256: sealed.sha256,
        baselineSha256: jsonDigest(await f.baseline()),
        outputSha256: jsonDigest(result.value),
      });
      const target = { revision: 1, captures, programEvidence };
      const select = {
        ...scope,
        expectedGeneration: 0,
        reason: "Verify optional linked HTML roles",
        target,
      };
      await assert.rejects(
        changeRecipeActivation(databaseOf(db), {
          ...select,
          target: { ...target, captures: captures.slice(0, 1) },
        }),
      );
      await changeRecipeActivation(databaseOf(db), select);
      assert(await readActiveStoredRecipe(databaseOf(db), source.id, "preview"));
      async function observe() {
        calls.length = 0;
        await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
        const lease = await claimRecipeSourceLease(databaseOf(db), {
          ...scope,
          owner: randomUUID(),
          ttlMs: 120_000,
        });
        assert(lease);
        const result = await executeDueRecipe(
          databaseOf(db),
          lease,
          { trigger: "SCHEDULE", sourceCommit },
          () => request,
        );
        return { result, event: await readRecipeImportEvent(databaseOf(db), lease.pin.attemptId) };
      }
      include = false;
      assert.deepEqual((await observe()).result, { status: "unchanged" });
      assert.deepEqual(calls, [entryUrl]);
      include = true;
      changed = true;
      const failure = await observe();
      assert(failure.event?.profile === "program-repair");
      const event = programRepairEvent.parse(
        (await prepareRecipeImportEvent(databaseOf(db), failure.event)).event,
      );
      const ready = await reviewProgramRepairEvent(databaseOf(db), {
        operation: "inspectProgramRepairEvent",
        actorId: OPERATOR_ID,
        event,
      });
      assert("caseId" in ready);
      const current = await readProgramRepairCase(databaseOf(db), {
        actorId: OPERATOR_ID,
        sourceId: source.id,
        caseId: ready.caseId,
      });
      assert(current.status === "ready");
      assert(current.healthy.extraDocuments?.every((item) => "absent" in item));
      assert(current.failed.extraDocuments?.every((item) => "sha256" in item));
      const fix = {
        operation: "applyProgramRepairEvent" as const,
        actorId: OPERATOR_ID,
        event,
        caseId: ready.caseId,
        source: recipe.source.replace('entry.body.includes("changed")', "false"),
      };
      const applied = await reviewProgramRepairEvent(databaseOf(db), fix);
      assert.equal(applied.status, "applied", JSON.stringify(applied));
      assert.deepEqual(await reviewProgramRepairEvent(databaseOf(db), fix), applied);
      const again = await observe();
      assert.deepEqual(again.result, { status: "unchanged" });
      if (!selected) {
        status = "sold_out";
        await observe();
        const publications = await f.publications();
        assert.equal(publications.length, 1);
        assert.deepEqual(publications[0].fields, ["ticketStatus"]);
        assert.equal(publications[0].playlistRefresh, null);
        assert.deepEqual((await observe()).result, { status: "unchanged" });
        if (localized) {
          status = '<a href="/other">Ticket information</a>';
          const held = await observe();
          assert(held.event?.profile === "candidate");
          assert.equal(held.event.decision, "completeCandidateHold");
          assert.equal((await f.publications()).length, 1);
        }
      }
    },
  );
}

for (const mode of ["follow rule", "fetch URL", "canonical path"]) {
  const follow = mode === "follow rule";
  const canonical = mode === "canonical path";
  test("registered " + mode + " binds selection, scheduled evidence and replay", async (t) => {
    const f = await fixture(t);
    const origin = new URL(f.url).origin;
    const url = origin + "/public/";
    const article = "/news/2027-release2";
    const followLinkPattern = "^/news/2027-release\\d+/?$";
    const fetchUrl = origin + "/official/";
    const transport = follow ? { followLinkPattern } : { fetchUrl: canonical ? null : fetchUrl };
    const changed = follow
      ? { followLinkPattern: "^/news/2027-release2/?$" }
      : { fetchUrl: fetchUrl + "new/" };
    const source = await db.festivalSource.create({
      data: {
        festivalId: f.edition.festivalId,
        festivalSlug: f.slug,
        editionId: f.edition.id,
        editionYear,
        url,
        ...transport,
        strategies: f.source.strategies,
        parserKey: f.source.parserKey,
        refreshPolicy: "daily",
        cadenceSeconds,
        enabled: true,
        nextRunAt: new Date(0),
        configurationBackfilledAt: new Date(),
      },
    });
    const where = { id: source.id };
    const key = { sourceId: source.id, actorId: f.admin.id, editionId: f.edition.id };
    t.after(async () => {
      await db.importerRecipeCaptureBody.deleteMany({ where: { run: { sourceId: source.id } } });
      await db.festivalSource.update({ where, data: { enabled: false } });
    });
    const binding = recipeBinding.parse({
      ...f.binding,
      entryPath: "/public/",
      documentPaths: ["/public/"],
      ...(follow
        ? { linkedHtml: { children: [{ kind: "followLink", role: "article", followLinkPattern }] } }
        : { ...(!canonical && { registeredFetchUrl: true }), entryFetchPath: "/official/" }),
    });
    const recipe = {
      ...f.recipe,
      source: `function parse({editionYear,documents}){
        const [entry]=documents, date=documents[documents.length - 1].body.split("/");
        return {candidate:{
          festivalSlug:${JSON.stringify(f.slug)},schemaVersion:1,sourceUrl:entry.url,fetchedAt:entry.observedAt,
          startDate:date[0],endDate:date[1],warnings:[],observedEditionYears:[editionYear],
          evidence:["startDate","endDate"].map(field=>({field,sourceUrl:entry.url,observedAt:entry.observedAt})),
        }};
      }`,
      verification: `function parse({editionYear,documents}){
        const doc=documents[documents.length - 1], dates=doc.body.trim().split("/");
        return {status:"confirmed",editionYear,
          ${canonical ? 'warnings:[],requiredFields:["startDate"],' : ""}
          documents:documents.map(doc=>({role:doc.stepId,url:doc.url,observedAt:doc.observedAt})),
          claims:["startDate","endDate"].map((field,index)=>({
            field,value:dates[index],excerpt:doc.body,role:doc.stepId,
          })),
        };
      }`,
    };
    const registered = await registerRecipeDraft(databaseOf(db), key, binding, recipe);
    assert("auditId" in registered);
    const draft = validateStoredRecipeDraft(binding, recipe);
    const scope = { ...draft, editionId: f.edition.id };
    const { sourceSha256, pairSha256, verificationSha256 } = recipeSourceAuthorityKey(
      source,
      1,
      draft,
    );
    const { id: authorityAuditId } = await recordRecipeSourceAuthority(databaseOf(db), {
      ...key,
      revision: 1,
      review: {
        version: 1,
        sourceSha256,
        pairSha256,
        verificationSha256,
        legacyCommitSha: "1".repeat(40),
        inventoryEvidenceSha256: "2".repeat(64),
        transport: follow ? "composedDocuments" : "directEntry",
        fields: ["startDate", "endDate"],
        effects: ["manualReview"],
      },
    });
    const requests: string[] = [];
    let path = article;
    const request = async (target: string) => {
      requests.push(target);
      assert([url, origin + path, fetchUrl].includes(target));
      const body =
        target === url
          ? '<a href="' + path + '">Notice</a>'
          : (path.endsWith("4") ? " " : "") + startDate + "/" + endDate;
      return new Response(body, { headers: { "content-type": "text/html" } });
    };
    const acquire = createProgramAcquirer(request, createLocalRecipeOriginBudget(Date.now));
    const { captures, acquisition } = await acquire(binding);
    assert.deepEqual(requests, follow ? [url, origin + article] : [fetchUrl]);
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const sealed = prepareProgramCaptureSet(binding, recipe, captures, expiresAt, acquisition);
    const result = await runRecipeProgram(recipe.source, programCaptureInput(binding, captures));
    assert(result.status === "parsed");
    const role = follow ? "article" : "entry";
    const programEvidence = programSelectionEvidence.parse({
      version: 1,
      profile: "candidate",
      registrationAuditId: registered.auditId,
      authorityAuditId,
      allowedFields: ["startDate", "endDate"],
      evidenceAuthority: {
        storedVerification: {
          sha256: verificationSha256,
          reviewOnly: true,
          ...(canonical && { completeCandidate: { requiredFields: ["startDate"] } }),
          documentRoles: { startDate: role, endDate: role },
        },
      },
      acquisition,
      expiresAt,
      programSha256: draft.programSha256,
      manifestSha256: sealed.sha256,
      baselineSha256: jsonDigest(await f.baseline()),
      outputSha256: jsonDigest(result.value),
    });
    const select = () =>
      changeRecipeActivation(databaseOf(db), {
        ...key,
        expectedGeneration: 0,
        reason: "Verify registered transport",
        target: { revision: 1, captures, programEvidence },
      });
    await db.festivalSource.update({ where, data: changed });
    assert.equal(await readProgramSelectionSource(databaseOf(db), source.id, scope), null);
    await assert.rejects(select, /approved current source/);
    await db.festivalSource.update({ where, data: transport });
    if (canonical) {
      const stale = acquisition.map((receipt) => ({
        ...receipt,
        requestedUrl: url,
        finalUrl: url,
      }));
      await assert.rejects(
        changeRecipeActivation(databaseOf(db), {
          ...key,
          expectedGeneration: 0,
          reason: "Reject an unbound fetch receipt",
          target: {
            revision: 1,
            captures,
            programEvidence: programSelectionEvidence.parse({
              ...programEvidence,
              acquisition: stale,
            }),
          },
        }),
        /transport|manifest/,
      );
    }
    await select();
    assert(await readActiveStoredRecipe(databaseOf(db), source.id, "preview"));
    requests.length = 0;
    path = "/news/2027-release3";
    await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
    const lease = await claimRecipeSourceLease(databaseOf(db), {
      ...key,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(lease);
    const scheduled = await executeDueRecipe(
      databaseOf(db),
      lease,
      { trigger: "SCHEDULE", sourceCommit },
      () => request,
    );
    assert.deepEqual(scheduled, { status: "unchanged" });
    assert.deepEqual(requests, follow ? [url, origin + path] : [fetchUrl]);
    const run = await db.importerRecipeCaptureRun.findUniqueOrThrow({
      where: { pinId: lease.pin.attemptId },
      include: { stagedAttempt: { include: { candidate: { include: { evidence: true } } } } },
    });
    const manifest = readSealedRecipeManifest(run.manifest, run.manifestSha256);
    assert(manifest?.version === 3);
    const page = manifest.documents.at(-1)!;
    const evidence = run.stagedAttempt?.candidate?.evidence;
    assert.equal(run.stagedAttempt?.requestedUrl, url);
    assert(evidence?.length === 2);
    for (const proof of evidence) {
      assert.equal(proof.sourceUrl, follow ? origin + path : fetchUrl);
      assert.equal(proof.contentHash, page.sha256);
      assert.equal(proof.observedAt.toISOString(), page.observedAt);
    }
    if (follow) {
      await db.user.upsert({
        where: { id: OPERATOR_ID },
        create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
        update: { role: "ADMIN" },
      });
      path = "/news/2027-release4";
      await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
      const retry = await claimRecipeSourceLease(databaseOf(db), {
        ...key,
        owner: randomUUID(),
        ttlMs: 120_000,
      });
      assert(retry);
      const fault = await executeDueRecipe(
        databaseOf(db),
        retry,
        { trigger: "SCHEDULE", sourceCommit },
        () => request,
      );
      assert.deepEqual(fault, { status: "failed", reason: "parser_error" });
      const notice = await readRecipeImportEvent(databaseOf(db), retry.pin.attemptId);
      assert(notice?.profile === "program-repair");
      const event = programRepairEvent.parse(
        (await prepareRecipeImportEvent(databaseOf(db), notice)).event,
      );
      const context = { event, actorId: OPERATOR_ID };
      const repair = await reviewProgramRepairEvent(databaseOf(db), {
        ...context,
        operation: "inspectProgramRepairEvent",
      });
      assert(repair.status === "readyFollow", JSON.stringify(repair));
      assert.equal(repair.followLinkPattern, followLinkPattern);
      assert.equal(repair.healthy.requiredHtml?.url, page.url);
      assert.equal(repair.failed.requiredHtml?.url, origin + path);
      const apply = {
        ...context,
        operation: "applyProgramRepairEvent" as const,
        caseId: repair.caseId,
        source: repair.program.text.replace(".body.split", ".body.trim().split"),
      };
      const receipt = await reviewProgramRepairEvent(databaseOf(db), apply);
      assert.equal(receipt.status, "applied", JSON.stringify(receipt));
      assert.deepEqual(await reviewProgramRepairEvent(databaseOf(db), apply), receipt);
      const active = await readActiveStoredRecipe(databaseOf(db), source.id, "preview");
      assert.equal(active?.revision, 2);
      assert.deepEqual(active?.binding, binding);
    }
    await db.festivalSource.update({ where, data: changed });
    await assert.rejects(
      readActiveStoredRecipe(databaseOf(db), source.id, "preview"),
      /approved current source/,
    );
    const replay = await databaseOf(db).transaction((tx) =>
      readProgramCaptureEvidence(tx, { id: run.id, actorId: f.admin.id }, new Date().toISOString()),
    );
    assert.equal(replay.status, "verified");
    assert.deepEqual(await f.publications(), []);
  });
}

test("stored verification binds publication and survives a parser-only repair", async (t) => {
  const f = await fixture(t, undefined, undefined, "storedVerification");
  const sourceId = f.source.id;
  const original = await readActiveStoredRecipe(databaseOf(db), sourceId, "preview");
  assert(original);
  assert.equal(original.recipe.verification, fixtureVerification);
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });

  const added = { lineup: [...f.originalBill, f.addition.aliases[0]] };
  const good = await f.observe(added);
  assert.equal(good.result.status, "published");
  assert.equal((await f.publications()).length, 1);
  assert((await f.publications())[0].playlistRefresh);
  const witness = await databaseOf(db).transaction((tx) =>
    readProgramCaptureEvidence(
      tx,
      { id: good.capture.id, actorId: f.admin.id },
      new Date().toISOString(),
    ),
  );
  assert.equal(witness.status, "verified");
  assert.equal(witness.status === "verified" && witness.verificationResult?.status, "parsed");
  assert.match(JSON.stringify(witness), /Guest-only evidence/);
  const persisted = good.capture.stagedAttempt?.candidate;
  assert(persisted);
  assert.equal(persisted.evidence.length, verifiedFields.length);
  for (const proof of persisted.evidence) {
    assert.equal(proof.sourceUrl, good.manifest.documents[0].url);
    assert.equal(proof.observedAt.toISOString(), good.manifest.documents[0].observedAt);
    assert.equal(proof.contentHash, good.manifest.documents[0].sha256);
    assert.notEqual(proof.excerpt, "Guest-only evidence");
  }
  assert.doesNotMatch(JSON.stringify(persisted.normalized), /Guest-only evidence/);
  const publication = (await f.publications())[0];
  assert.deepEqual(
    (publication.evidence as { evidenceIds: string[] }).evidenceIds.toSorted(),
    persisted.evidence.map(({ id }) => id).toSorted(),
  );

  const moved = { ...added, movedDateLocator: true };
  const failed = await f.observe(moved);
  assert.deepEqual(failed.result, { status: "failed", reason: "parser_error" });
  assert(failed.event?.profile === "program-repair");
  const event = programRepairEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), failed.event)).event,
  );
  const ready = await reviewProgramRepairEvent(databaseOf(db), {
    operation: "inspectProgramRepairEvent",
    actorId: OPERATOR_ID,
    event,
  });
  assert(ready.status === "ready", JSON.stringify(ready));
  const source = ready.program.text.replace(
    'html(".interval").text()',
    'html(".interval, .edition-dates").text()',
  );
  assert.notEqual(source, ready.program.text);
  const rewrittenVerifier = {
    ...original.recipe,
    revision: 2,
    source,
    verification: fixtureVerification + "\n;",
  };
  const draft = await registerRecipeDraft(
    databaseOf(db),
    { sourceId, editionId: f.edition.id, actorId: f.admin.id, draftRevision: 2 },
    original.binding,
    rewrittenVerifier,
  );
  assert("auditId" in draft);
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), {
      sourceId,
      actorId: f.admin.id,
      expectedGeneration: original.generation,
      reason: "A replacement cannot use the predecessor's separate authority",
      target: {
        revision: 2,
        captures: [
          {
            url: f.url,
            format: "html",
            body: ready.healthy.text,
            observedAt: new Date().toISOString(),
          },
        ],
        programEvidence: { ...f.programEvidence, registrationAuditId: draft.auditId },
      },
    }),
    /registration or source did not match/,
  );
  assert.deepEqual(
    await prepareProgramRepair(databaseOf(db), {
      sourceId,
      actorId: OPERATOR_ID,
      caseId: ready.caseId,
      revision: 2,
      registrationAuditId: draft.auditId,
    }),
    { status: "blocked", reason: "invalidReplacement" },
  );

  const apply = {
    operation: "applyProgramRepairEvent",
    actorId: OPERATOR_ID,
    event,
    caseId: ready.caseId,
    source,
  } as const;
  const repaired = await reviewProgramRepairEvent(databaseOf(db), apply);
  assert(repaired.status === "applied", JSON.stringify(repaired));
  assert.equal(repaired.revision, 3);
  assert.deepEqual(await reviewProgramRepairEvent(databaseOf(db), apply), repaired);
  const active = await readActiveStoredRecipe(databaseOf(db), sourceId, "preview");
  assert(active);
  assert.equal(active.recipe.verification, original.recipe.verification);
  assert.deepEqual(active.programAuthority, original.programAuthority);
  assert.equal((await f.state()).nextRunAt?.toISOString(), failed.current.nextRunAt?.toISOString());

  const repeated = await f.observe(moved);
  assert.deepEqual(repeated.result, { status: "unchanged" });
  assert.equal((await f.publications()).length, 1);
  const contradictory = await f.observe({ ...moved, contradictoryEdition: true });
  assert.deepEqual(contradictory.result, { status: "reviewPending" });
  assert.equal(contradictory.manifest.programResult?.outcome.status, "candidate");
  assert.equal(contradictory.capture.stagedAttempt?.candidate?.evidence.length, 0);
  assert(contradictory.event?.profile === "candidate");
  const hold = programCandidateReviewEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), contradictory.event)).event,
  );
  const inspection = await reviewProgramCandidateHold(databaseOf(db), {
    operation: "inspectProgramCandidateEvent",
    actorId: OPERATOR_ID,
    event: hold,
  });
  assert(inspection.status === "ready", JSON.stringify(inspection));
  const held = await reviewProgramCandidateHold(databaseOf(db), {
    operation: "holdProgramCandidateEvent",
    actorId: OPERATOR_ID,
    event: hold,
    decisionSha256: inspection.decisionSha256,
  });
  assert.equal(held.status, "held");
  assert.equal((await f.publications()).length, 1);

  const rollbackCapture = [
    {
      url: f.url,
      format: "html" as const,
      observedAt: new Date().toISOString(),
      body: ready.healthy.text,
    },
  ];
  const expiry = new Date(Date.now() + 60_000).toISOString();
  const priorSeal = prepareProgramCaptureSet(
    f.binding,
    original.recipe,
    rollbackCapture,
    expiry,
    f.acquisition,
  );
  const old = await runRecipeProgram(
    original.recipe.source,
    programCaptureInput(f.binding, rollbackCapture),
  );
  assert(old.status === "parsed");
  // Roll back through a fresh approval for the original pinned program and today's catalogue context.
  await changeRecipeActivation(databaseOf(db), {
    sourceId,
    actorId: f.admin.id,
    expectedGeneration: active.generation,
    reason: "Restore the independently verified predecessor",
    target: {
      revision: original.revision,
      captures: rollbackCapture,
      programEvidence: {
        ...f.programEvidence,
        expiresAt: expiry,
        manifestSha256: priorSeal.sha256,
        outputSha256: jsonDigest(old.value),
        baselineSha256: jsonDigest(await f.baseline()),
      },
    },
  });
  const restored = await readActiveStoredRecipe(databaseOf(db), sourceId, "preview");
  assert(restored);
  assert.equal(restored.recipe.verification, fixtureVerification);
  assert.equal(restored.revision, original.revision);
  assert.equal((await f.publications()).length, 1);
});

test("stored verification bounds the paired UTF-8 capture before selection and during scheduled replay", async (t) => {
  const f = await fixture(t, undefined, undefined, "storedVerification", "/tickets", false, true);
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  const healthy = await f.observe({ canonicalHref: new URL(f.url).origin });
  assert.deepEqual(healthy.result, { status: "unchanged" });
  const before = { lineup: await f.lineup(), context: await f.baseline() };

  const failed = await f.observe({ oversizedPair: true });
  assert.deepEqual(failed.result, { status: "failed", reason: "parser_error" });
  const captureFailure = { status: "failed", reason: "outputTooLarge" };
  assert.deepEqual(failed.manifest.programResult?.outcome, captureFailure);
  assert(failed.manifest.programResult && failed.manifest.programResult.bytes < 128);
  assert.equal(failed.capture.stagedAttempt, null);
  assert.equal(failed.current.consecutiveFailures, 1);
  assert.equal(failed.current.lastError, "parser_error");
  assert.deepEqual(failed.current.lastSuccessAt, healthy.current.lastSuccessAt);
  assert.equal(
    failed.current.nextRunAt!.getTime() - failed.current.lastAttemptAt!.getTime(),
    3_600_000,
  );
  assert(failed.event?.profile === "program-repair");
  const audit = await readProgramFailureAudit(databaseOf(db), {
    sourceId: f.source.id,
    failureAuditId: failed.event.failureAuditId,
  });
  assert.equal(audit?.captureId, failed.capture.id);
  assert.equal(audit?.reason, "outputTooLarge");
  const evidence = await databaseOf(db).transaction((tx) =>
    readProgramCaptureEvidence(
      tx,
      { id: failed.capture.id, actorId: f.admin.id },
      new Date().toISOString(),
    ),
  );
  assert(evidence.status === "verified", JSON.stringify(evidence));
  assert.deepEqual(evidence.programResult, captureFailure);
  assert.equal(evidence.verificationResult, undefined);
  const event = programRepairEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), failed.event)).event,
  );
  const ready = await reviewProgramRepairEvent(databaseOf(db), {
    operation: "inspectProgramRepairEvent",
    actorId: OPERATOR_ID,
    event,
  });
  assert(ready.status === "ready", JSON.stringify(ready));
  assert.deepEqual(
    await reviewProgramRepairEvent(databaseOf(db), {
      operation: "applyProgramRepairEvent",
      actorId: OPERATOR_ID,
      event,
      caseId: ready.caseId,
      source: ready.program.text + "\n;",
    }),
    { status: "blocked", reason: "replacementUnproven" },
  );

  const unrelated = await f.observe({ canonicalHref: f.url + "different-page/" });
  assert.deepEqual(unrelated.result, { status: "failed", reason: "parser_error" });
  assert.deepEqual(unrelated.manifest.programResult?.outcome, {
    status: "failed",
    reason: "programCandidateEvidenceUnproven",
  });
  assert.deepEqual(await f.publications(), []);
  assert.deepEqual({ lineup: await f.lineup(), context: await f.baseline() }, before);
});

test("an undated verified announcement permits a parser repair without inventing dates", async (t) => {
  const f = await fixture(t, undefined, undefined, "undated", "/tickets", "rosterAdditions");
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  const where = { id: f.edition.id };
  await db.festivalEdition.update({ where, data: { startDate: null, endDate: null } });
  const before = await f.baseline();
  assert.deepEqual((await f.observe()).result, { status: "unchanged" });
  const drift = { movedArtistLocator: true };
  const failed = await f.observe(drift);
  assert.deepEqual(failed.result, { status: "failed", reason: "parser_error" });
  assert(failed.event?.profile === "program-repair");
  const event = programRepairEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), failed.event)).event,
  );
  const review = { actorId: OPERATOR_ID, event };
  const ready = await reviewProgramRepairEvent(databaseOf(db), {
    operation: "inspectProgramRepairEvent",
    ...review,
  });
  assert(ready.status === "ready");
  const apply = {
    ...review,
    operation: "applyProgramRepairEvent" as const,
    caseId: ready.caseId,
    source: ready.program.text.replace("[data-fixture-artist]", ".acts > span"),
  };
  const receipt = await reviewProgramRepairEvent(databaseOf(db), apply);
  assert(receipt.status === "applied", JSON.stringify(receipt));
  assert.deepEqual(await reviewProgramRepairEvent(databaseOf(db), apply), receipt);
  const replay = await f.observe(drift);
  assert.equal(replay.lease.pin.revision, receipt.revision);
  assert.deepEqual(replay.result, { status: "unchanged" });
  assert.deepEqual(await f.baseline(), before);
  assert.deepEqual(await f.publications(), []);
});

test("an undated announcement rechecks corrected credits before signed additions only", async (t) => {
  const f = await fixture(t, undefined, undefined, "undated", "/tickets", "rosterAdditions");
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  const before = await f.lineup();
  const [lead, , second] = f.originalBill;
  const raw = f.addition.name.replace("Artist", "Artiss");
  const announcement = { lineup: [second, raw, lead] };
  for (const [ticketsUrl, observation] of [
    [f.url + "previous", announcement],
    [f.ticketsUrl, { lineup: ["Unknown Fixture Artist"] }],
  ] as const) {
    await db.festivalEdition.update({
      where: { id: f.edition.id },
      data: { ticketsUrl, startDate: null, endDate: null },
    });
    const held = await f.observe({ lineup: [...observation.lineup] });
    assert.deepEqual(held.result, { status: "reviewPending" });
    assert.notEqual(
      held.event && "decision" in held.event && held.event.decision,
      "rosterAdditions",
    );
  }
  const baseline = await f.baseline();
  const reviewed = await f.observe(announcement);
  assert.deepEqual(reviewed.result, { status: "reviewPending" });
  assert(reviewed.event?.profile === "candidate" && reviewed.event.decision === "rosterAdditions");
  const staged = reviewed.capture.stagedAttempt?.candidate;
  assert(staged && !staged.publishable);
  assert.deepEqual(staged.evidence.map(({ field }) => field).sort(), [...undatedFields].sort());
  const event = programCandidateReviewEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), reviewed.event)).event,
  );
  assert.deepEqual(await readiness(event), { ready: true, obsolete: false });
  const ready = await operatorRequest({ operation: "inspectProgramCandidateEvent", event });
  assert.equal(ready.status, "ready");
  assert.deepEqual(ready.interval, { startDate: null, endDate: null });
  assert.equal(ready.additions[0].reviewedCredits[1].raw, raw);
  assert.deepEqual(ready.additions[0].artists, [{ id: f.addition.id, name: f.addition.name }]);
  const approval = {
    operation: "approveProgramRosterEvent",
    event,
    decisionSha256: ready.intent.decisionSha256,
  };
  const aliases = (aliases: string[]) =>
    db.artist.update({ where: { id: f.secondAddition.id }, data: { aliases } });
  await aliases([raw]);
  assert.equal((await operatorRequest(approval, 3)).reason, "catalogueChanged");
  assert.deepEqual(await f.lineup(), before);
  assert.deepEqual(await f.publications(), []);
  await aliases(f.secondAddition.aliases);
  const receipt = await operatorRequest(approval);
  assert.equal(receipt.status, "approved");
  assert.deepEqual(await operatorRequest(approval), receipt);
  const roster = await f.lineup();
  assert.deepEqual(roster.slice(0, -1), before);
  assert.equal(roster.at(-1)?.artistId, f.addition.id);
  assert.deepEqual({ ...(await f.baseline()), lineup: baseline.lineup }, baseline);
  assert.deepEqual((await f.observe(announcement)).result, { status: "unchanged" });
  const publications = await f.publications();
  assert.equal(publications.length, 1);
  assert.deepEqual(publications[0].fields, ["lineup"]);
  assert.equal(publications[0].playlistRefresh, null);
  assert.equal(publications[0].notificationOutbox.length, 1);
});

test("a dated unranked entry appends reviewed artists without changing billing or dates", async (t) => {
  const f = await fixture(t, undefined, undefined, "unranked", "/tickets", "rosterAdditions");
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  const previous = await f.lineup();
  const baseline = await f.baseline();
  const [lead, first, second] = f.originalBill;
  const added = f.addition.aliases[0];
  const later = f.secondAddition.aliases[0];
  const announcement = { lineup: [second, later, lead, added] };
  assert.deepEqual((await f.observe({ lineup: [second, lead] })).result, { status: "unchanged" });
  for (const observation of [
    { ...announcement, range: "08–11.07.2027" },
    { lineup: [first, "Unknown Fixture Artist"] },
    { lineup: [first, added, f.addition.name] },
  ]) {
    const held = await f.observe(observation);
    assert.deepEqual(held.result, { status: "reviewPending" });
    assert.equal(held.event, null);
  }
  const withheld = await f.observe({ ...announcement, contradictoryEdition: true });
  assert(withheld.event?.profile === "candidate" && withheld.event.decision === "warningHold");
  assert.deepEqual(withheld.capture.stagedAttempt?.candidate?.evidence, []);
  assert.deepEqual(await f.publications(), []);
  const reviewed = await f.observe(announcement);
  assert.deepEqual(reviewed.result, { status: "reviewPending" });
  assert(reviewed.event?.profile === "candidate" && reviewed.event.decision === "rosterAdditions");
  const staged = reviewed.capture.stagedAttempt?.candidate;
  assert(staged && !staged.publishable);
  assert.deepEqual(staged.evidence.map(({ field }) => field).sort(), [...unrankedFields].sort());
  const event = programCandidateReviewEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), reviewed.event)).event,
  );
  assert.deepEqual(await readiness(event), { ready: true, obsolete: false });
  const inspection = { operation: "inspectProgramCandidateEvent", event };
  const ready = await operatorRequest(inspection);
  assert.equal(ready.status, "ready");
  assert.deepEqual(ready.interval, { startDate, endDate });
  assert.equal(ready.additions.length, 1);
  const [group] = ready.additions;
  assert.equal(group.field, "lineup");
  assert.equal(group.evidence.contentHash, reviewed.manifest.documents[0].sha256);
  assert.deepEqual(
    group.artists.map((artist: { id: string }) => artist.id),
    [f.secondAddition.id, f.addition.id],
  );
  const approval = {
    operation: "approveProgramRosterEvent",
    event,
    decisionSha256: ready.intent.decisionSha256,
  };
  assert.equal(
    (await operatorRequest({ ...approval, decisionSha256: "f".repeat(64) }, 3)).reason,
    "intentMismatch",
  );
  assert.deepEqual(await f.lineup(), previous);
  const receipt = await operatorRequest(approval);
  assert.equal(receipt.status, "approved");
  assert.equal(receipt.decisionSource, "candidateEvent");
  assert.deepEqual(await operatorRequest(approval), receipt);
  const roster = await f.lineup();
  assert.deepEqual(roster.slice(0, previous.length), previous);
  assert.deepEqual(
    roster
      .slice(previous.length)
      .map(({ artistId, billing, position }) => [artistId, billing, position]),
    [
      [f.secondAddition.id, "LINEUP", 2],
      [f.addition.id, "LINEUP", 3],
    ],
  );
  const after = await f.baseline();
  assert.deepEqual({ ...after, lineup: baseline.lineup }, baseline);
  assert.deepEqual((await f.state()).nextRunAt, reviewed.current.nextRunAt);
  assert.deepEqual((await f.observe(announcement)).result, { status: "unchanged" });
  const publications = await f.publications();
  assert.equal(publications.length, 1);
  await changeRecipeActivation(databaseOf(db), {
    sourceId: f.source.id,
    actorId: f.admin.id,
    expectedGeneration: 1,
    reason: "Retire the disposable unranked approval after signed publication",
    target: null,
  });
  assert.deepEqual(await operatorRequest(approval), receipt);
  assert.equal((await f.publications()).length, 1);
  assert.equal(publications[0].id, receipt.publicationId);
  assert.deepEqual(publications[0].fields, ["lineup"]);
  assert.equal(publications[0].playlistRefresh, null);
  assert.equal(publications[0].notificationOutbox.length, 2);
});

test("the stored reviewed roster capability adds only exact artists and replays its terminal receipt", async (t) => {
  const f = await fixture(
    t,
    undefined,
    undefined,
    "storedVerification",
    "/tickets",
    "rosterAdditions",
  );
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  await db.artist.update({ where: { id: f.addition.id }, data: { identityState: "LINKED" } });

  const previous = await f.lineup();
  const confirmed = await f.observe();
  assert.deepEqual(confirmed.result, { status: "unchanged" });
  assert.equal(confirmed.event, null);
  const [lead, first, second] = f.originalBill;
  const featured = f.addition.aliases[0];
  const ordinary = f.secondAddition.aliases[0];
  for (const observation of [
    { lineup: [lead, featured, second, first, ordinary], headlinerCount: 2 },
    { lineup: [lead, featured, first, ordinary], headlinerCount: 2 },
    { lineup: [lead, first, second, ordinary], headlinerCount: 2 },
    { lineup: [lead, featured, first, second, "Unknown Fixture Artist"], headlinerCount: 2 },
    {
      lineup: [lead, featured, first, second, ordinary],
      headlinerCount: 2,
      range: "08–11.07.2027",
    },
  ]) {
    const held = await f.observe(observation);
    assert.deepEqual(held.result, { status: "reviewPending" });
    assert.equal(held.event, null);
  }
  assert.deepEqual(await f.lineup(), previous);
  assert.deepEqual(await f.publications(), []);

  const complete = { lineup: [lead, featured, first, second, ordinary], headlinerCount: 2 };
  const reviewed = await f.observe(complete);
  assert.deepEqual(reviewed.result, { status: "reviewPending" });
  assert(reviewed.event?.profile === "candidate" && reviewed.event.decision === "rosterAdditions");
  const event = programCandidateReviewEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), reviewed.event)).event,
  );
  const input = { actorId: OPERATOR_ID, event };
  assert.deepEqual(
    await reviewProgramRosterEvent(databaseOf(db), { ...input, actorId: f.admin.id }),
    {
      status: "blocked",
      reason: "eventMismatch",
    },
  );
  assert.deepEqual(
    await reviewProgramRosterEvent(databaseOf(db), {
      ...input,
      event: { ...event, generation: 2 },
    }),
    {
      status: "blocked",
      reason: "eventMismatch",
    },
  );
  assert.deepEqual(await readiness(event), { ready: true, obsolete: false });
  const inspection = { operation: "inspectProgramCandidateEvent", event };
  assert.equal((await postRecipeCommand(inspection, { origin: process.env.APP_URL! })).status, 401);
  const ready = await reviewProgramRosterEvent(databaseOf(db), input);
  assert.deepEqual(await operatorRequest(inspection), ready);
  assert(ready.status === "ready", JSON.stringify(ready));
  const reverseConfig = {
    target: "festival-radar-lineup@example.test",
    identityFile: "/keys/lineup",
    knownHostsFile: "/etc/loud-weekend/lineup-known-hosts",
  };
  const reverseArgs = [
    event.eventId,
    event.sourceId,
    event.attemptId,
    event.candidateId,
    event.editionId,
    event.captureId,
    String(event.generation),
    event.manifestSha256,
  ];
  assert(ready.additions.every(({ evidence }) => evidence.excerpt.includes("\n\t")));
  assert.deepEqual(
    await throughOperator((transport) =>
      runDateReviewClient(["candidate-roster-inspect", ...reverseArgs], reverseConfig, transport),
    ),
    ready,
  );
  assert.deepEqual(
    ready.additions.map(({ field, artists }) => [field, artists.map(({ id }) => id)]),
    [
      ["headliners", [f.addition.id]],
      ["lineup", [f.secondAddition.id]],
    ],
  );
  assert(
    ready.additions.every(
      ({ evidence }) => evidence.contentHash === reviewed.manifest.documents[0].sha256,
    ),
  );
  assert.deepEqual(
    await reviewProgramRosterEvent(databaseOf(db), { ...input, decisionSha256: "f".repeat(64) }),
    {
      status: "blocked",
      reason: "intentMismatch",
    },
  );
  assert.deepEqual(await f.publications(), []);
  const selection = { ...input, decisionSha256: ready.intent.decisionSha256 };
  const approval = ["candidate-roster-approve", ...reverseArgs, selection.decisionSha256];
  const applied = await throughOperator((transport) =>
    runDateReviewClient(approval, reverseConfig, transport),
  );
  assert.equal(applied.status, "approved");
  assert.deepEqual(await readiness(event), { ready: false, obsolete: true });
  assert.equal(applied.decisionSource, "candidateEvent");
  assert.deepEqual(await reviewProgramRosterEvent(databaseOf(db), selection), applied);

  const roster = await f.lineup();
  assert.deepEqual(
    roster.filter(({ artistId }) => previous.some((entry) => entry.artistId === artistId)),
    previous,
  );
  assert.deepEqual(
    roster
      .filter(({ artistId }) => !previous.some((entry) => entry.artistId === artistId))
      .map(({ artistId, billing, position }) => ({ artistId, billing, position })),
    [
      { artistId: f.addition.id, billing: "HEADLINER", position: 1 },
      { artistId: f.secondAddition.id, billing: "LINEUP", position: 2 },
    ],
  );
  const [publication] = await f.publications();
  assert.equal(publication?.id, applied.publicationId);
  assert.deepEqual(publication.fields, ["headliners", "lineup"]);
  assert.equal(publication.playlistRefresh, null);
  assert.equal(publication.notificationOutbox.length, 2);
  const notices = await db.notificationEvent.findMany({
    where: { festivalId: f.slug + ":" + String(editionYear), type: "ARTIST_ADDED" },
    select: { artistId: true },
  });
  assert.deepEqual(notices, [{ artistId: f.addition.id }]);
  const edition = await db.festivalEdition.findUniqueOrThrow({ where: { id: f.edition.id } });
  assert.equal(edition.sourceUpdatedAt.toISOString(), reviewed.manifest.documents[0].observedAt);
  for (const field of ["nextRunAt", "lastAttemptAt", "lastSuccessAt"] as const) {
    assert.deepEqual((await f.state())[field], reviewed.current[field]);
  }
  assert.deepEqual((await f.observe(complete)).result, { status: "unchanged" });
  await changeRecipeActivation(databaseOf(db), {
    sourceId: f.source.id,
    actorId: f.admin.id,
    expectedGeneration: 1,
    reason: "Roll back this disposable source after the scoped publication",
    target: null,
  });
  await db.importerRecipeCaptureBody.deleteMany({ where: { runId: reviewed.capture.id } });
  assert.deepEqual(await reviewProgramRosterEvent(databaseOf(db), input), applied);
  assert.deepEqual(await reviewProgramRosterEvent(databaseOf(db), selection), applied);
  assert.deepEqual(
    await throughOperator((transport) => runDateReviewClient(approval, reverseConfig, transport)),
    applied,
  );
  assert.equal((await f.publications()).length, 1);
});

test("a stored lineup review scope holds new artists and publishes the other verified facts", async (t) => {
  const f = await fixture(
    t,
    undefined,
    undefined,
    "storedVerification",
    "/tickets",
    "lineupChanges",
  );
  const added = { lineup: [...f.originalBill, f.addition.aliases[0]] };
  const held = await f.observe(added);
  assert.deepEqual(held.result, { status: "reviewPending" });
  const candidate = held.capture.stagedAttempt?.candidate;
  assert(candidate);
  assert.equal(candidate.publishable, false);
  const inspection = await inspectStagedRecipeReview(databaseOf(db), {
    actorId: f.admin.id,
    candidateId: candidate.id,
  });
  assert(inspection.status === "pendingMatch" && inspection.programCandidate);
  assert.deepEqual(inspection.programCandidate.reviewReasons, [
    "Agent review required before lineup-triggered provider activity",
  ]);
  assert.deepEqual(await f.publications(), []);
  assert(!(await f.lineup()).some(({ artistId }) => artistId === f.addition.id));

  await db.festivalEdition.update({ where: { id: f.edition.id }, data: { status: "TBA" } });
  const status = await f.observe();
  assert.equal(status.result.status, "published");
  assert.equal((await f.publications()).length, 1);
  assert.equal((await f.publications())[0].playlistRefresh, null);
});

test("stored verification keeps reviewed sources pending without publication or provider effects", async (t) => {
  const f = await fixture(t, undefined, undefined, "storedVerification", "/tickets", true);
  const added = await f.observe({ lineup: [...f.originalBill, f.addition.aliases[0]] });
  assert.deepEqual(added.result, { status: "reviewPending" });
  assert.equal(added.event, null);
  const candidate = added.capture.stagedAttempt?.candidate;
  assert(candidate);
  assert.equal(candidate.reviewState, "PENDING");
  assert.equal(candidate.publishable, false);
  assert.equal(candidate.evidence.length, verifiedFields.length);
  const key = {
    actorId: f.admin.id,
    candidateId: candidate.id,
    captureId: added.capture.id,
    manifestSha256: added.capture.manifestSha256,
  };
  const inspection = await inspectStagedRecipeReview(databaseOf(db), key);
  assert.equal(inspection.status, "pendingMatch");
  assert(inspection.status === "pendingMatch" && inspection.programCandidate);
  assert.equal(inspection.programCandidate.publishable, false);
  assert.deepEqual(inspection.programCandidate.reviewReasons, [
    "The approved source scope requires review of changes",
  ]);
  assert.deepEqual(await inspectProgramCandidateReview(databaseOf(db), key), {
    status: "blocked",
    reason: "candidateDecisionUnproven",
  });
  assert.deepEqual(await f.publications(), []);
  assert(!(await f.lineup()).some(({ artistId }) => artistId === f.addition.id));
});
