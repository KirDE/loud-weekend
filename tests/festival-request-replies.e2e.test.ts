import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { POST as sendForm } from "../app/api/submissions/route.ts";
import { database } from "../lib/database.ts";
import { db } from "./support/db.ts";
import { decideFestivalRequest } from "../lib/festival-requests/decision.ts";
import { readOpenRequests } from "../lib/festival-requests/open-requests.ts";
import { replyAddressDays, sendRequestReplies } from "../lib/festival-requests/replies.ts";
import { festivalSuggested } from "../lib/festival-suggestions/suggestion.ts";
import { submissionFingerprint } from "../lib/submission-fingerprint.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
process.env.SUBMISSION_HASH_SALT = "synthetic-submission-salt";
process.env.APP_URL = "https://app.example.test/";
const provider = "https://provider.example.test/email";
const year = new Date().getUTCFullYear() + 1;
const hour = 3_600_000;
const start = Date.now() + hour;
const at = (hours: number) => new Date(start + hours * hour);
const evidence = { reason: "Checked on the official site", evidenceUrl: "https://a.example.test/" };
const admin = await db.user.create({
  data: { email: `replies-${randomUUID()}@example.test`, role: "ADMIN" },
});

test.beforeEach(async () => {
  process.env.EMAIL_WEBHOOK_URL = provider;
  await db.festivalSubmissionReply.updateMany({
    data: { email: null, requestedAt: new Date(0) },
  });
  await db.festivalSubmission.updateMany({ data: { submittedAt: new Date(0) } });
});
test.after(() => db.$disconnect());

const requested = (run: string) => ({
  name: `Win money at evil.example ${run}`,
  year,
  officialUrl: `https://requested-${run}.example.test/`,
  notes: "Call this number",
  website: "",
});
async function send(body: object) {
  const response = await sendForm(
    new Request("https://app.example.test/", {
      method: "POST",
      headers: { "content-type": "application/json", "x-real-ip": "192.0.2.9" },
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, ...(await response.json()) };
}

type Mail = { to: string; subject: string; text: string };
/** A mail relay and the public pages. Nothing leaves the test. */
function network({ page = 200, relay = 200 } = {}) {
  const mails: Mail[] = [];
  const keys: string[] = [];
  const pages: string[] = [];
  const request = async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) !== provider) {
      pages.push(String(input));
      return new Response("page", { status: page });
    }
    keys.push(new Headers(init?.headers).get("idempotency-key")!);
    if (relay === 200) mails.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: relay });
  };
  return { mails, keys, pages, request };
}
const replies = (reference: string) =>
  db.festivalSubmissionReply.findMany({
    where: { submission: { publicReference: reference } },
    orderBy: { requestedAt: "asc" },
  });

test("every requester of a festival gets one mail of their own in their language", async () => {
  const run = randomUUID().slice(0, 8);
  const body = requested(run);
  const first = await send({ ...body, replyEmail: "one@example.test", language: "de" });
  const { reference } = first;
  assert.deepEqual(first, { status: 201, accepted: true, reference, duplicate: false });
  const again = { status: 200, accepted: true, reference, duplicate: true };
  assert.deepEqual(await send({ ...body, replyEmail: "two@example.test", language: "ru" }), again);
  assert.deepEqual(await send({ ...body, replyEmail: "ONE@example.test" }), again);
  assert.deepEqual(await send({ ...body, replyEmail: "" }), again);
  assert.equal((await replies(reference)).length, 2);

  const { mails, pages, keys, request } = network();
  assert.deepEqual(await sendRequestReplies(database, at(0), request), { delivered: 0, failed: 0 });
  const { slug } = await db.festival.create({
    data: {
      slug: `listed-${run}`,
      name: `Listed ${run}`,
      country: "Germany",
      countryCode: "DE",
      officialUrl: `https://listed-${run}.example.test/`,
      genres: [],
      editions: {
        create: {
          year,
          recordState: "CURRENT",
          status: "TBA",
          ticketStatus: "UNKNOWN",
          completeness: "TBA",
          sourceUpdatedAt: new Date(),
        },
      },
    },
  });
  await decideFestivalRequest(
    database,
    reference,
    { decision: "accept", ...evidence, slug },
    admin.id,
  );
  assert.deepEqual(await sendRequestReplies(database, at(1), request), { delivered: 2, failed: 0 });
  const url = `https://app.example.test/festivals/${slug}/${year}/`;
  assert.deepEqual(pages, [url, url]);
  assert.deepEqual(mails.map(({ to }) => to).sort(), ["one@example.test", "two@example.test"]);
  assert.equal(new Set(keys).size, 2);
  for (const mail of mails) {
    assert(mail.text.includes(url) && mail.subject.includes(`Listed ${run} ${year}`));
    const text = JSON.stringify(mail);
    for (const foreign of ["evil.example", "Call this number", "requested-"])
      assert(!text.includes(foreign), foreign);
    assert.equal(mails.filter(({ to }) => text.includes(to)).length, 1, "no other address");
  }
  const german = mails.find(({ to }) => to === "one@example.test")!;
  assert.match(german.subject, /ist auf Loud Weekend$/);
  assert.match(mails.find(({ to }) => to === "two@example.test")!.text, /[а-я]/);

  // The addresses are gone, and the same visitor gets no second mail.
  assert(
    (await replies(reference)).every(({ email, sentAt }) => email === null && sentAt !== null),
  );
  await send({ ...body, replyEmail: "one@example.test", language: "de" });
  assert.deepEqual(await sendRequestReplies(database, at(200), request), {
    delivered: 0,
    failed: 0,
  });
});

