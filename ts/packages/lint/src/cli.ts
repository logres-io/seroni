#!/usr/bin/env node
import path from "node:path";
import { lintProject } from "./lint.ts";
import { modulesCommand } from "./modules/command.ts";
import { RULES } from "./rules.ts";

// seroni-lint [tsconfig.json ...]: the type check and the framework's rules, in one pass over the sources.
// Exit code 0: nothing found; 1: a finding or a type error; 2: wrong use.
// seroni-lint modules: the module boundaries of modules.yaml, a check of its own (modules/command.ts).
const args = process.argv.slice(2);
if (args[0] === "modules") {
  const outcome = modulesCommand(args.slice(1));
  process.stdout.write(outcome.stdout);
  process.stderr.write(outcome.stderr);
  process.exitCode = outcome.code;
} else if (args.some((a) => a.startsWith("-"))) {
  const rules = RULES.map((r) => `  ${r.name.padEnd(21)} ${r.summary}`).join("\n");
  process.stdout.write(
    `usage: seroni-lint [tsconfig.json ...]   (default: ./tsconfig.json)\n       seroni-lint modules [--help]        the module boundaries of modules.yaml\n\n${rules}\n\nTo accept a finding: // seroni-lint-ignore <rule>: <why>, on its line or the line above.\n`,
  );
  process.exitCode = args.includes("--help") || args.includes("-h") ? 0 : 2;
} else {
  const lines: string[] = [];
  let found = 0;
  for (const project of args.length > 0 ? args : ["tsconfig.json"]) {
    const report = lintProject(project);
    if (report.compileErrors !== "") {
      lines.push(report.compileErrors);
      process.exitCode = 1;
    }
    for (const f of report.findings) {
      lines.push(`${path.relative(process.cwd(), f.file)}:${f.line}:${f.column}: ${f.rule}: ${f.message}`);
    }
    found += report.findings.length;
  }
  if (found > 0) {
    lines.push(`${found} found. To accept one: // seroni-lint-ignore <rule>: <why>, on its line or the line above.`);
    process.exitCode = 1;
  }
  if (lines.length > 0) process.stdout.write(`${lines.join("\n")}\n`);
}
