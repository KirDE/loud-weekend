import { parse, type AnyNode, type FunctionDeclaration, type ObjectExpression } from "acorn";
import { z } from "zod";
import { programCaptureInputSchema, sha256Text } from "../recipes/capture.ts";
import { readClosedDateStatement } from "../recipes/date-range-evidence.ts";
import type { FieldEvidence } from "../types.ts";
import { readProgramCandidate, type ProgramCandidateAuthority } from "./candidate-result.ts";
import type { RecipeProgramDocument } from "./protocol.ts";

// Static inspection only follows ordinary HTML hosts whose children can render as text.
const visibleHostElement = z.enum([
  "address",
  "article",
  "aside",
  "div",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "main",
  "nav",
  "p",
  "section",
  "span",
  "time",
]);

export const linkedTextAuthority = z.strictObject({
  component: z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]{0,80}$/u),
  tag: visibleHostElement,
  className: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_-]{0,80}$/u),
  template: z
    .string()
    .max(200)
    .regex(/^[^{}]*\{range\}[^{}]+\{year\}[^{}]+\{city\}[^{}]*$/u),
});

const proposal = z.strictObject({
  candidate: z.unknown(),
  sourceProof: z
    .strictObject({
      document: z.literal("document-1"),
      statement: z.string().min(1).max(400),
    })
    .optional(),
});
const blocked = { status: "blocked", reason: "programCandidateEvidenceUnproven" } as const;
const fields = ["startDate", "endDate", "city"] as const;
const MAX_AST_NODES = 1_000;
type Authority = z.infer<typeof linkedTextAuthority>;

function propertyName(property: ObjectExpression["properties"][number]) {
  if (property.type !== "Property" || property.computed) return;
  if (property.key.type === "Identifier") return property.key.name;
  if (property.key.type === "Literal" && typeof property.key.value === "string")
    return property.key.value;
}

function readStaticStatement(body: string, { component, tag, className }: Authority) {
  try {
    const ast = parse(body, { ecmaVersion: "latest", sourceType: "module" });
    const components = ast.body.filter(
      (node): node is FunctionDeclaration =>
        node.type === "FunctionDeclaration" && node.id?.name === component,
    );
    if (components.length !== 1) return;
    const statements = components[0].body.body;
    const returned = statements.at(-1);
    if (
      returned?.type !== "ReturnStatement" ||
      !returned.argument ||
      statements
        .slice(0, -1)
        .some(({ type }) => type !== "VariableDeclaration" && type !== "ExpressionStatement")
    )
      return;
    const pending: AnyNode[] = [returned.argument];
    let visited = 0;
    let statement: string | undefined;
    while (pending.length) {
      const current = pending.pop()!;
      if (++visited > MAX_AST_NODES) return;
      if (current.type === "ArrayExpression") {
        for (const child of current.elements) if (child) pending.push(child);
        continue;
      }
      if (
        current.type !== "CallExpression" ||
        current.callee.type !== "MemberExpression" ||
        current.callee.computed ||
        current.callee.property.type !== "Identifier" ||
        !["jsx", "jsxs"].includes(current.callee.property.name)
      )
        continue;
      const [element, props] = current.arguments;
      if (
        element?.type !== "Literal" ||
        typeof element.value !== "string" ||
        !Object.hasOwn(visibleHostElement.enum, element.value) ||
        props?.type !== "ObjectExpression"
      )
        continue;
      const named = props.properties.map((property) => ({
        property,
        name: propertyName(property),
      }));
      const classes = named.filter(({ name }) => name === "className");
      const matches =
        element.value === tag &&
        classes.some(
          ({ property }) =>
            property.type === "Property" &&
            property.value.type === "Literal" &&
            property.value.value === className,
        );
      const [child, more] = named.filter(({ name }) => name === "children");
      const indirect = named.some(
        ({ name, property }) =>
          !name ||
          property.type !== "Property" ||
          property.kind !== "init" ||
          ["hidden", "inert", "aria-hidden", "style", "dangerouslySetInnerHTML"].includes(name),
      );
      if (matches) {
        if (
          classes.length !== 1 ||
          statement !== undefined ||
          indirect ||
          more ||
          named.some(({ name }) => name === "aria-label" || name === "aria-labelledby") ||
          child?.property.type !== "Property" ||
          child.property.value.type !== "Literal" ||
          typeof child.property.value.value !== "string"
        )
          return;
        statement = child.property.value.value;
      } else if (!indirect && !more && child?.property.type === "Property") {
        pending.push(child.property.value);
      }
    }
    return statement;
  } catch {
    // Invalid or unsupported JavaScript proves no static statement.
    return undefined;
  }
}

/** Source code is inspected only as data. The verified statement belongs to the sealed child. */
export function verifyProgramLinkedTextEvidence(
  value: unknown,
  parent: RecipeProgramDocument,
  child: RecipeProgramDocument | undefined,
  authority: ProgramCandidateAuthority,
  evidence: Authority,
) {
  const parsed = proposal.safeParse(value);
  if (!parsed.success) return blocked;
  const parentUrl = URL.parse(parent.url);
  if (
    !child ||
    child.stepId !== "document-1" ||
    child.format !== "text" ||
    parent.stepId !== "entry" ||
    parent.format !== "html" ||
    child.observedAt < parent.observedAt ||
    parentUrl?.protocol !== "https:" ||
    URL.parse(child.url)?.origin !== parentUrl.origin ||
    !programCaptureInputSchema.safeParse({
      url: child.url,
      format: child.format,
      observedAt: child.observedAt,
      body: child.body,
    }).success
  )
    return { status: "blocked", reason: "programCaptureMismatch" } as const;
  const decoded = readProgramCandidate(
    parsed.data.candidate,
    { url: parent.url, observedAt: child.observedAt },
    authority,
  );
  if (decoded.status !== "decoded") return decoded.status === "diagnostic" ? blocked : decoded;
  const { candidate } = decoded;
  if (
    authority.allowedFields.length !== fields.length ||
    fields.some((field) => !decoded.fields.includes(field)) ||
    !candidate.city ||
    !/^[\p{L}\p{M}][\p{L}\p{M} .'’-]{0,119}$/u.test(candidate.city)
  )
    return blocked;
  const statement = readStaticStatement(child.body, evidence);
  if (!statement || statement !== parsed.data.sourceProof?.statement) return blocked;
  const interval = readClosedDateStatement(statement, {
    format: "englishDottedRange",
    template: evidence.template.replace("{city}", candidate.city),
  });
  if (
    interval?.year !== authority.editionYear ||
    interval.startDate !== candidate.startDate ||
    interval.endDate !== candidate.endDate
  )
    return blocked;
  const contentHash = sha256Text(child.body);
  const verifiedEvidence: FieldEvidence[] = fields.map((field) => ({
    field,
    sourceUrl: child.url,
    observedAt: child.observedAt,
    contentHash,
    excerpt: statement,
    adapter: "recipe-program",
  }));
  return { status: "verified" as const, candidate, fields: decoded.fields, verifiedEvidence };
}
