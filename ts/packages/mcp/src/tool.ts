import type { OperationData } from "@seroni/openapi";

export const MAX_TOOLS = 128;
export const MAX_DESCRIPTION = 1024;

const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** A typed operation named as a tool. A value: the marks return a copy. */
export interface Tool {
  readonly operation: OperationData;
  readonly name: string;
  readonly description: string;
  readonly writes: boolean;
  readonly destructive: boolean;
  readonly idempotent: boolean;
  /** Marks a tool that changes data; a tool over a method other than GET must say so. */
  writing(): Tool;
  /** Marks a tool whose effect no other tool undoes; implies `writing`, and a DELETE tool must be marked. */
  destructively(): Tool;
  /** Marks a writing tool that changes nothing more when called again with the same arguments. */
  idempotently(): Tool;
}

function make(
  operation: OperationData,
  name: string,
  description: string,
  marks: { writes: boolean; destructive: boolean; idempotent: boolean },
): Tool {
  return Object.freeze({
    operation,
    name,
    description,
    ...marks,
    writing: () => make(operation, name, description, { ...marks, writes: true }),
    destructively: () => make(operation, name, description, { ...marks, writes: true, destructive: true }),
    idempotently: () => make(operation, name, description, { ...marks, idempotent: true }),
  });
}

/**
 * Names a typed operation as a tool. `name` is what the agent sees; `description` is written for a
 * model (what it does, when to use it, what it returns). Nothing a user stored belongs in either.
 */
export function tool(operation: OperationData, name: string, description: string): Tool {
  return make(operation, name, description, { writes: false, destructive: false, idempotent: false });
}

/** The tool's own rules (contract section 2); the rules that span tools are checked when they are compiled. */
export function toolProblems(t: Tool): string[] {
  const label = `tool '${t.name}'`;
  const info = t.operation;
  const out: string[] = [];
  if (!TOOL_NAME.test(t.name)) out.push(`${label}: the name must match [a-z][a-z0-9_]{0,63}`);
  if (t.description.trim() === "") {
    out.push(`${label} needs a description, written for a model: what it does, when to use it, what it returns`);
  } else if (t.description.length > MAX_DESCRIPTION) {
    out.push(`${label}: the description is longer than 1024 characters`);
  }
  if (info.id === "") out.push(`${label}: its operation ${info.method} ${info.path} has no id`);
  if (info.permission === undefined) {
    out.push(`${label}: its operation names no permission; an agent's reach is decided by roles`);
  }
  if (info.operatorsOnly) out.push(`${label}: an operators-only operation cannot be a tool`);
  if (info.method === "GET" && t.writes) {
    out.push(`${label} is over a GET operation and cannot be marked as writing`);
  } else if (info.method === "GET" && t.idempotent) {
    out.push(`${label} is over a GET operation, which is read-only; idempotently() is for a writing tool`);
  } else if (info.method === "DELETE" && !t.destructive) {
    out.push(`${label} is over a DELETE operation and must be marked destructively()`);
  } else if (info.method !== "GET" && !t.writes) {
    out.push(
      `${label} is over a ${info.method} operation and must be marked writing() or destructively(); a tool is read-only unless marked`,
    );
  }
  return out;
}