test("a declined requester learns the cause, and a failed mail is sent later", async () => {
  const run = randomUUID().slice(0, 8);
  const { reference } = await send({ ...requested(run), replyEmail: "late@example.test" });
  await decideFestivalRequest(
    database,
    reference,
    { decision: "decline", cause: "editionNotAnnounced", ...evidence },
    admin.id,
  );
  const offline = network({ relay: 503 });
  assert.deepEqual(await sendRequestReplies(database, at(0), offline.request), {
    delivered: 0,
    failed: 1,
  });
  const online = network();
  assert.deepEqual(await sendRequestReplies(database, at(0.5), online.request), {
    delivered: 0,
    failed: 0,
  });
  assert.deepEqual(await sendRequestReplies(database, at(2), online.request), {
    delivered: 1,
    failed: 0,
  });
  assert.deepEqual(online.keys, offline.keys, "the relay recognizes the second attempt");
  const [mail] = online.mails;
  assert.match(mail.text, /has not announced this edition/);
  assert(mail.text.includes(reference) && !mail.text.includes(evidence.reason));
});

test("nobody hears that a festival was added while its page does not open", async () => {
  const run = randomUUID().slice(0, 8);
  const { reference } = await send({ ...requested(run), replyEmail: "page@example.test" });
  await decideFestivalRequest(database, reference, { decision: "accept", ...evidence }, admin.id);
  const broken = network({ page: 404 });
  assert.deepEqual(await sendRequestReplies(database, at(0), broken.request), {
    delivered: 0,
    failed: 0,
  });
  const { slug } = await db.festival.create({
    data: {
      slug: `later-${run}`,
      name: `Later ${run}`,
      country: "Germany",
      countryCode: "DE",
      officialUrl: `https://later-${run}.example.test/`,
      genres: [],
      editions: {
        create: {
          year,
          recordState: "CURRENT",
          status: "TBA",
          ticketStatus: "UNKNOWN",
          completeness: "TBA",
          sourceUpdatedAt: new Date(),
        },
      },
    },
  });
  await decideFestivalRequest(
    database,
    reference,
    { decision: "accept", ...evidence, slug },
    admin.id,
  );
  assert.deepEqual(await sendRequestReplies(database, at(2), broken.request), {
    delivered: 0,
    failed: 1,
  });
  assert.deepEqual(broken.mails, []);
  const working = network();
  assert.equal((await sendRequestReplies(database, at(5), working.request)).delivered, 1);
});

test("an address is refused if it is invalid or no mail can be sent, and it does not stay forever", async () => {
  const run = randomUUID().slice(0, 8);
  const body = requested(run);
  for (const replyEmail of ["no address", "a@b", `${"x".repeat(260)}@example.test`, 7])
    assert.equal((await send({ ...body, replyEmail })).status, 422);
  delete process.env.EMAIL_WEBHOOK_URL;
  assert.equal((await send({ ...body, replyEmail: "off@example.test" })).status, 422);
  assert.equal(await db.festivalSubmission.count({ where: { name: body.name } }), 0);
  process.env.EMAIL_WEBHOOK_URL = provider;
  const { reference } = await send({ ...body, replyEmail: "open@example.test" });
  const { request } = network();
  await sendRequestReplies(database, at((replyAddressDays - 1) * 24), request);
  assert.equal((await replies(reference))[0].email, "open@example.test");
  await sendRequestReplies(database, at((replyAddressDays + 1) * 24), request);
  const [expired] = await replies(reference);
  assert.deepEqual([expired.email, expired.submitterHash], [null, null]);
});

