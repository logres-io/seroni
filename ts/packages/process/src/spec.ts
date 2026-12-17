import { err, ok, startupError, type Result, type StartupError } from "@seroni/core";
import {
  Decision,
  decisionError,
  parseDecisionRequest,
  type DecisionError,
  type DecisionInstance,
  type DecisionRequest,
  type DecisionResponse,
  type TerminalOutcome,
  type WhenMissing,
} from "./decision.ts";
import { parseJsonText } from "./json.ts";
import {
  canonicalJson,
  compareCodePoints,
  formatGoDuration,
  goQuote,
  goTrimSpace,
  sortedCodePoints,
  sortedUnique,
} from "./text.ts";

/** A trigger `from` entry matching a new instance. */
export const FROM_START = "*";
/** A trigger `from` entry matching every state that is not terminal. */
export const FROM_ANY_ACTIVE = "ANY_ACTIVE";

/** Contract section 4.1: `deferMaxWait` is at most one hour. */
export const MAX_DEFER_MAX_WAIT_MS = 3_600_000;

export interface StageDef {
  readonly key: string;
  readonly label: string;
}

export interface StateTimeout {
  readonly afterMs: number;
  readonly to: string;
  readonly label?: string;
}

export interface StateOptions {
  readonly stage?: string;
  readonly timeout?: StateTimeout;
}

export interface TerminalOptions {
  readonly stage?: string;
}

/** Extracts one correlation key from an event payload. */
export interface CorrelationDef {
  readonly key: string;
  /** JSONPath, for example `$.orderId`. */
  readonly path: string;
}

export interface BarrierDef {
  readonly state: string;
  readonly requireAll: readonly string[];
  readonly to: string;
  readonly label?: string;
}

export interface DispatchTarget {
  readonly code: string;
  readonly connection?: string;
  readonly pool?: string;
  readonly function?: string;
  readonly path?: string;
}

export interface TypedInstance<S> {
  readonly raw: DecisionInstance;
  /** The stored state; `undefined` when the instance holds none (a new instance). */
  readonly data: S | undefined;
  key(name: string): string | undefined;
}

export interface HandlerContext {
  readonly request: DecisionRequest;
  readonly signal?: AbortSignal;
}

export type DecisionResult<S> = Decision<S> | undefined | null;

export type EventHandler<S, E> = (
  instance: TypedInstance<S>,
  event: E,
  cx: HandlerContext,
) => DecisionResult<S> | Promise<DecisionResult<S>>;

export interface TriggerConfig<E> {
  /** States the trigger applies from. `START_IF_MISSING` adds `*`. */
  readonly from?: readonly string[];
  /** Defaults to `IGNORE_IF_MISSING`. */
  readonly whenMissing?: WhenMissing;
  readonly deferMaxWaitMs?: number;
  /** Tried in order until one resolves an active instance; at least one is needed. */
  readonly correlate: readonly CorrelationDef[];
  readonly allowedNextStates: readonly string[];
  readonly emitsDispatchCodes?: readonly string[];
  /** Checks the event payload. Without it the payload is trusted to be an `E`. An absent payload is `{}`. */
  readonly parse?: (raw: unknown) => Result<E, string>;
}

interface StateDef {
  readonly name: string;
  readonly stage: string;
  readonly terminal: boolean;
  readonly outcome?: TerminalOutcome;
  readonly timeout?: StateTimeout;
}

interface TriggerEntry<S> {
  readonly eventType: string;
  readonly from: readonly string[];
  readonly whenMissing: WhenMissing;
  readonly deferMaxWaitMs: number;
  readonly correlate: readonly CorrelationDef[];
  readonly allowedNextStates: readonly string[];
  readonly emitsDispatchCodes: readonly string[];
  readonly invoke: (
    inst: TypedInstance<S>,
    rawEvent: unknown,
    cx: HandlerContext,
  ) => Promise<Result<DecisionResult<S>, DecisionError>>;
}

