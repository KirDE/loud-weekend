import assert from "node:assert/strict";
import test from "node:test";
import { replacementUnproven } from "../lib/ingestion/recipe-program/unproven-detail.ts";

const dates = { startDate: "2027-07-01", endDate: "2027-07-03" };
const claims = Object.entries(dates).map(([field, value]) => ({ field, value }));
const scope = (storedVerification, ...more) => ({
  profile: "candidate",
  allowedFields: ["startDate", "endDate", ...more],
  evidenceAuthority: { storedVerification },
});
const detail = (value, report, authority) =>
  replacementUnproven(
    value,
    { status: "parsed", value: { status: "confirmed", claims, ...report } },
    authority,
  ).detail;

test("a result without a candidate object is refused in words", () => {
  for (const value of [
    { candidate: "invalid" },
    { candidate: [] },
    { candidate: null },
    "text",
    null,
  ])
    assert.equal(detail(value, {}, scope({})), "The parser returns no candidate object.");
});

test("only the fields that the verification needs are called required", () => {
  const candidate = { ...dates, endDate: "2027-07-04" };
  const different = "The verifier reads another value for: endDate.";
  assert.equal(detail({ candidate }, {}, scope({}, "headliners")), different);
  const roles = { startDate: "entry", endDate: "entry", headliners: "entry" };
  const missing =
    "The approved scope requires these fields, but the parser returns none: headliners.";
  assert.equal(
    detail({ candidate }, {}, scope({ documentRoles: roles }, "headliners")),
    `${missing} ${different}`,
  );
});

test("a verifier that lists other required fields learns the approved ones", () => {
  const completeCandidate = { requiredFields: ["startDate", "endDate"] };
  const authority = scope({ completeCandidate }, "city");
  const candidate = dates;
  assert.equal(
    detail({ candidate }, { requiredFields: ["endDate", "startDate"] }, authority),
    "The verifier has to return requiredFields exactly like this: startDate, endDate.",
  );
  assert.equal(detail({ candidate }, completeCandidate, authority), undefined);
});