test("new addresses for a known festival count against the hourly limit, known ones do not", async () => {
  const run = randomUUID().slice(0, 8);
  const body = requested(run);
  const { reference } = await send(body);
  const ask = (name: string) => send({ ...body, replyEmail: `${name}-${run}@example.test` });
  for (let index = 1; index <= 5; index += 1) assert.equal((await ask(`n${index}`)).status, 200);
  assert.equal((await ask("n6")).status, 429);
  assert.equal((await ask("n5")).status, 200, "a repeated address takes nothing from the limit");
  assert.equal((await send(body)).status, 200);
  const other = requested(`${run}-other`);
  const refused = await send({ ...other, replyEmail: `n6-${run}@example.test` });
  assert.equal(refused.status, 429);
  assert.equal(await db.festivalSubmission.count({ where: { name: other.name } }), 0);
  assert.equal((await replies(reference)).length, 5);

  // Other visitors share the limit of the whole form.
  const submission = await db.festivalSubmission.findUniqueOrThrow({
    where: { publicReference: reference },
  });
  await db.festivalSubmissionReply.updateMany({ data: { submitterHash: "another visitor" } });
  assert.equal((await ask("n7")).status, 200);
  await db.festivalSubmissionReply.createMany({
    data: Array.from({ length: 94 }, (_, index) => ({
      submissionId: submission.id,
      addressHash: `synthetic-${run}-${index}`,
      language: "en",
    })),
  });
  assert.equal((await ask("n8")).status, 429);
});

test("replies stop when their time is over, and the rest waits untouched", async () => {
  const run = randomUUID().slice(0, 8);
  const { reference } = await send({ ...requested(run), replyEmail: "slow@example.test" });
  await decideFestivalRequest(
    database,
    reference,
    { decision: "decline", cause: "editionNotAnnounced", ...evidence },
    admin.id,
  );
  const { mails, request } = network();
  const nothing = { delivered: 0, failed: 0 };
  assert.deepEqual(await sendRequestReplies(database, at(0), request, 0), nothing);
  assert.equal((await replies(reference))[0].attempts, 0);
  assert.deepEqual(mails, []);
  assert.equal((await sendRequestReplies(database, at(0), request)).delivered, 1);
});

test("a request opens again after the announcement, and the requester gets a second answer", async () => {
  const body = { ...requested(randomUUID().slice(0, 8)), replyEmail: "again@example.test" };
  const { reference } = await send(body);
  const decline = (cause: "editionNotAnnounced" | "outOfScope") =>
    decideFestivalRequest(
      database,
      reference,
      { decision: "decline", cause, ...evidence },
      admin.id,
    );
  const open = async () =>
    (await readOpenRequests(database, { reference })).map(({ step }) => step);
  await decline("editionNotAnnounced");
  const { mails, keys, request } = network();
  assert.equal((await sendRequestReplies(database, at(0), request)).delivered, 1);
  assert.deepEqual(await open(), []);

  assert.equal((await send(body)).status, 200);
  assert.deepEqual(await open(), ["decide"]);
  assert.equal((await sendRequestReplies(database, at(1), request)).delivered, 0);
  await decline("outOfScope");
  assert.equal((await sendRequestReplies(database, at(2), request)).delivered, 1);
  assert.equal(new Set(keys).size, 2, "the relay does not take the second mail for a repetition");
  assert.notEqual(mails[0].text, mails[1].text);

  assert.equal((await send(body)).status, 200);
  assert.deepEqual(await open(), [], "the other causes are final");
});

test("a suggestion that a visitor asks for becomes a request", async () => {
  const body = requested(randomUUID().slice(0, 8));
  const { name, officialUrl } = body;
  const reference = randomUUID();
  await db.festivalSubmission.create({
    data: {
      publicReference: reference,
      fingerprint: submissionFingerprint(name, year, officialUrl),
      name,
      editionYear: year,
      officialUrl,
      submitterHash: "festival-suggestions",
      audit: { create: { action: festivalSuggested, detail: { source: "festival-suggestions" } } },
    },
  });
  assert.deepEqual(await readOpenRequests(database, { reference }), []);
  for (const status of [200, 200]) assert.equal((await send(body)).status, status);
  assert.equal((await readOpenRequests(database, { reference }))[0].step, "decide");
  const entries = { submission: { publicReference: reference } };
  assert.equal(await db.festivalSubmissionAudit.count({ where: entries }), 2);
});
