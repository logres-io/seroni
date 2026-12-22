// `seroni-lint modules`: the check, and the baseline (docs/contracts/module-boundaries.md section 5).
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { err, ok, type Result } from "@seroni/core";
import { compareBaseline, findFindings, type Finding } from "./check.ts";
import { CONFIG_FILE, parseConfig } from "./config.ts";
import { readSources } from "./source.ts";

export const BASELINE_FILE = "modules.baseline";

const USAGE = `usage: seroni-lint modules [--dir <directory of modules.yaml>] [--baseline [--accept-new]]

Without --baseline: fails on a finding that modules.baseline does not hold, and on a line of it that is fixed.
--baseline removes the fixed findings from modules.baseline; --accept-new also adds the new ones.
Exit code 0: the boundaries hold; 1: findings; 2: the check could not run.
`;

const BASELINE_HEADER = `# Findings of the module boundary check that existed when it was introduced. This file only shrinks:
# fix one, then run "seroni-lint modules --baseline". Do not add a line to get past the check.
`;

interface Options {
  readonly dir: string;
  readonly baseline: boolean;
  readonly acceptNew: boolean;
}

type Arguments = { readonly kind: "run"; readonly options: Options } | { readonly kind: "help" } | { readonly kind: "wrong"; readonly why: string };

function parseArguments(args: readonly string[]): Arguments {
  let dir = ".";
  let baseline = false;
  let acceptNew = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") return { kind: "help" };
    if (arg === "--baseline") baseline = true;
    else if (arg === "--accept-new") acceptNew = true;
    else if (arg.startsWith("--dir=")) dir = arg.slice("--dir=".length);
    else if (arg === "--dir" && args[i + 1] !== undefined) dir = args[++i]!;
    else return { kind: "wrong", why: `unexpected argument "${arg}"` };
  }
  if (acceptNew && !baseline) return { kind: "wrong", why: "--accept-new goes with --baseline" };
  return { kind: "run", options: { dir, baseline, acceptNew } };
}

function findingsOf(dir: string): Result<readonly Finding[], string> {
  const config = parseConfig(readFileSync(path.join(dir, CONFIG_FILE), "utf8"));
  if (!config.ok) return config;
  const sources = readSources(dir);
  if (!sources.ok) return sources;
  return findFindings(dir, config.value, sources.value);
}

function readBaseline(dir: string): Result<readonly string[], string> {
  try {
    const lines = readFileSync(path.join(dir, BASELINE_FILE), "utf8").split("\n");
    return ok(lines.map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#")));
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return ok([]);
    return err(String(cause));
  }
}

/** Writes the keys, or removes the file when there are none left. */
function writeBaseline(dir: string, keys: readonly string[]): void {
  const file = path.join(dir, BASELINE_FILE);
  if (keys.length === 0) rmSync(file, { force: true });
  else writeFileSync(file, `${BASELINE_HEADER}${[...new Set(keys)].sort().join("\n")}\n`);
}

export interface Outcome {
  readonly code: 0 | 1 | 2;
  readonly stdout: string;
  readonly stderr: string;
}

const failed = (why: string): Outcome => ({ code: 2, stdout: "", stderr: `seroni-lint modules: ${why}\n` });

function run(options: Options): Outcome {
  const found = findingsOf(options.dir);
  if (!found.ok) return failed(found.error);
  const baseline = readBaseline(options.dir);
  if (!baseline.ok) return failed(baseline.error);
  const { fresh, fixed } = compareBaseline(found.value, baseline.value);

  if (!options.baseline) {
    if (fresh.length + fixed.length === 0) {
      return { code: 0, stdout: `module boundaries hold (${baseline.value.length} old findings in the baseline)\n`, stderr: "" };
    }
    const lines = [
      ...fresh.map((f) => f.detail),
      ...fixed.map((key) => `${BASELINE_FILE}: "${key}" is fixed; remove it (seroni-lint modules --baseline)`),
      `${fresh.length} new, ${fixed.length} fixed but still in the baseline`,
    ];
    return { code: 1, stdout: `${lines.join("\n")}\n`, stderr: "" };
  }

  const gone = new Set(fixed);
  const keep = baseline.value.filter((key) => !gone.has(key));
  const refused: string[] = [];
  for (const f of fresh) {
    if (f.recordable && options.acceptNew) keep.push(f.key);
    else refused.push(f.detail);
  }
  writeBaseline(options.dir, keep);
  const summary = `${BASELINE_FILE}: ${new Set(keep).size} findings, ${fixed.length} removed, ${refused.length} not added`;
  return { code: refused.length === 0 ? 0 : 1, stdout: `${[...refused, summary].join("\n")}\n`, stderr: "" };
}

/** The command, with the arguments after `modules`. */
export function modulesCommand(args: readonly string[]): Outcome {
  const parsed = parseArguments(args);
  switch (parsed.kind) {
    case "help":
      return { code: 0, stdout: USAGE, stderr: "" };
    case "wrong":
      return { code: 2, stdout: "", stderr: `seroni-lint modules: ${parsed.why}\n${USAGE}` };
    case "run":
      try {
        return run(parsed.options);
      } catch (cause) {
        // a file or directory that cannot be read: the check could not run
        return failed(cause instanceof Error ? cause.message : String(cause));
      }
  }
}
