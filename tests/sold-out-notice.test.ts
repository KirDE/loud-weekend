import assert from "node:assert/strict";
import test from "node:test";
import { evaluateCandidate } from "../lib/ingestion/policy.ts";
import { withoutContradictedTickets } from "../lib/ingestion/recipe-program/sold-out-notice.ts";
import type { FestivalCandidate, FieldEvidence } from "../lib/ingestion/types.ts";
import { festival } from "./support/catalog.ts";

const edition = { festivalSlug: "sample-open-air", editionYear: 2027 };
const url = "https://sample.example.test/";
const observedAt = "2026-12-27T00:00:00.000Z";
const offer = '<section><h2>Sample 2027</h2><a href="/shop">Festival ticket 199 €</a></section>';
const evidence = (["startDate", "ticketStatus", "ticketsUrl"] as const).map(
  (field): FieldEvidence => ({ field, sourceUrl: url, observedAt }),
);
const candidate: FestivalCandidate = {
  schemaVersion: 1,
  festivalSlug: edition.festivalSlug,
  sourceUrl: url,
  fetchedAt: observedAt,
  startDate: "2027-07-01",
  ticketStatus: "available",
  ticketsUrl: url + "shop",
  ticketSupplement: { sourceUrl: url, ticketUrl: url + "shop", editionYear: 2027 },
  fieldEditionYears: { startDate: [2027], ticketStatus: [2027] },
  observedEditionYears: [2027],
  evidence,
  warnings: [],
};
const run = (markup: string, ticketStatus = candidate.ticketStatus, read = evidence) =>
  withoutContradictedTickets(
    {
      status: "verified" as const,
      candidate: { ...candidate, ticketStatus },
      fields: read.map(({ field }) => field),
      verifiedEvidence: read,
    },
    [
      { stepId: "entry", format: "html", url, observedAt, body: `<body>${offer}</body>` },
      {
        stepId: "page-1",
        format: "html",
        url: url + "news",
        observedAt,
        body: `<body><main>${markup}</main></body>`,
      },
    ],
    edition,
  );
function check(...options: Parameters<typeof run>) {
  const result = run(...options);
  assert.ok(result.status === "verified");
  return result;
}
const long = "The band played on and on. ".repeat(80);
const notice = (markup: string) => check(markup).candidate.soldOutNotice?.excerpt;

