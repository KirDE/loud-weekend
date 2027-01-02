import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SyntaxKind, type Node } from "typescript/ast";
import { API, type Symbol } from "typescript/sync";

const root = path.resolve(import.meta.dirname, "../..");
const slashes = (value: string) => value.replaceAll("\\", "/");

/** Values that name one festival, edition or registered source. */
const recordNames =
  /^(?:slug|(?:festival|source|edition)(?:Slug|Key|Id)|(?:festival|source|edition)Ids?)$/i;
/** Values that carry a page address. Only a literal address in them names a source. */
const addressNames =
  /^(?:url|href|host|hostname|origin|domain|\w+(?:Url|Host|Hostname|Origin|Domain))$/;
const address = /^(?:https?:\/\/)?((?:[a-z\d-]+\.)+[a-z]{2,})(?:[/:?#]|$)/;
/** Without a named subject, dotted event and file names must not read as hosts. */
const plainAddress = /^(?:https?:\/\/|(?:[a-z\d-]+\.)+(?!html$)[a-z]{2,5}(?:[/:?#]|$))/;
const patternHost = /(?:[a-z\d-]+\\\.)+[a-z]{2,}/gi;
const patternSyntax = /\[[^\]]*\]|\\.|\{[^}]*\}/g;
const equality = new Set([
  SyntaxKind.EqualsEqualsToken,
  SyntaxKind.EqualsEqualsEqualsToken,
  SyntaxKind.ExclamationEqualsToken,
  SyntaxKind.ExclamationEqualsEqualsToken,
]);
const wrappers = new Set([
  SyntaxKind.ParenthesizedExpression,
  SyntaxKind.AsExpression,
  SyntaxKind.SatisfiesExpression,
  SyntaxKind.NonNullExpression,
  SyntaxKind.AwaitExpression,
]);
const lookups = new Set(["includes", "has", "get", "indexOf", "hasOwn"]);
const textTests = new Set(["startsWith", "endsWith", "includes", "match", "search", "test"]);

type Identity = "record" | "address" | undefined;
// The AST types every property per node kind; a scanner reads them structurally.
type Loose = Node & Record<string, any>; // oxlint-disable-line typescript/no-explicit-any

/**
 * Type-check the import closure of the given entry files and report every place that selects
 * behaviour by a literal festival, edition or source identity, also through a constant,
 * an alias or a parameter. `allowed` lists the platform hosts and values a rule may name.
 */
export async function identityBranches(entries: string[], allowed: readonly string[] = []) {
  const directory = await mkdtemp(path.join(tmpdir(), "identity-branches-"));
  const config = path.join(directory, "tsconfig.json");
  await writeFile(
    config,
    JSON.stringify({
      extends: slashes(path.join(root, "tsconfig.json")),
      compilerOptions: { allowJs: true, incremental: false, plugins: [], types: [] },
      files: entries.map((file) => slashes(path.resolve(root, file))),
      include: [],
    }),
  );
  const api = new API({ cwd: root });
  try {
    const [project] = api.createSnapshot({ openProjects: [slashes(config)] }).getProjects();
    const { program, checker } = project;
    const files = program
      .getSourceFileNames()
      .map(slashes)
      .filter((file) => !file.includes("/node_modules/") && !file.endsWith(".d.ts"))
      .filter((file) => !file.startsWith("bundled:"));
    const parameters = new Set<number>();
    const findings = new Set<string>();

    const types = new Map<Loose, unknown>();
    const symbols = new Map<Loose, Symbol | undefined>();
    const symbolOf = (node: Loose) =>
      symbols.getOrInsertComputed(node, () => {
        const symbol = checker.getSymbolAtLocation(node);
        if (!symbol?.declarations.some(({ kind }) => importKinds.has(kind))) return symbol;
        return checker.getAliasedSymbol(symbol);
      });
    const declarationOf = (node: Loose) =>
      symbolOf(node)?.declarations[0]?.resolve(project) as Loose | undefined;
    const named = (name = ""): Identity =>
      recordNames.test(name) ? "record" : addressNames.test(name) ? "address" : undefined;

    function identity(node: Loose | undefined, depth = 0): Identity {
      if (!node || depth > 8) return;
      if (wrappers.has(node.kind)) return identity(node.expression, depth);
      if (node.kind === SyntaxKind.PropertyAccessExpression) return named(node.name.text);
      if (node.kind === SyntaxKind.ElementAccessExpression)
        return named(node.argumentExpression?.text);
      if (node.kind === SyntaxKind.CallExpression) {
        const { expression, arguments: args } = node;
        if (expression.kind === SyntaxKind.PropertyAccessExpression)
          return /^(?:to|trim|normalize|replace|slice)/.test(expression.name.text)
            ? identity(expression.expression, depth + 1)
            : undefined;
        return expression.text === "String" ? identity(args[0], depth + 1) : undefined;
      }
      if (node.kind === SyntaxKind.TemplateExpression)
        return node.templateSpans
          .map((span: Loose) => identity(span.expression, depth + 1))
          .find(Boolean);
      if (node.kind === SyntaxKind.BinaryExpression)
        return node.operatorToken.kind === SyntaxKind.QuestionQuestionToken ||
          node.operatorToken.kind === SyntaxKind.BarBarToken
          ? (identity(node.left, depth + 1) ?? identity(node.right, depth + 1))
          : undefined;
      if (node.kind !== SyntaxKind.Identifier) return;
      const direct = named(node.text);
      if (direct) return direct;
      const symbol = symbolOf(node);
      if (symbol && parameters.has(symbol.id)) return "record";
      const declaration = symbol?.declarations[0]?.resolve(project) as Loose | undefined;
      if (declaration?.kind === SyntaxKind.BindingElement)
        return named(declaration.propertyName?.text);
      if (declaration?.kind === SyntaxKind.VariableDeclaration)
        return identity(declaration.initializer, depth + 1);
    }

    /** The literal values an expression can have, also through constants and their types. */
    function literals(node: Loose | undefined): string[] {
      if (!node || otherValues.has(node.kind) || node.text === "undefined") return [];
      if (wrappers.has(node.kind)) return literals(node.expression);
      if (typeof node.text === "string" && isText(node)) return [node.text];
      if (node.kind === SyntaxKind.TemplateExpression)
        return [node.head.text, ...node.templateSpans.map((span: Loose) => span.literal.text)];
      const type = types.getOrInsertComputed(node, () => checker.getTypeAtLocation(node)) as
        Loose | undefined;
      const values = type?.getTypes?.() ?? [type];
      return values.flatMap((item: Loose | undefined) =>
        typeof item?.value === "string" ? [item.value] : [],
      );
    }

    /** Members of an array, Set, Map or object literal, also behind a constant or an import. */
    function members(node: Loose | undefined, depth = 0): string[] {
      if (!node || depth > 8) return [];
      if (wrappers.has(node.kind)) return members(node.expression, depth);
      if (node.kind === SyntaxKind.Identifier)
        return members(declarationOf(node)?.initializer, depth + 1);
      if (node.kind === SyntaxKind.CallExpression || node.kind === SyntaxKind.NewExpression)
        return (node.arguments ?? []).flatMap((item: Loose) => members(item, depth + 1));
      if (node.kind === SyntaxKind.ArrayLiteralExpression)
        return node.elements.flatMap((item: Loose) =>
          item.kind === SyntaxKind.ArrayLiteralExpression
            ? literals(item.elements[0])
            : literals(item.kind === SyntaxKind.SpreadElement ? undefined : item),
        );
      if (node.kind === SyntaxKind.ObjectLiteralExpression)
        return node.properties.flatMap(({ name }: Loose) =>
          typeof name?.text === "string" ? [name.text] : [],
        );
      return [];
    }

    const definition = (node: Loose | undefined): Loose | undefined =>
      node?.kind === SyntaxKind.Identifier ? declarationOf(node)?.initializer : node;
    const permitted = (value: string) =>
      allowed.some((item) => value === item || value.endsWith("." + item));
    const naming = (kind: Identity, values: string[]) =>
      values.find((value) => {
        const host = address.exec(value)?.[1];
        if (host && (kind || plainAddress.test(value))) return !permitted(host);
        return kind === "record" && /[a-z]/i.test(value) && !permitted(value);
      });
    const report = (file: string, source: Loose, node: Loose, value?: string) => {
      if (value === undefined) return;
      const line = source.text.slice(0, node.end).split("\n").length;
      findings.add(`${file}:${line} ${value}`);
    };

    const selections: { node: Loose; file: string; source: Loose }[] = [];
    for (const name of files) {
      const source = program.getSourceFile(name) as unknown as Loose;
      const file = path.posix.relative(slashes(root), name);
      const walk = (node: Loose) => {
        if (selecting.has(node.kind)) selections.push({ node, file, source });
        node.forEachChild((child: Node) => walk(child as Loose));
      };
      walk(source);
    }
    // One question about all compared values is much faster than one for each of them.
    const compared = selections.flatMap(({ node: { left, right, operatorToken } }) =>
      equality.has(operatorToken?.kind) ? [left, right] : [],
    );
    checker.getTypeAtLocation(compared).forEach((type, index) => types.set(compared[index], type));
    const helperCalls = selections
      .map(({ node }) => node)
      .filter(
        ({ kind, expression }) =>
          kind === SyntaxKind.CallExpression && expression.kind === SyntaxKind.Identifier,
      );

    // A helper that receives an identity compares the same identity under another name.
    for (let size = -1; size < parameters.size;) {
      size = parameters.size;
      for (const node of helperCalls) {
        const kinds = node.arguments.map((item: Loose) => identity(item));
        if (!kinds.includes("record")) continue;
        const declaration = declarationOf(node.expression);
        const target = declaration?.initializer ?? declaration;
        kinds.forEach((kind: Identity, index: number) => {
          const name = target?.parameters?.[index]?.name;
          const symbol =
            kind === "record" && name?.kind === SyntaxKind.Identifier && symbolOf(name);
          if (symbol) parameters.add(symbol.id);
        });
      }
    }

    for (const { node, file, source } of selections) {
      // The name of the subject can take a question to the compiler, so only values that matter need it.
      const found = (subject: Loose | undefined, values: string[]) => {
        if (values.some((value) => /[a-z]/i.test(value)))
          report(file, source, node, naming(identity(subject), values));
      };
      if (node.kind === SyntaxKind.BinaryExpression) {
        const { left, right, operatorToken } = node;
        if (equality.has(operatorToken.kind)) {
          found(left, literals(right));
          found(right, literals(left));
        } else if (operatorToken.kind === SyntaxKind.InKeyword) found(left, members(right));
      } else if (node.kind === SyntaxKind.SwitchStatement) {
        const clauses = node.caseBlock.clauses.map(({ expression }: Loose) => expression);
        found(node.expression, clauses.flatMap(literals));
      } else if (node.kind === SyntaxKind.ElementAccessExpression)
        found(node.argumentExpression, members(node.expression));
      else if (
        node.kind === SyntaxKind.CallExpression &&
        node.expression.kind === SyntaxKind.PropertyAccessExpression
      ) {
        const { expression: receiver, name } = node.expression;
        const [first, second] = node.arguments;
        if (lookups.has(name.text)) {
          found(first, members(receiver));
          if (name.text === "hasOwn") found(second, members(first));
        }
        if (textTests.has(name.text)) {
          found(receiver, literals(first));
          for (const [pattern, subject] of [
            [receiver, first],
            [first, receiver],
          ]) {
            const kind = identity(subject);
            const regex = definition(pattern);
            if (!kind || regex?.kind !== SyntaxKind.RegularExpressionLiteral) continue;
            const body = regex.text.slice(1, regex.text.lastIndexOf("/"));
            const hosts = [...body.matchAll(patternHost)].map(([host]) => host);
            const names =
              hosts.some((host) => !permitted(host.replaceAll("\\", ""))) ||
              (kind === "record" && /[a-z]{3,}/i.test(body.replace(patternSyntax, " ")));
            if (names) report(file, source, node, body);
          }
        }
      }
    }
    return {
      files: files.map((file) => path.posix.relative(slashes(root), file)).sort(),
      findings: [...findings].sort(),
    };
  } finally {
    api.close();
    await rm(directory, { recursive: true, force: true });
  }
}

const otherValues = new Set([
  SyntaxKind.NumericLiteral,
  SyntaxKind.NullKeyword,
  SyntaxKind.TrueKeyword,
  SyntaxKind.FalseKeyword,
  SyntaxKind.ArrowFunction,
  SyntaxKind.RegularExpressionLiteral,
  SyntaxKind.ObjectLiteralExpression,
]);
/** The only nodes that can select behaviour. */
const selecting = new Set([
  SyntaxKind.BinaryExpression,
  SyntaxKind.CallExpression,
  SyntaxKind.ElementAccessExpression,
  SyntaxKind.SwitchStatement,
]);
const importKinds = new Set([
  SyntaxKind.ImportSpecifier,
  SyntaxKind.ImportClause,
  SyntaxKind.NamespaceImport,
  SyntaxKind.ExportSpecifier,
]);
const isText = ({ kind }: Node) =>
  kind === SyntaxKind.StringLiteral || kind === SyntaxKind.NoSubstitutionTemplateLiteral;