/** What a registry and the receiver need of a spec, whatever its state type. */
export interface ProcessDefinition {
  readonly code: string;
  readonly name: string;
  readonly description: string;
  readonly scenarioCode: string;
  readonly mermaid: string;
  graph(): Record<string, unknown>;
  graphJson(): string;
  describeEntry(endpointPath: string): Record<string, unknown>;
  describeEntryJson(endpointPath: string): string;
  handleDecision(
    req: DecisionRequest,
    signal?: AbortSignal,
  ): Promise<Result<DecisionResponse, DecisionError>>;
}

export interface SpecFields<S> {
  readonly code: string;
  readonly name: string;
  readonly description: string;
  readonly scenarioCode: string;
  readonly availability: "GLOBAL" | "CLIENT_SCOPED";
  readonly clientCodes: readonly string[];
  readonly initialState: string;
  readonly stages: readonly StageDef[];
  readonly states: ReadonlyMap<string, StateDef>;
  readonly triggers: readonly TriggerEntry<S>[];
  readonly barriers: readonly BarrierDef[];
  readonly dispatchTargets: readonly DispatchTarget[];
  readonly parseState?: (raw: unknown) => Result<S, string>;
}

/** A validated, immutable Process Manager specification for state type `S`. */
export class ProcessSpec<S> implements ProcessDefinition {
  readonly code: string;
  readonly name: string;
  readonly description: string;
  readonly scenarioCode: string;
  readonly availability: "GLOBAL" | "CLIENT_SCOPED";
  readonly clientCodes: readonly string[];
  readonly initialState: string;
  /** The deterministic Mermaid `stateDiagram-v2` for this graph. */
  readonly mermaid: string;
  readonly #f: SpecFields<S>;

  /** Use `defineProcess(...).build()`; a spec that skipped validation would have no diagram. */
  constructor(fields: SpecFields<S>, mermaid: string) {
    this.#f = fields;
    this.code = fields.code;
    this.name = fields.name;
    this.description = fields.description;
    this.scenarioCode = fields.scenarioCode;
    this.availability = fields.availability;
    this.clientCodes = fields.clientCodes;
    this.initialState = fields.initialState;
    this.mermaid = mermaid;
  }

  /** The canonical Process Graph (contract section 4) as a plain object. */
  graph(): Record<string, unknown> {
    const f = this.#f;
    const states = Object.fromEntries(
      [...f.states.values()].map((sd) => {
        const m: Record<string, unknown> = {};
        if (sd.stage !== "") m["stage"] = sd.stage;
        if (sd.terminal) {
          m["terminal"] = true;
          m["outcome"] = sd.outcome;
        }
        if (sd.timeout !== undefined) {
          const tm: Record<string, unknown> = {
            after: formatGoDuration(sd.timeout.afterMs),
            to: sd.timeout.to,
          };
          if (sd.timeout.label !== undefined && sd.timeout.label !== "") tm["label"] = sd.timeout.label;
          m["timeout"] = tm;
        }
        return [sd.name, m] as const;
      }),
    );
    const triggers = f.triggers.map((tr) => {
      const tm: Record<string, unknown> = {
        eventType: tr.eventType,
        from: [...tr.from],
        whenMissing: tr.whenMissing,
        correlate: tr.correlate.map((c) => ({ key: c.key, path: c.path })),
        mode: "REMOTE_HTTP",
        allowedNextStates: [...tr.allowedNextStates],
      };
      if (tr.deferMaxWaitMs > 0) tm["deferMaxWait"] = formatGoDuration(tr.deferMaxWaitMs);
      if (tr.emitsDispatchCodes.length > 0) tm["emitsDispatchCodes"] = [...tr.emitsDispatchCodes];
      return tm;
    });
    const g: Record<string, unknown> = {
      schemaVersion: 1,
      code: f.code,
      name: f.name,
      availability: f.availability,
      initialState: f.initialState,
      states,
      triggers,
    };
    if (f.description !== "") g["description"] = f.description;
    if (f.scenarioCode !== "") g["scenarioCode"] = f.scenarioCode;
    if (f.clientCodes.length > 0) g["clientCodes"] = [...f.clientCodes];
    if (f.stages.length > 0) g["stages"] = f.stages.map((s) => ({ key: s.key, label: s.label }));
    if (f.barriers.length > 0) {
      g["barriers"] = f.barriers.map((b) => {
        const bm: Record<string, unknown> = { state: b.state, requireAll: [...b.requireAll], to: b.to };
        if (b.label !== undefined && b.label !== "") bm["label"] = b.label;
        return bm;
      });
    }
    if (f.dispatchTargets.length > 0) g["dispatchTargets"] = f.dispatchTargets.map((t) => ({ ...t }));
    return g;
  }