test("a notice in any supported language stops an offer that is on sale", () => {
  for (const text of [
    "All festival tickets are sold out",
    "Attention: Sample Open Air 2027 is SOLD OUT!",
    "Thank you. We are now completely sold out.",
    "All tickets are sold out, but day tickets remain.",
    "All tickets are sold out, but VIP and camping tickets remain.",
    "All tickets are sold out, but you can join the waiting list.",
    "All tickets are sold out, but tickets are not available at the box office either.",
    "Alle Tickets sind ausverkauft, aber es gibt keine Tickets an der Abendkasse.",
    "All tickets are sold out, except VIP upgrades and camping.",
    "All tickets are sold out, only resale is left.",
    "All tickets are sold out, except VIP, camping, and parking.",
    "Alle Tickets sind ausverkauft, außer Tagestickets.",
    "Sample 2027 – sold out",
    "Update: the festival is sold out!",
    "Alle Festivaltickets sind restlos ausverkauft!",
    "Alle zur Verfügung stehenden Festivaltickets für das Sample 2027 sind vergriffen!",
    "Das Festival ist ausverkauft.",
    "Tous les billets sont vendus.",
    "Le festival affiche complet !",
    "Todas las entradas están agotadas.",
    "Los abonos están agotados.",
    "Tutti i biglietti sono esauriti.",
    "Il festival è sold out!",
    "Alle tickets zijn uitverkocht.",
    "Wszystkie karnety zostały wyprzedane!",
    "Kaikki liput on loppuunmyyty.",
    "Alla biljetter är slutsålda.",
    "Alle billetter er udsolgt.",
    "Festivalen er utsolgt!",
    "Všechny vstupenky jsou vyprodány.",
    "Todos os bilhetes estão esgotados.",
  ])
    assert.ok(notice(`<p>${text}</p>`), text);
  assert.ok(
    notice(`<article><h2>News</h2><p>${long}</p><p>All tickets are sold out.</p></article>`),
  );
  // A heading of the whole sale, a heading of another section, and a post from the autumn before.
  for (const markup of [
    "<h2>Tickets &amp; Camping</h2><p>All tickets are sold out.</p>",
    "<h2>FESTIVAL PASSES AND CAMPING</h2><p>All tickets are sold out.</p>",
    "<h2>Friday, 5 March 2027</h2><p>All tickets are sold out.</p>",
    "<h2>Full festival pass (3 days)</h2><p>All tickets are sold out.</p>",
    "<h2>Festivalticket (Freitag bis Sonntag)</h2><p>Alle Tickets sind ausverkauft.</p>",
    "<section><h2>VIP tickets</h2><p>On sale</p></section><p>All tickets are sold out.</p>",
    "<h2>Our Festival 2027</h2><p>All tickets are sold out.</p>",
    "<h2>Sample Fest 2027</h2><p>All tickets are sold out.</p>",
    "<h2>VIP tickets</h2><p>On sale</p><h2>Festival</h2><p>All tickets are sold out.</p>",
    "<section><h2>VIP tickets</h2><p>On sale</p><h2>Festival</h2><span>All tickets are sold out.</span></section>",
    "<section><span>All tickets are sold out.</span><h2>VIP tickets</h2></section>",
    "<h2>Friday 12 March 2027</h2><p>All tickets are sold out.</p>",
    "<h2>Friday, March 12, 2027</h2><p>All tickets are sold out.</p>",
    "<h2>Freitag, den 12. März 2027, 10:00 Uhr</h2><p>Alle Tickets sind ausverkauft.</p>",
    "<article><time style='visibility:hidden' datetime='2026-03-12'>12 March 2026</time>" +
      "<p>All tickets are sold out.</p></article>",
    "<h2>At the festival</h2><p>All tickets are sold out.</p>",
    "<header><nav><h2>VIP tickets</h2><a>Shop</a></nav></header><p>All tickets are sold out.</p>",
    "<section><h2>Recap 2026</h2><span>All tickets for 2027 are sold out.</span></section>",
    "<h2>2026</h2><p>Thank you!</p><h2>2027</h2><p>All tickets are sold out.</p>",
    "<h2>2027</h2><h3>Tickets</h3><p>All tickets are sold out.</p><h2>2026</h2><p>Thank you!</p>",
    "<details><summary>All tickets are sold out.</summary><p>Join the waiting list.</p></details>",
    "<details open><summary>Tickets</summary><p>All tickets are sold out.</p></details>",
    "<main><details><summary>Archive</summary>2026</details><p>All tickets are sold out.</p></main>",
    "<main><details><summary>Archive</summary><p>2026</p></details><p>All tickets are sold out.</p></main>",
    "<h2>All tickets<br>are sold out.</h2>",
    "<p>All tickets are sold out<br>If you want to sell yours, use the exchange</p>",
    "<h2>VIP tickets</h2><p>On sale.</p><h2>All tickets are sold out.</h2>",
    "<p>News<br>All tickets<br>are sold out.<br>Thank you!</p>",
    '<article><time datetime="2026-12-10">10 December</time><p>All tickets are sold out.</p></article>',
  ])
    assert.ok(notice(markup), markup);
  assert.equal(
    notice("<div>News<br><strong>All tickets</strong> are\n sold out.</div>"),
    "All tickets are sold out.",
  );
});

test("years and headings beside the notice do not hide it", () => {
  for (const markup of [
    "<p>All tickets are sold out.</p><footer>Copyright 2026</footer>",
    "</main><footer>Festival 2026</footer><div>© Sample Events 2019 – 2026</div><main><p>All tickets are sold out.</p>",
    "</main><aside><h2>Recap 2026</h2></aside><main><p>All tickets are sold out.</p>",
    "<div hidden>2026</div><p>All tickets are sold out.</p>",
    "<h2 hidden>VIP tickets</h2><p>All tickets are sold out.</p>",
    '<div style="display:none"><h2>2026</h2></div><p>All tickets are sold out.</p>',
    // A date after the check is the date of the festival, not of the message.
    '<article><time datetime="2027-10-30">30 October</time><p>All tickets are sold out.</p></article>',
    '<article><time itemprop="startDate" datetime="2027-10-30">30.10.</time><p>All tickets are sold out.</p></article>',
    "<style>.old{display:none}</style><h2 class=old>2026</h2><p>All tickets are sold out.</p>",
    "<style>.tab{display:none}.tab.on{display:block}</style><p class='tab on'>All tickets are sold out.</p>",
    "<style>p.on{display:block} .tab{display:none}</style><p class='tab on'>All tickets are sold out.</p>",
    "<style>.a{display:block!important} #a{display:none}</style><p id=a class=a>All tickets are sold out.</p>",
    "<style>#a{display:none}</style><p id=a style='display:block'>All tickets are sold out.</p>",
    "<style>@media print{p{display:none}}</style><p>All tickets are sold out.</p>",
    "<style>@media print{@media all{p{display:none}}}</style><p>All tickets are sold out.</p>",
    "<style>@media screen and (max-width:9px){p{display:none}}</style><p>All tickets are sold out.</p>",
    "<p>Thanks for a great festival<br>All tickets are sold out.</p>",
    "<style>.box{visibility:hidden}.new{visibility:visible}</style>" +
      "<div class=box>Old text <p class=new>All tickets are sold out.</p></div>",
    "<div style='visibility:hidden'><p style='visibility:visible'>All tickets are sold out.</p></div>",
    "<style>.new{display:block!important}</style><p class=new style='display:none'>All tickets are sold out.</p>",
    "<style>p{visibility:hidden}</style><p style='visibility:inherit'>All tickets are sold out.</p>",
    "<style media=print>p{display:none}</style><p>All tickets are sold out.</p>",
  ])
    assert.equal(notice(markup), "All tickets are sold out.", markup);
  assert.equal(notice("<footer>2026<p>All tickets are sold out.</p></footer>"), undefined);
});

