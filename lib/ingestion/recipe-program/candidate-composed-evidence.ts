import { isDeepStrictEqual } from "node:util";
import type { CheerioAPI } from "cheerio";
import { z } from "zod";
import type { FieldEvidence } from "../types.ts";
import { sha256Text } from "../recipes/capture.ts";
import { calendarInterval } from "../recipes/closed-date-range.ts";
import { loadPage } from "../recipes/page-branches.ts";
import { programCaptureInput } from "../recipes/program-captures.ts";
import { recipeBinding, recipeProgram } from "../recipes/schema.ts";
import { verifySealedProgramCaptures } from "../recipes/sealed-replay.ts";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import { readOrdinaryPage, ordinaryPageAuthority } from "./candidate-composed-admission.ts";
import {
  isEditorialMarkup,
  normalizedText,
  readTextBill,
  textBillAuthority,
  usableEditorialBranch,
} from "./candidate-composed-lineup.ts";
import {
  copyVisibleDescendants,
  hasCurrentEditionMarkers,
  MAX_SCOPED_EVIDENCE_ELEMENTS,
} from "./candidate-edition-witness.ts";
import { programEvidenceLocator } from "./evidence.ts";
import { readProgramCandidate, type ProgramCandidateAuthority } from "./candidate-result.ts";
import type { RecipeProgramDocument } from "./protocol.ts";
import { runnerForBinding } from "./runner.ts";

export const composedHtmlCandidateAuthority = z
  .strictObject({
    homepageDateScope: programEvidenceLocator,
    titlePrefix: z
      .string()
      .min(1)
      .max(120)
      .regex(/^[^\p{Cc}<>]+$/u),
    lineup: textBillAuthority,
    admission: ordinaryPageAuthority,
  })
  .refine(
    ({ lineup, admission }) =>
      lineup.role !== admission.role && lineup.role !== "entry" && admission.role !== "entry",
  );

type ComposedAuthority = ProgramCandidateAuthority & {
  evidenceAuthority: { composedHtml: z.infer<typeof composedHtmlCandidateAuthority> };
};
type CaptureReplay = Parameters<typeof verifySealedProgramCaptures>;
const composedFields = [
  "startDate",
  "endDate",
  "headliners",
  "lineup",
  "status",
  "ticketsUrl",
  "ticketStatus",
] as const;
const blocked = { status: "blocked" as const, reason: "programCandidateEvidenceUnproven" as const };
const invalidCapture = { status: "blocked" as const, reason: "programCaptureMismatch" as const };
const proposal = z.strictObject({ candidate: z.unknown() });

function officialDocument(document: RecipeProgramDocument) {
  const html = loadPage(document.body);
  const canonical = html('link[rel~="canonical" i]');
  if (
    html("base[href]").length ||
    canonical.length !== 1 ||
    !canonical.parent().is("head") ||
    canonical.attr("href") !== document.url
  )
    return;
  return html;
}

function normalizeDateStatement(value: string) {
  return normalizedText(value)
    .toLowerCase()
    .replace(/\s*[-–—]\s*/gu, "-");
}

function readDateStatement(value: string, prefix: string) {
  const statement = normalizeDateStatement(value);
  if (!statement.startsWith(prefix)) return;
  const parts = /^(\d{1,2})\.-(\d{1,2})\.(\d{1,2})\.(20\d{2})$/u.exec(
    statement.slice(prefix.length),
  );
  if (parts)
    return calendarInterval(Number(parts[4]), Number(parts[3]), Number(parts[1]), Number(parts[2]));
}

function readHomepageDate(html: CheerioAPI, prefix: string, year: number, scope: string) {
  const title = html("title");
  const excerpt = normalizedText(title.text());
  if (title.length !== 1 || !title.parent().is("head")) return;
  const normalizedPrefix = normalizeDateStatement(prefix);
  const interval = readDateStatement(excerpt, normalizedPrefix);
  const editorial = html(scope);
  if (interval?.year !== year || !usableEditorialBranch(html, editorial, year)) return;
  if (editorial.find("*").length >= MAX_SCOPED_EVIDENCE_ELEMENTS) return;
  const visible = copyVisibleDescendants(html, editorial);
  visible
    .find("*")
    .filter((_, node) => {
      const branch = html(node);
      return !isEditorialMarkup(html, branch) || !hasCurrentEditionMarkers(html, branch, year);
    })
    .remove();
  const nodes = visible.find("*").add(visible);
  const disagrees = (value: string) => {
    const dates = readDateStatement(value, normalizedPrefix);
    return dates && (dates.startDate !== interval.startDate || dates.endDate !== interval.endDate);
  };
  if (
    nodes.toArray().some((node) => {
      const box = html(node);
      if (!normalizeDateStatement(box.text()).includes(normalizedPrefix)) return false;
      return (
        disagrees(normalizedText(renderedTicketText(box))) ||
        box
          .contents()
          .toArray()
          .some((child) => child.type === "text" && disagrees(normalizedText(child.data)))
      );
    })
  )
    return;
  return { interval, excerpt };
}

function fieldEvidence(
  field: FieldEvidence["field"],
  document: RecipeProgramDocument,
  excerpt: string,
) {
  return {
    field,
    sourceUrl: document.url,
    observedAt: document.observedAt,
    contentHash: sha256Text(document.body),
    excerpt: excerpt.slice(0, 2000).toWellFormed(),
    adapter: "recipe-program",
  };
}