  /** The graph as compact JSON with keys in code point order (what Go and Rust write). */
  graphJson(): string {
    return canonicalJson(this.graph());
  }

  /** One `processManagers[]` entry for a function `describe` document (contract section 5.1). */
  describeEntry(endpointPath: string): Record<string, unknown> {
    return { endpointPath, graph: this.graph(), mermaid: this.mermaid };
  }

  describeEntryJson(endpointPath: string): string {
    return canonicalJson(this.describeEntry(endpointPath));
  }

  /**
   * Answers one decision request. The first trigger that listens to the event type and applies to the
   * instance wins; an `ANY_ACTIVE` trigger is the fallback. An event with no matching trigger, and a
   * request with no event type (a timeout), is a `NO_OP`.
   */
  async handleDecision(
    req: DecisionRequest,
    signal?: AbortSignal,
  ): Promise<Result<DecisionResponse, DecisionError>> {
    const evType = req.trigger.eventType ?? "";
    if (evType === "") return noOpResponse();

    let match: TriggerEntry<S> | undefined;
    let anyFallback: TriggerEntry<S> | undefined;
    for (const tr of this.#f.triggers) {
      if (tr.eventType !== evType) continue;
      if (req.instance.isNew && tr.from.includes(FROM_START)) {
        match = tr;
        break;
      }
      if (tr.from.includes(req.instance.state)) {
        match = tr;
        break;
      }
      if (tr.from.includes(FROM_ANY_ACTIVE) && anyFallback === undefined) anyFallback = tr;
    }
    match ??= anyFallback;
    if (match === undefined) return noOpResponse();

    let data: S | undefined;
    const rawData = req.instance.data;
    if (rawData !== undefined && rawData !== null) {
      if (this.#f.parseState !== undefined) {
        const parsed = this.#f.parseState(rawData);
        if (!parsed.ok) {
          return err(decisionError("DECODE_STATE", "the stored process state could not be read"));
        }
        data = parsed.value;
      } else {
        data = rawData as S;
      }
    }
    const instance: TypedInstance<S> = {
      raw: req.instance,
      data,
      key: (name) => (Object.hasOwn(req.instance.keys, name) ? req.instance.keys[name] : undefined),
    };
    const cx: HandlerContext = { request: req, ...(signal !== undefined ? { signal } : {}) };

    const out = await match.invoke(instance, req.trigger.data, cx);
    if (!out.ok) return out;
    const decision = out.value ?? Decision.noOp<S>();
    return decision.toResponse();
  }

  /** Reads a JSON request body, answers it and returns the response body. */
  async handleDecisionJson(body: string): Promise<Result<string, DecisionError>> {
    const parsedJson = parseJsonText(body);
    if (!parsedJson.ok) return err(decisionError("MALFORMED_REQUEST", "the request is not valid JSON"));
    const req = parseDecisionRequest(parsedJson.value);
    if (!req.ok) {
      return err(decisionError("MALFORMED_REQUEST", `invalid decision request: ${req.error.join("; ")}`));
    }
    const resp = await this.handleDecision(req.value);
    if (!resp.ok) return resp;
    return ok(JSON.stringify(resp.value));
  }
}