test("other sentences about sold-out tickets do not stop the offer", () => {
  for (const markup of [
    "<p>Is the festival sold out?</p>",
    "<p>All tickets are sold out, except festival passes.</p>",
    "<p>All tickets are sold out,<br>except for the weekend pass.</p>",
    "<p>All tickets are sold out, except VIP and festival passes.</p>",
    "<p>All tickets are sold out, except VIP and weekend passes.</p>",
    "<p>All tickets are sold out, except VIP, camping, and weekend passes.</p>",
    "<p>Alle Tickets sind ausverkauft, außer VIP, Wochenendpässe.</p>",
    "<p>All tickets are sold out, but festival passes remain.</p>",
    "<p>All tickets are sold out, but festival passes remain. There are no refunds.</p>",
    "<p>All tickets are sold out, but festival passes are not.</p>",
    "<p>All tickets are sold out, but weekend passes are not yet sold out.</p>",
    "<p>All tickets are sold out, but weekend passes remain.</p>",
    "<p>All tickets are sold out, but VIP and weekend passes remain.</p>",
    "<p>Alle Tickets sind ausverkauft, aber Wochenendpässe gibt es noch.</p>",
    "<p>Alle Tickets sind ausverkauft, außer den Festivaltickets.</p>",
    "<p>Tous les billets sont vendus, sauf les pass festival.</p>",
    "<p>The festival is sold out? Ask us.</p>",
    "<p>If all tickets are sold out, a waiting list opens.</p>",
    "<p>Once more, all tickets are sold out only when we say so.</p>",
    "<p>Wenn alle Tickets ausverkauft sind, hilft die Tauschbörse.</p>",
    "<p>The festival is not sold out.</p>",
    "<p>The festival is almost sold out.</p>",
    "<p>All VIP tickets are sold out.</p>",
    "<p>Camping 2027 is sold out.</p>",
    "<p>Alle Parktickets sind ausverkauft.</p>",
    "<p>All day tickets are sold out.</p>",
    "<p>Early bird tickets are sold out.</p>",
    "<p>Festival ticket, phase 1: sold out</p>",
    "<p>All tickets at the box office of Example City are sold out.</p>",
    "<p>VIP tickets: All tickets are sold out.</p>",
    "<p>At our reseller: All tickets are sold out.</p>",
    "<p>Phase 1 – all tickets are sold out.</p>",
    "<p>Another Fest 2027 is sold out.</p>",
    "<p>Another Fest 2027<br>All tickets are sold out.</p>",
    "<p>All tickets are sold out, for Friday only.</p>",
    "<p>All tickets are sold out,<br>for Friday only.</p>",
    "<p>All tickets are sold out,<br>at our reseller only.</p>",
    "<style>.box{visibility:hidden}</style><div class=box><p>All tickets are sold out.</p></div>",
    "<div style='visibility:hidden'><div><p>All tickets are sold out.</p></div></div>",
    "<div style='visibility:hidden'><p style='visibility:inherit'>All tickets are sold out.</p></div>",
    "<style>.box{visibility:hidden}p{visibility:unset}</style><div class=box><p>All tickets are sold out.</p></div>",
    "<p style='color:red;display:none'>All tickets are sold out.</p>",
    "<p>All tickets are sold out, at our reseller only.</p>",
    "<p>All tickets are sold out, only for Friday.</p>",
    "<p>Alle Tickets sind ausverkauft, nur bei unserem Partner.</p>",
    "<style>@media all{.old{display:none}}</style><p class=old>All tickets are sold out.</p>",
    "<style>@media print,screen{a{b:c}.old{display:none}}</style><p class=old>All tickets are sold out.</p>",
    "<p>All tickets for Another Fest are sold out.</p>",
    "<p>Sample 2026 is sold out.</p>",
    "<article><h3>12 May 2025</h3><p>All tickets are sold out.</p></article>",
    `<article><h2>Recap 2025</h2><p>${long}</p><p>All tickets are sold out.</p></article>`,
    `<article><time datetime="2025-05-12">12 May</time><p>${long}</p>The festival is sold out.</article>`,
    '<article><time datetime="2025-05-12">12 May</time><p>All tickets are sold out.</p></article>',
    '<article><time datetime="2026-03-12">12 March</time><p>All tickets are sold out.</p></article>',
    "<section><h2>VIP tickets</h2><p>All tickets are sold out.</p></section>",
    "<section><header><h2>VIP &amp; Camping</h2></header><div><p>All tickets are sold out.</p></div></section>",
    "<h2>VIP AND CAMPING</h2><p>All tickets are sold out.</p>",
    "<h2>Friday tickets 2027</h2><p>All tickets are sold out.</p>",
    "<h2>Freitag 2027</h2><p>Alle Tickets sind ausverkauft.</p>",
    "<h2>Friday 18 June 2027 tickets</h2><p>All tickets are sold out.</p>",
    "<article><time datetime='2026-03-12'>12 March</time><p>All tickets are sold out.</p></article>",
    "<section><h2>At our reseller only</h2><p>All tickets are sold out.</p></section>",
    "<h2>Nur bei Eventim</h2><p>Alle Tickets sind ausverkauft.</p>",
    "<h2>Resellers</h2><p>All tickets are sold out.</p>",
    "<p>At our reseller only<br>All tickets are sold out.</p>",
    "<section><header><h2>VIP tickets</h2></header><span>All tickets are sold out.</span></section>",
    "<section><header><h2>VIP tickets</h2><span>2027</span></header><p>All tickets are sold out.</p></section>",
    "<section><h2>VIP tickets</h2><span>All tickets are sold out.</span></section>",
    "<section><h2>VIP tickets</h2>All tickets are sold out.</section>",
    "<section><h2>VIP tickets</h2><span><b>All</b> tickets are sold out.</span></section>",
    "<section><h2>Festival 2026</h2><span>All tickets are sold out.</span><p>News 2027</p></section>",
    "<h2>Festival camping (3 days)</h2><p>All tickets are sold out.</p>",
    "<h2>Festival day tickets</h2><p>All tickets are sold out.</p>",
    "<h2>2027</h2><p>Tickets on sale.</p><h2>2026</h2><p>All tickets are sold out.</p>",
    "<h2>2027</h2><p>On sale.</p><header><h2>2026</h2></header><h3>News</h3><p>All tickets are sold out.</p>",
    "<h2>Tagestickets</h2><h3>Info</h3><p>Alle Tickets sind ausverkauft.</p>",
    "<h2>VIP tickets</h2><h3>All tickets are sold out.</h3>",
    "<article><h2>Another Fest 2027</h2><p>All tickets are sold out.</p></article>",
    "<h2>News from the Other Open Air</h2><h3>Tickets</h3><p>All tickets are sold out.</p>",
    "<h3>Samstag</h3><p>Alle Tickets sind ausverkauft.</p>",
    '<article><time itemprop="startDate" datetime="2026-10-30">30.10.</time><p>All tickets are sold out.</p></article>',
    "<p hidden>All tickets are sold out.</p>",
    "<style>.inactive { display: none }</style><p class=inactive>All tickets are sold out.</p>",
    "<style>.off{display:block;visibility:hidden}</style><p class=off>All tickets are sold out.</p>",
    "<style>.off{visibility:hidden}.off{display:block}</style><p class=off>All tickets are sold out.</p>",
    "<style>.off{display:none} p{display:block}</style><p class=off>All tickets are sold out.</p>",
    "<style>p{display:none!important} #a{display:block}</style><p id=a>All tickets are sold out.</p>",
    "<style>p{display:none!important}</style><p style='display:block'>All tickets are sold out.</p>",
    "<style>.a{display:none} p:nth-child(2){visibility:hidden}</style>" +
      "<div><p class=a>Old</p><p>All tickets are sold out.</p></div>",
    "<style>.a.b{display:none} :is(.a,.c){display:block}</style><p class='a b'>All tickets are sold out.</p>",
    "<style>.a{display:none} :where(p:not(.c,.d)){display:block}</style><p class=a>All tickets are sold out.</p>",
    "<style>a,p:not(.on){display:none} p{display:block}</style><p>All tickets are sold out.</p>",
    "<style>/* a */ @import 'x.css'; a:hover,b::after{display:none} .x p{color:red;visibility:hidden}</style>" +
      "<div class=x><p>All tickets are sold out.</p></div>",
    '<div style="display:none"><p>All tickets are sold out.</p></div>',
    "<details><p>All tickets are sold out.</p></details>",
    "<details><summary>Tickets</summary><p>All tickets are sold out.</p></details>",
    "<details><summary>Tickets</summary>All tickets are sold out.</details>",
    "<main><details><summary>Archive 2026</summary></details><p>All tickets are sold out.</p></main>",
    "<p>All tickets with camping<br>are sold out.</p>",
    "<p>If<br>all tickets are sold out,<br>please join the waiting list.</p>",
    "<p>All tickets are sold out<br>as soon as the last pass is gone.</p>",
    "<p>Early bird<br>Sample 2027<br>sold out</p>",
    "<p>VIP tickets:<br>All tickets are sold out.</p>",
    "<p>VIP &amp; Camping<br><br>All tickets are sold out.</p>",
    "<p>At our reseller:<br>All tickets are sold out.</p>",
    "<section><h2>VIP tickets</h2><details><summary>All tickets are sold out.</summary></details></section>",
    "<script>const text = 'All tickets are sold out.';</script>",
    "<p>All tickets</p><p>are sold out</p>",
  ])
    assert.equal(notice(markup), undefined, markup);
});