function proveFields(
  value: unknown,
  documents: RecipeProgramDocument[],
  authority: ComposedAuthority,
) {
  const { editionYear, allowedFields } = authority;
  const { titlePrefix, homepageDateScope, lineup, admission } =
    authority.evidenceAuthority.composedHtml;
  const [entry] = documents;
  const news = documents.find(({ stepId }) => stepId === lineup.role);
  const admissionPage = documents.find(({ stepId }) => stepId === admission.role);
  const fields = {
    startDate: entry,
    endDate: entry,
    headliners: news,
    lineup: news,
    status: news,
    ticketsUrl: admissionPage,
    ticketStatus: admissionPage,
    city: undefined,
  };
  const parsed = proposal.safeParse(value);
  if (!parsed.success || !entry) return invalidCapture;
  if (
    allowedFields.length !== composedFields.length ||
    composedFields.some((field) => !allowedFields.includes(field))
  )
    return blocked;

  const hashes = new Map(documents.map((document) => [document.url, sha256Text(document.body)]));
  const decoded = readProgramCandidate(parsed.data.candidate, entry, authority, (claim) => {
    // Historical whole-day bill programs attached partial status to the entry and used its clock for the child fields.
    const proof =
      claim.field === "status" && claim.sourceUrl === entry.url ? entry : fields[claim.field];
    return (
      proof?.url === claim.sourceUrl &&
      (claim.observedAt === proof.observedAt || claim.observedAt === entry.observedAt) &&
      (claim.contentHash === undefined || claim.contentHash === hashes.get(proof.url))
    );
  });
  if (decoded.status === "blocked") return decoded;
  if (decoded.status !== "decoded" || decoded.candidate.warnings.length > 0) return blocked;
  const { candidate } = decoded;
  if (new Set(candidate.evidence.map(({ field }) => field)).size !== candidate.evidence.length)
    return blocked;

  const homepage = officialDocument(entry);
  const date = homepage && readHomepageDate(homepage, titlePrefix, editionYear, homepageDateScope);
  if (
    !date ||
    date.interval.startDate !== candidate.startDate ||
    date.interval.endDate !== candidate.endDate
  )
    return blocked;
  const evidence = [
    fieldEvidence("startDate", entry, date.excerpt),
    fieldEvidence("endDate", entry, date.excerpt),
  ];
  if (news) {
    const article = officialDocument(news);
    const bill = article && readTextBill(article, date.interval, lineup);
    if (
      !bill ||
      candidate.status !== "partial" ||
      candidate.artistListMode !== "additive" ||
      candidate.lineupScope !== "announcement" ||
      !isDeepStrictEqual(bill.headliners, candidate.headliners) ||
      !isDeepStrictEqual(bill.lineup, candidate.lineup)
    )
      return blocked;
    evidence.push(
      fieldEvidence("headliners", news, [bill.excerpt, ...bill.headliners].join(" | ")),
      fieldEvidence("lineup", news, [bill.excerpt, ...bill.lineup].join(" | ")),
      fieldEvidence("status", news, bill.excerpt),
    );
  } else if (
    candidate.status !== undefined ||
    candidate.headliners ||
    candidate.lineup ||
    candidate.lineupScope ||
    candidate.artistListMode
  )
    return blocked;
  if (admissionPage) {
    const tickets = officialDocument(admissionPage);
    const proven = tickets && readOrdinaryPage(tickets, admissionPage.url, editionYear, admission);
    if (
      !proven ||
      candidate.ticketsUrl !== admissionPage.url ||
      proven.stock?.value !== candidate.ticketStatus
    )
      return blocked;
    evidence.push(fieldEvidence("ticketsUrl", admissionPage, proven.navigation));
    if (proven.stock)
      evidence.push(fieldEvidence("ticketStatus", admissionPage, proven.stock.excerpt));
  } else if (candidate.ticketsUrl !== undefined || candidate.ticketStatus !== undefined)
    return blocked;
  return { status: "verified" as const, candidate, verifiedEvidence: evidence };
}

/** Offline-only proof using the exact sealed capture set, approved roles and existing immutable guest. */
export async function verifySealedComposedProgramCandidate(
  capture: {
    binding: CaptureReplay[0];
    recipe: CaptureReplay[1];
    sha256: CaptureReplay[2];
    manifest: CaptureReplay[3];
    bodies: CaptureReplay[4];
    now: CaptureReplay[5];
    result?: CaptureReplay[6];
  },
  authority: ComposedAuthority,
) {
  const binding = recipeBinding.safeParse(capture.binding);
  const recipe = recipeProgram.safeParse(capture.recipe);
  const scope = composedHtmlCandidateAuthority.safeParse(authority.evidenceAuthority.composedHtml);
  if (
    !binding.success ||
    !recipe.success ||
    !scope.success ||
    !binding.data.linkedHtml ||
    binding.data.editionYear !== authority.editionYear ||
    binding.data.origin + binding.data.entryPath !== authority.sourceUrl
  )
    return invalidCapture;
  const roles = binding.data.linkedHtml.children.map(({ role }) => role);
  if (
    roles.length !== 2 ||
    !roles.includes(scope.data.lineup.role) ||
    !roles.includes(scope.data.admission.role)
  )
    return invalidCapture;
  const retained = verifySealedProgramCaptures(
    binding.data,
    recipe.data,
    capture.sha256,
    capture.manifest,
    capture.bodies,
    capture.now,
    capture.result,
  );
  if (retained.status !== "verified") return invalidCapture;
  if (
    retained.programOutcome &&
    (retained.programOutcome.status !== "candidate" || retained.programOutcome.diagnostic)
  )
    return blocked;
  const input = programCaptureInput(binding.data, retained.captures);
  const result = await runnerForBinding(binding.data)(recipe.data.source, input);
  if (
    result.status !== "parsed" ||
    (retained.programResult && !isDeepStrictEqual(result, retained.programResult))
  )
    return blocked;
  return proveFields(result.value, [...input.documents], {
    ...authority,
    evidenceAuthority: { composedHtml: scope.data },
  });
}
