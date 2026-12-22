// The units of a TypeScript application (contract section 6): the files of its tsconfig.json and what they import
// of each other, type-only imports included, the SQL written in their strings and the tables named to Kysely. Nothing is type-checked here.
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { err, ok, type Result } from "@seroni/core";
import ts from "typescript";
import { isSkippedDirectory, type Application, type Import, type Mention, type Statement, type Unit } from "./check.ts";
import { tableMentions } from "./kysely.ts";
import { isStatement } from "./sql.ts";

/** `file` relative to `dir` with `/`, or undefined when it is not one the check reads. */
function checked(dir: string, file: string): string | undefined {
  const relative = path.relative(dir, file).split(path.sep).join("/");
  if (relative === "" || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) return undefined;
  const parts = relative.split("/");
  const name = parts.pop() ?? "";
  if (parts.some(isSkippedDirectory) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(name)) return undefined;
  return /\.[cm]?[jt]sx?$/.test(name) ? relative : undefined;
}

const DECLARATION = /\.d(\.\w+)?\.[cm]?ts$/;

const unitOf = (relative: string): string => relative.replace(/(\.d)?\.[cm]?[jt]sx?$/, "");

interface Pending {
  readonly file: string;
  readonly options: ts.CompilerOptions;
}

/** The files of `tsconfig.json` and of the projects it refers to, declaration files left out. */
function projectFiles(dir: string): Result<readonly Pending[], string> {
  const root = path.join(dir, "tsconfig.json");
  if (!ts.sys.fileExists(root)) return err(`${root} is not there`);
  const files: Pending[] = [];
  const problems: ts.Diagnostic[] = [];
  const seen = new Set<string>();
  const visit = (config: string): void => {
    const file = path.resolve(config);
    if (seen.has(file)) return;
    seen.add(file);
    const parsed = ts.getParsedCommandLineOfConfigFile(file, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (d) => void problems.push(d) });
    if (parsed === undefined) return;
    // 18002 and 18003: a project that only refers to others has no files of its own
    problems.push(...parsed.errors.filter((d) => d.code !== 18002 && d.code !== 18003));
    for (const name of parsed.fileNames) if (!DECLARATION.test(name)) files.push({ file: name, options: parsed.options });
    for (const r of parsed.projectReferences ?? []) visit(ts.resolveProjectReferencePath(r));
  };
  visit(root);
  if (problems.length > 0) return err(problems.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n"));
  return ok(files);
}

interface Specifier {
  readonly node: ts.StringLiteralLike;
  /** `import()` is resolved as ESM whatever the file is. */
  readonly dynamic: boolean;
}

/** The module a node names: an import, a re-export, `import()` with a literal, or `import("x").T` in a type. */
function specifierOf(node: ts.Node): Specifier | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    const from = node.moduleSpecifier;
    return from !== undefined && ts.isStringLiteral(from) ? { node: from, dynamic: false } : undefined;
  }
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    const first = node.arguments[0];
    return first !== undefined && ts.isStringLiteralLike(first) ? { node: first, dynamic: true } : undefined;
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
    return { node: node.argument.literal, dynamic: false };
  }
  if (ts.isExternalModuleReference(node) && ts.isStringLiteral(node.expression)) return { node: node.expression, dynamic: false };
  return undefined;
}

interface Text {
  readonly text: string;
  /** The parts that are no literal. Each stands as a space in the text, and is read on its own. */
  readonly holes: readonly ts.Node[];
}

/** The text of a string or template literal, or of several joined with `+`. */
function textOf(node: ts.Expression): Text | undefined {
  if (ts.isStringLiteralLike(node)) return { text: node.text, holes: [] };
  if (ts.isTemplateExpression(node)) {
    return {
      text: node.templateSpans.reduce((text, span) => `${text} ${span.literal.text}`, node.head.text),
      holes: node.templateSpans.map((span) => span.expression),
    };
  }
  if (ts.isParenthesizedExpression(node)) return textOf(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = textOf(node.left);
    const right = textOf(node.right);
    if (left === undefined && right === undefined) return undefined;
    return {
      text: (left?.text ?? " ") + (right?.text ?? " "),
      holes: [...(left?.holes ?? [node.left]), ...(right?.holes ?? [node.right])],
    };
  }
  return undefined;
}