test("the ticket fields are left out and every other fact stays", () => {
  const { candidate: rest, fields, verifiedEvidence } = check("<p>All tickets are sold out.</p>");
  const {
    ticketStatus: _status,
    ticketsUrl: _url,
    ticketSupplement: _supplement,
    ...facts
  } = candidate;
  assert.deepEqual(rest, {
    ...facts,
    evidence: [evidence[0]],
    fieldEditionYears: { startDate: [2027] },
    soldOutNotice: { sourceUrl: url + "news", excerpt: "All tickets are sold out." },
  });
  assert.deepEqual([fields, verifiedEvidence], [["startDate"], [evidence[0]]]);
  assert.ok(check("<p>All tickets are sold out.</p>", "low").candidate.soldOutNotice);
  for (const status of ["sold_out", "day_tickets_only", "not_on_sale"] as const)
    assert.equal(check("<p>All tickets are sold out.</p>", status).candidate.ticketStatus, status);
});

test("a check that reads nothing but the offer reports the contradiction itself", () => {
  const { schemaVersion, festivalSlug, sourceUrl, fetchedAt } = candidate;
  assert.deepEqual(run("<p>All tickets are sold out.</p>", "available", evidence.slice(1)), {
    status: "diagnostic",
    candidate: {
      schemaVersion,
      festivalSlug,
      sourceUrl,
      fetchedAt,
      evidence: [],
      observedEditionYears: [],
      warnings: [
        'A page says that the festival is sold out: "All tickets are sold out."',
        "Reviewed source verification withheld facts",
      ],
    },
  });
});

test("other changes are published before the contradiction asks for a review", () => {
  const { candidate: rest } = check("<p>All tickets are sold out.</p>");
  const current = {
    ...festival,
    slug: edition.festivalSlug,
    editionYear: 2027,
    startDate: undefined,
    endDate: undefined,
    ticketStatus: "available" as const,
  };
  const first = evaluateCandidate(current, rest);
  assert.deepEqual([first.publishable, first.reviewReasons], [true, []]);
  assert.deepEqual(
    first.changes.map(({ field }) => field),
    ["startDate"],
  );

  const known = { ...current, startDate: rest.startDate };
  const second = evaluateCandidate(known, rest);
  assert.deepEqual(
    [second.publishable, second.changes, second.reviewReasons],
    [false, [], ['A page says that the festival is sold out: "All tickets are sold out."']],
  );
  // The handoff of a program without a complete candidate needs the warning.
  assert.deepEqual(
    [first.candidate.warnings, second.candidate.warnings],
    [[], second.reviewReasons],
  );
  // The catalogue agrees with the notice already.
  for (const ticketStatus of ["sold_out", "day_tickets_only"] as const)
    assert.deepEqual(evaluateCandidate({ ...known, ticketStatus }, rest).reviewReasons, []);
});