function noOpResponse(): Result<DecisionResponse, DecisionError> {
  return Decision.noOp().toResponse();
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

/** Starts a specification for the three-part `code` (`application:area:name`). */
export function defineProcess<S = unknown>(code: string): ProcessBuilder<S> {
  return new ProcessBuilder<S>(code);
}

export class ProcessBuilder<S> {
  readonly #code: string;
  #name = "";
  #description = "";
  #scenarioCode = "";
  #availability: "GLOBAL" | "CLIENT_SCOPED" = "GLOBAL";
  readonly #clientCodes: string[] = [];
  #initialState = "";
  readonly #stages: StageDef[] = [];
  readonly #states = new Map<string, StateDef>();
  readonly #triggers: TriggerEntry<S>[] = [];
  readonly #barriers: BarrierDef[] = [];
  readonly #targets: DispatchTarget[] = [];
  readonly #problems: string[] = [];
  #parseState: ((raw: unknown) => Result<S, string>) | undefined;

  constructor(code: string) {
    this.#code = code;
  }

  name(name: string): this {
    this.#name = name;
    return this;
  }

  description(description: string): this {
    this.#description = description;
    return this;
  }

  /** Puts the manager under a Scenario, so a client can select it in place of the default flow. */
  scenario(scenarioCode: string): this {
    this.#scenarioCode = scenarioCode;
    return this;
  }

  /** Makes the manager a candidate only for these client codes. */
  clientScoped(...clientCodes: readonly string[]): this {
    this.#availability = "CLIENT_SCOPED";
    this.#clientCodes.push(...clientCodes);
    return this;
  }

  initialState(state: string): this {
    this.#initialState = state;
    return this;
  }

  stage(key: string, label: string): this {
    this.#stages.push({ key, label });
    return this;
  }

  /** Reads the stored state. Without it the stored JSON is trusted to be an `S`. */
  parseState(parse: (raw: unknown) => Result<S, string>): this {
    this.#parseState = parse;
    return this;
  }

  dispatchTarget(code: string, connection?: string, extra: Omit<DispatchTarget, "code" | "connection"> = {}): this {
    this.#targets.push({ code, ...(connection !== undefined ? { connection } : {}), ...extra });
    return this;
  }

  /** Declares a non-terminal state. */
  state(name: string, options: StateOptions = {}): this {
    this.#declare({
      name,
      stage: options.stage ?? "",
      terminal: false,
      ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    });
    return this;
  }

  terminal(name: string, outcome: TerminalOutcome, options: TerminalOptions = {}): this {
    this.#declare({ name, stage: options.stage ?? "", terminal: true, outcome });
    return this;
  }

  /** A join: once every flag in `requireAll` is set while in `state`, the instance moves to `to`. */
  barrier(state: string, requireAll: readonly string[], to: string, label?: string): this {
    this.#barriers.push({ state, requireAll: [...requireAll], to, ...(label !== undefined ? { label } : {}) });
    return this;
  }

  /** Declares what to do when `eventType` arrives. `E` is the payload type the handler reads. */
  onEvent<E = unknown>(eventType: string, config: TriggerConfig<E>, handler: EventHandler<S, E>): this {
    const from = [...(config.from ?? [])];
    const whenMissing = config.whenMissing ?? "IGNORE_IF_MISSING";
    if (whenMissing === "START_IF_MISSING" && !from.includes(FROM_START)) from.push(FROM_START);
    const parse = config.parse;
    this.#triggers.push({
      eventType,
      from,
      whenMissing,
      deferMaxWaitMs: config.deferMaxWaitMs ?? 0,
      correlate: config.correlate.map((c) => ({ key: c.key, path: c.path })),
      allowedNextStates: [...config.allowedNextStates],
      emitsDispatchCodes: [...(config.emitsDispatchCodes ?? [])],
      invoke: async (inst, rawEvent, cx) => {
        const raw = rawEvent === undefined || rawEvent === null ? {} : rawEvent;
        let event: E;
        if (parse !== undefined) {
          const parsed = parse(raw);
          if (!parsed.ok) {
            return err(decisionError("DECODE_EVENT", `the ${eventType} payload could not be read`));
          }
          event = parsed.value;
        } else {
          event = raw as E;
        }
        try {
          return ok(await handler(inst, event, cx));
        } catch (cause: unknown) {
          return err(decisionError("HANDLER_FAILED", `the ${eventType} handler failed`, cause));
        }
      },
    });
    return this;
  }

  #declare(def: StateDef): void {
    if (this.#states.has(def.name)) this.#problems.push(`state ${goQuote(def.name)} is declared twice`);
    this.#states.set(def.name, def);
  }

  /** Validates the graph and generates the diagram. Every problem is reported, not only the first. */
  build(): Result<ProcessSpec<S>, StartupError> {
    const errs = [...this.#problems];
    const code = this.#code;
    const states = this.#states;
    const stateNames = sortedCodePoints(states.keys());
    const initialState = this.#initialState;

    if (code.split(":").length !== 3) errs.push("code must have 3 colon-separated segments");
    if (goTrimSpace(this.#name) === "") errs.push("name is required");
    if (this.#availability === "CLIENT_SCOPED") {
      if (this.#clientCodes.length === 0) errs.push("a client-scoped process needs at least one client code");
      if (this.#clientCodes.some((c) => goTrimSpace(c) === "")) errs.push("a client code must not be blank");
    }

    const init = states.get(initialState);
    if (init === undefined) errs.push(`initialState ${goQuote(initialState)} not declared`);
    else if (init.terminal) errs.push(`initialState ${goQuote(initialState)} cannot be terminal`);

    let hasTerminal = false;
    const adj = new Map<string, string[]>();
    const addEdge = (from: string, to: string): void => {
      const list = adj.get(from);
      if (list) list.push(to);
      else adj.set(from, [to]);
    };
    for (const name of stateNames) {
      const sd = states.get(name)!;
      if (sd.terminal) {
        hasTerminal = true;
      } else if (sd.timeout !== undefined) {
        if (!states.has(sd.timeout.to)) errs.push(`timeout target ${goQuote(sd.timeout.to)} not found`);
        else addEdge(name, sd.timeout.to);
        if (!(sd.timeout.afterMs > 0)) errs.push(`state ${goQuote(name)}: the timeout must be positive`);
      }
    }
    if (!hasTerminal) errs.push("at least one terminal state is required");

    let hasStarter = false;
    for (const tr of this.#triggers) {
      if (tr.whenMissing === "START_IF_MISSING") hasStarter = true;
      if (tr.correlate.length === 0) errs.push(`trigger ${tr.eventType} requires correlation extractors`);
      for (const c of tr.correlate) {
        if (goTrimSpace(c.key) === "" || goTrimSpace(c.path) === "") {
          errs.push(`trigger ${tr.eventType}: a correlation extractor needs a key and a path`);
        }
      }
      if (tr.from.length === 0) errs.push(`trigger ${tr.eventType} needs at least one from state`);
      if (tr.deferMaxWaitMs !== 0 && !(tr.deferMaxWaitMs > 0 && tr.deferMaxWaitMs <= MAX_DEFER_MAX_WAIT_MS)) {
        errs.push(`trigger ${tr.eventType}: deferMaxWait must be above zero and at most 1h`);
      }
      const fromExp: string[] = [];
      for (const f of tr.from) {
        if (f === FROM_START) {
          fromExp.push(initialState);
        } else if (f === FROM_ANY_ACTIVE) {
          for (const n of stateNames) if (!states.get(n)!.terminal) fromExp.push(n);
        } else if (!states.has(f)) {
          errs.push(`unknown from state ${goQuote(f)}`);
        } else {
          fromExp.push(f);
        }
      }
      for (const ns of tr.allowedNextStates) {
        if (!states.has(ns)) errs.push(`unknown nextState ${goQuote(ns)}`);
        else for (const fs of fromExp) addEdge(fs, ns);
      }
    }
    if (!hasStarter) errs.push("at least one trigger must use StartIfMissing");

    for (const bar of this.#barriers) {
      if (!states.has(bar.state)) errs.push(`barrier state ${goQuote(bar.state)} not found`);
      if (!states.has(bar.to)) errs.push(`barrier target ${goQuote(bar.to)} not found`);
      else addEdge(bar.state, bar.to);
      if (bar.requireAll.length === 0 || bar.requireAll.some((f) => goTrimSpace(f) === "")) {
        errs.push(`barrier on ${goQuote(bar.state)} needs at least one named flag`);
      }
    }

    // Reachability follows the declared edges, so it is only meaningful when those are sound.
    if (errs.length === 0) {
      const visited = new Set<string>([initialState]);
      const queue = [initialState];
      for (let i = 0; i < queue.length; i++) {
        for (const nxt of adj.get(queue[i]!) ?? []) {
          if (!visited.has(nxt)) {
            visited.add(nxt);
            queue.push(nxt);
          }
        }
      }
      const unreachable = stateNames.filter((n) => !visited.has(n));
      if (unreachable.length > 0) errs.push(`unreachable states: ${unreachable.join(", ")}`);
    }

    if (errs.length > 0) {
      return err(startupError(errs.map((message) => ({ message, module: "process", key: code }))));
    }

    const fields: SpecFields<S> = {
      code,
      name: this.#name,
      description: this.#description,
      scenarioCode: this.#scenarioCode,
      availability: this.#availability,
      clientCodes: [...this.#clientCodes],
      initialState,
      stages: [...this.#stages],
      states: new Map(states),
      triggers: [...this.#triggers],
      barriers: [...this.#barriers],
      dispatchTargets: [...this.#targets],
      ...(this.#parseState !== undefined ? { parseState: this.#parseState } : {}),
    };
    return ok(new ProcessSpec<S>(fields, generateMermaid(fields)));
  }
}

// ---------------------------------------------------------------------------
// Mermaid
// ---------------------------------------------------------------------------

/**
 * Same output as Go's generator, byte for byte: edges sorted by code point, labels with `:` written
 * as the ratio sign, `-->` and `->` removed from labels. An `ANY_ACTIVE` or start (`*`) source draws
 * no edge of its own; a start trigger draws `[*] -->` edges.
 */
function generateMermaid<S>(f: SpecFields<S>): string {
  let out = "stateDiagram-v2\n";

  const startEdges: string[] = [];
  for (const tr of f.triggers) {
    if (tr.whenMissing !== "START_IF_MISSING") continue;
    const lbl = triggerLabel(tr);
    for (const to of tr.allowedNextStates) startEdges.push(`    [*] --> ${mermaidId(to)} : ${lbl}\n`);
  }
  for (const line of sortedUnique(startEdges)) out += line;

  const edges: string[] = [];
  for (const tr of f.triggers) {
    const lbl = triggerLabel(tr);
    for (const from of tr.from) {
      if (from === FROM_START || from === FROM_ANY_ACTIVE) continue;
      for (const to of tr.allowedNextStates) {
        edges.push(`    ${mermaidId(from)} --> ${mermaidId(to)} : ${lbl}\n`);
      }
    }
  }
  for (const bar of f.barriers) {
    const lbl =
      bar.label !== undefined && bar.label !== ""
        ? bar.label
        : `all(${sortedCodePoints(bar.requireAll).join(", ")})`;
    edges.push(`    ${mermaidId(bar.state)} --> ${mermaidId(bar.to)} : ${sanitizeLabel(lbl)}\n`);
  }
  const names = sortedCodePoints(f.states.keys());
  for (const n of names) {
    const sd = f.states.get(n)!;
    if (sd.timeout !== undefined) {
      const lbl =
        sd.timeout.label !== undefined && sd.timeout.label !== ""
          ? sd.timeout.label
          : `timeout ${formatGoDuration(sd.timeout.afterMs)}`;
      edges.push(`    ${mermaidId(n)} --> ${mermaidId(sd.timeout.to)} : ${sanitizeLabel(lbl)}\n`);
    }
  }
  for (const line of sortedUnique(edges)) out += line;

  for (const n of names) {
    if (f.states.get(n)!.terminal) out += `    ${mermaidId(n)} --> [*]\n`;
  }
  return out;
}

function triggerLabel<S>(tr: TriggerEntry<S>): string {
  let lbl = tr.eventType.replaceAll(":", "∶");
  if (tr.emitsDispatchCodes.length > 0) {
    // Sorted before the colons are replaced, as Go does; the ratio sign sorts differently from ":".
    const jobs = [...tr.emitsDispatchCodes].sort(compareCodePoints).map((c) => c.replaceAll(":", "∶"));
    lbl += ` / dispatch ${jobs.join(", ")}`;
  }
  return sanitizeLabel(lbl);
}

function mermaidId(s: string): string {
  return s.replaceAll("-", "_");
}

function sanitizeLabel(s: string): string {
  return goTrimSpace(
    s
      .replaceAll("-->", " to ")
      .replaceAll("->", " to ")
      .replaceAll(":", "∶")
      .replaceAll("\n", " "),
  );
}