/** Whether the file says it is generated: its statements repeat what was read at the source. */
function isGenerated(source: ts.SourceFile): boolean {
  const head = source.text.slice(0, source.getStart());
  return /Code generated .* DO NOT EDIT|@generated/.test(head);
}

/** The first syntax error of a file: one that does not parse would hide what it imports. */
function syntaxError(file: string, text: string): string | undefined {
  if (DECLARATION.test(file)) return undefined; // the compiler transpiles no declaration file
  const compilerOptions: ts.CompilerOptions = { target: ts.ScriptTarget.ESNext, jsx: ts.JsxEmit.Preserve };
  const { diagnostics } = ts.transpileModule(text, { fileName: file, reportDiagnostics: true, compilerOptions });
  const first = diagnostics?.find((d) => d.category === ts.DiagnosticCategory.Error);
  return first === undefined ? undefined : ts.flattenDiagnosticMessageText(first.messageText, "\n");
}

/** Reads the application in `dir`. */
export function readSources(dir: string): Result<Application, string> {
  const top = realpathSync(dir);
  const project = projectFiles(top);
  if (!project.ok) return project;

  const units = new Map<string, { dir: string; imports: Import[] }>();
  const statements: Statement[] = [];
  const mentions: Mention[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  const caches = new Map<ts.CompilerOptions, ts.ModuleResolutionCache>();
  // what is imported and lies in the application is read too, so that no unit is reached unplaced
  const queue: Pending[] = [...project.value];

  for (const { file, options } of queue) {
    const relative = checked(top, file);
    if (relative === undefined || seen.has(relative)) continue;
    seen.add(relative);

    let cache = caches.get(options);
    if (cache === undefined) {
      cache = ts.createModuleResolutionCache(top, (f) => f, options);
      caches.set(options, cache);
    }
    const text = readFileSync(file, "utf8");
    const broken = syntaxError(file, text);
    if (broken !== undefined) {
      problems.push(`${relative}: ${broken}`);
      continue;
    }
    const format = ts.getImpliedNodeFormatForFile(file, cache.getPackageJsonInfoCache(), ts.sys, options);
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true);
    const name = unitOf(relative);
    const unitDir = path.posix.dirname(relative);
    let unit = units.get(name);
    if (unit === undefined) {
      unit = { dir: unitDir, imports: [] };
      units.set(name, unit);
    }
    const imports = unit.imports;
    const generated = isGenerated(source);
    const lineOf = (node: ts.Node): number => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

    const follow = ({ node, dynamic }: Specifier): void => {
      const mode = dynamic ? ts.ModuleKind.ESNext : format;
      const resolved = ts.resolveModuleName(node.text, file, options, ts.sys, cache, undefined, mode).resolvedModule;
      if (resolved === undefined) {
        // a relative file that is no code (a .sql or .css asset) is there; anything else would be an edge not seen
        if (/^\.\.?(\/|$)/.test(node.text) && !statSync(path.resolve(path.dirname(file), node.text), { throwIfNoEntry: false })?.isFile()) {
          problems.push(`${relative}:${lineOf(node)}: cannot resolve "${node.text}"`);
        }
        return;
      }
      const target = checked(top, resolved.resolvedFileName);
      if (target === undefined) return;
      imports.push({ unit: unitOf(target), dir: path.posix.dirname(target), at: `${relative}:${lineOf(node)}` });
      queue.push({ file: resolved.resolvedFileName, options });
    };

    const read = (node: ts.Node): void => {
      const specifier = specifierOf(node);
      if (specifier !== undefined) follow(specifier);
      if (!generated && ts.isExpression(node)) {
        const literal = textOf(node);
        if (literal !== undefined) {
          if (isStatement(literal.text)) statements.push({ unit: name, dir: unitDir, file: relative, sql: literal.text, line: lineOf(node) });
          literal.holes.forEach(read);
          return;
        }
      }
      ts.forEachChild(node, read);
    };
    read(source);
    if (!generated) for (const m of tableMentions(source)) mentions.push({ ...m, unit: name, dir: unitDir, file: relative });
  }
  if (problems.length > 0) return err(problems.join("\n"));
  if (units.size === 0) return err(`${top}: tsconfig.json names no source file in this directory`);
  const list: Unit[] = [...units.keys()].sort().map((name) => ({ name, ...units.get(name)! }));
  return ok({ units: list, statements, mentions });
}
