import path from "node:path";
import ts from "typescript";
import { Meaning, walk } from "./meaning.ts";
import { RULES } from "./rules.ts";

export interface Finding {
  readonly rule: string;
  /** Absolute path. */
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

export interface LintReport {
  readonly findings: readonly Finding[];
  /** The compiler's text about the projects that do not compile, or `""`. Their rules were not checked. */
  readonly compileErrors: string;
}

/**
 * Checks the framework's rules over the project of a `tsconfig.json`, and over the projects it
 * refers to when it has no files of its own. Files under a `test` directory and `*.test.ts` files are
 * left out. The rules of a project that does not compile are not checked: they read types, and would
 * find nothing where a type is unknown.
 */
export function lintProject(configPath: string): LintReport {
  const root = ts.sys.fileExists(configPath) ? configPath : path.join(configPath, "tsconfig.json");
  const findings: Finding[] = [];
  const failures: string[] = [];
  const seen = new Set<string>();
  const visit = (config: string): void => {
    const file = path.resolve(config);
    if (seen.has(file)) return;
    seen.add(file);
    const parsed = ts.getParsedCommandLineOfConfigFile(file, { noEmit: true }, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (d) => void failures.push(textOf([d])),
    });
    if (parsed === undefined) return;
    if (parsed.fileNames.length === 0 && (parsed.projectReferences ?? []).length > 0) {
      for (const r of parsed.projectReferences ?? []) visit(ts.resolveProjectReferencePath(r));
      return;
    }
    const program = ts.createProgram({
      rootNames: parsed.fileNames,
      options: parsed.options,
      ...(parsed.projectReferences !== undefined ? { projectReferences: parsed.projectReferences } : {}),
    });
    const problems = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)];
    if (problems.length > 0) failures.push(textOf(problems));
    else findings.push(...lintProgram(program, path.dirname(file)));
  };
  visit(root);
  return { findings, compileErrors: failures.join("\n") };
}

function textOf(problems: readonly ts.Diagnostic[]): string {
  return ts
    .formatDiagnostics(problems, { getCanonicalFileName: (f) => f, getCurrentDirectory: ts.sys.getCurrentDirectory, getNewLine: () => "\n" })
    .trimEnd();
}

function isTest(file: string, root: string): boolean {
  const parts = path.relative(root, file).split(path.sep);
  return parts.slice(0, -1).some((p) => p === "test" || p === "tests") || /\.(test|spec)\.[cm]?tsx?$/.test(file);
}

function lintProgram(program: ts.Program, root: string): readonly Finding[] {
  const meaning = new Meaning(program.getTypeChecker());
  const findings: Finding[] = [];
  const sources = program
    .getSourceFiles()
    .filter((f) => !f.isDeclarationFile && !program.isSourceFileFromExternalLibrary(f) && !isTest(f.fileName, root));
  for (const source of sources) {
    for (const rule of RULES) {
      const context = {
        meaning,
        package: meaning.packageOf(source.fileName),
        report: (node: ts.Node, message: string): void => {
          // a rule that follows a call may report in another file of the project
          const at = node.getSourceFile();
          const { line, character } = at.getLineAndCharacterOfPosition(node.getStart(at));
          findings.push({ rule: rule.name, file: at.fileName, line: line + 1, column: character + 1, message });
        },
      };
      walk(source, (node) => rule.check(node, context));
    }
  }
  const order = (a: Finding, b: Finding): number => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column;
  return withAccepted(onePerPlace(findings), sources).sort(order);
}

function onePerPlace(findings: readonly Finding[]): readonly Finding[] {
  const clockRules = new Set(["workflow-determinism", "injected-clock"]);
  const kept = new Map<string, Finding>();
  for (const f of findings) {
    const key = `${f.file}:${f.line}:${f.column}:${clockRules.has(f.rule) ? "clock" : f.rule}`;
    const other = kept.get(key);
    if (other === undefined || (other.rule === "injected-clock" && f.rule === "workflow-determinism")) kept.set(key, f);
  }
  return [...kept.values()];
}

const ACCEPT = /\/\/\s*seroni-lint-ignore\b(?:\s+([a-z-]+)\s*(?::\s*(\S.*))?)?/;

/** Leaves out what a `// seroni-lint-ignore <rule>: <reason>` on the line, or on the line above, accepts. */
function withAccepted(findings: readonly Finding[], sources: readonly ts.SourceFile[]): Finding[] {
  const left = new Set(findings);
  const faults: Finding[] = [];
  for (const source of sources) {
    const starts = source.getLineStarts();
    source.text.split("\n").forEach((text, i) => {
      const found = ACCEPT.exec(text);
      // a doc comment or a text may speak of it
      if (found === null || /^\s*(\/\*|\*)/.test(text) || isInText(source, (starts[i] ?? 0) + found.index)) return;
      const [, rule, reason] = found;
      const fault = (message: string): void =>
        void faults.push({ rule: "ignore", file: source.fileName, line: i + 1, column: found.index + 1, message });
      if (rule === undefined || reason === undefined) {
        fault("write it as // seroni-lint-ignore <rule>: <why this is right here>");
        return;
      }
      const line = text.slice(0, found.index).trim() === "" ? i + 2 : i + 1;
      const accepted = findings.filter((f) => f.file === source.fileName && f.line === line && f.rule === rule);
      accepted.forEach((f) => left.delete(f));
      if (accepted.length === 0) fault(`${rule} finds nothing here; take the comment out`);
    });
  }
  return [...left, ...faults];
}

function isInText(source: ts.SourceFile, position: number): boolean {
  let inside = false;
  walk(source, (n) => {
    if (n.pos > position || n.end <= position) return false;
    const text = ts.isStringLiteralLike(n) || ts.isRegularExpressionLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddleOrTemplateTail(n);
    inside ||= text && n.getStart(source) < position;
    return true;
  });
  return inside;
}
