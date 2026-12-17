import { describeOperation, type Node } from "@seroni/openapi";
import { MAX_TOOLS, toolProblems, type Tool } from "./tool.ts";

/** One path or query parameter of an operation. */
export interface ParamSpec {
  readonly name: string;
  readonly inPath: boolean;
  readonly list: boolean;
}

/** A tool as the endpoint serves it: what `tools/list` answers and what a call needs. */
export interface ToolSpec {
  readonly tool: Tool;
  readonly permission: string;
  readonly operationId: string;
  readonly params: readonly ParamSpec[];
  readonly hasBody: boolean;
  readonly hasOutput: boolean;
  /** The tool as `tools/list` answers it. */
  readonly listed: Readonly<Record<string, unknown>>;
}

const COMPONENT = "#/components/schemas/";
const DEFS = "#/$defs/";

function isNode(v: unknown): v is Node {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Points every reference to a component of the document at the schema's own `$defs`. */
function localRefs(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(localRefs);
  if (!isNode(v)) return v;
  const out: Node = {};
  for (const [k, x] of Object.entries(v)) {
    out[k] = k === "$ref" && typeof x === "string" && x.startsWith(COMPONENT) ? `${DEFS}${x.slice(COMPONENT.length)}` : localRefs(x);
  }
  return out;
}

function refsOf(v: unknown, into: string[]): void {
  if (Array.isArray(v)) {
    for (const x of v) refsOf(x, into);
  } else if (isNode(v)) {
    for (const [k, x] of Object.entries(v)) {
      if (k === "$ref" && typeof x === "string" && x.startsWith(DEFS)) into.push(x.slice(DEFS.length));
      else refsOf(x, into);
    }
  }
}

/** Appends the `$defs` member holding every component the (localised) schema reaches, by name. */
function withDefs(root: Node, components: Readonly<Record<string, Node>>): Node | string {
  const defs = new Map<string, unknown>();
  const pending: string[] = [];
  refsOf(root, pending);
  while (pending.length > 0) {
    const name = pending.shift() as string;
    if (defs.has(name)) continue;
    const c = components[name];
    if (c === undefined) return `the document has no schema named '${name}'`;
    const local = localRefs(c);
    defs.set(name, local);
    refsOf(local, pending);
  }
  if (defs.size === 0) return root;
  const sorted: Node = {};
  for (const n of [...defs.keys()].sort()) sorted[n] = defs.get(n);
  return { ...root, $defs: sorted };
}

function describe(t: Tool): { spec: ToolSpec } | { problems: string[] } {
  const op = t.operation;
  const model = describeOperation(op);
  if (!model.ok) return { problems: model.error.problems.map((p) => p.message) };
  const m = model.value;
  const problems: string[] = [];
  const hasBody = m.body !== undefined;
  const params: ParamSpec[] = [];
  const properties: Node = {};
  const required: string[] = [];
  const seen = new Set<string>();
  const add = (p: { name: string; required: boolean; list: boolean; schema: Node }, inPath: boolean): void => {
    if (seen.has(p.name)) {
      problems.push(`a path and a query parameter are both named '${p.name}'`);
      return;
    }
    if (p.name === "body" && hasBody) {
      problems.push("a parameter is named 'body', which is the argument that holds the request body");
      return;
    }
    seen.add(p.name);
    params.push({ name: p.name, inPath, list: p.list });
    properties[p.name] = localRefs(p.schema);
    if (p.required) required.push(p.name);
  };
  for (const p of m.path) add(p, true);
  for (const p of m.query) add(p, false);
  if (m.body !== undefined) {
    properties["body"] = localRefs(m.body);
    required.push("body");
  }
  if (problems.length > 0) return { problems };

  const input: Node = { type: "object", properties };
  if (required.length > 0) input["required"] = required;
  input["additionalProperties"] = false;
  const inputWithDefs = withDefs(input, m.components);
  if (typeof inputWithDefs === "string") return { problems: [inputWithDefs] };

  let outputSchema: Node | undefined;
  if (m.response !== undefined) {
    let root = localRefs(m.response) as Node;
    // a response that is a reference to a component is described by the component itself, so that
    // the schema's root says "type": "object" for clients of the older revisions
    const ref = root["$ref"];
    if (typeof ref === "string" && ref.startsWith(DEFS) && Object.keys(root).length === 1) {
      const c = m.components[ref.slice(DEFS.length)];
      if (c !== undefined) root = localRefs(c) as Node;
    }
    if (root["type"] === "object") {
      const w = withDefs(root, m.components);
      if (typeof w === "string") return { problems: [w] };
      outputSchema = w;
    }
  }

  const listed: Record<string, unknown> = { name: t.name };
  if (op.summary !== undefined && op.summary !== "") listed["title"] = op.summary;
  listed["description"] = t.description;
  listed["inputSchema"] = inputWithDefs;
  if (outputSchema !== undefined) listed["outputSchema"] = outputSchema;
  const readOnly = !t.writes;
  listed["annotations"] = {
    readOnlyHint: readOnly,
    destructiveHint: t.destructive,
    idempotentHint: readOnly || t.idempotent,
    openWorldHint: false,
  };
  return {
    spec: {
      tool: t,
      permission: op.permission as string,
      operationId: op.id,
      params,
      hasBody,
      hasOutput: outputSchema !== undefined,
      listed,
    },
  };
}

/** Checks the tools together and describes each from its operation; every problem is returned. */
export function compileTools(tools: readonly Tool[]): { specs: ToolSpec[]; problems: string[] } {
  const problems: string[] = [];
  if (tools.length > MAX_TOOLS) problems.push(`${tools.length} tools are declared; at most ${MAX_TOOLS}`);
  const names = new Set<string>();
  const operations = new Map<string, string>();
  const specs: ToolSpec[] = [];
  for (const t of tools) {
    const own = toolProblems(t);
    if (own.length > 0) {
      problems.push(...own);
      continue;
    }
    const label = `tool '${t.name}'`;
    if (names.has(t.name)) {
      problems.push(`two tools are named '${t.name}'`);
      continue;
    }
    names.add(t.name);
    const first = operations.get(t.operation.id);
    if (first !== undefined) {
      problems.push(`${label} and tool '${first}' are over one operation, ${t.operation.id}`);
      continue;
    }
    operations.set(t.operation.id, t.name);
    const d = describe(t);
    if ("problems" in d) problems.push(...d.problems.map((p) => `${label}: ${p}`));
    else specs.push(d.spec);
  }
  return { specs, problems };
}
