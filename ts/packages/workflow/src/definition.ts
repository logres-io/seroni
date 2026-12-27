import type { Context, Instant } from "@seroni/core";
import type { Tx } from "@seroni/db";
import type { DomainEvent } from "@seroni/usecase";
import {
  DEFAULT_BACKOFF_MS,
  DEFAULT_MAX_ACTIVE_PER_CLIENT,
  DEFAULT_MAX_TRANSITIONS,
  DEFAULT_STEP_RETRIES,
  DEFAULT_STEP_TIMEOUT_MS,
  MAX_DEFAULT_TIMEOUT_MS,
  MAX_MAX_ACTIVE_PER_CLIENT,
  MAX_MAX_TRANSITIONS,
  MAX_STEP_RETRIES,
  MAX_STEP_TIMEOUT_MS,
  MIN_MAX_ACTIVE_PER_CLIENT,
  MIN_MAX_TRANSITIONS,
  type StateKind,
} from "./constants.ts";
import { fromJson, toJson } from "./json.ts";

export const NAME_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;
export const ATTR_NAME_PATTERN = /^[a-z][a-z0-9_.-]{0,62}$/;

/** A business-facing milestone shown in progress UIs; many states may share one stage key. */
export interface Stage {
  readonly key: string;
  readonly label: string;
}

/** The last permanent failure, handed to an `onPermanentFailure` compensation state. */
export interface LastError {
  readonly state: string;
  readonly code: string;
  readonly message: string;
}

// ---- Tokens ------------------------------------------------------------------------------------

/** A concrete, typed signal channel within one client: `prefix:key`. */
export interface TokenRef<T> {
  readonly raw: string;
  /** Decodes and checks a signal payload; the default accepts any JSON as `T`. */
  readonly parse: (raw: unknown) => T;
}

/** A typed signal channel template; bind it to a business key with `for`. */
export interface Token<T> {
  readonly prefix: string;
  for(key: string): TokenRef<T>;
}

/** Declares a typed token template. `parse` rejects a payload of the wrong shape (a thrown error fails the wait). */
export function defineToken<T>(prefix: string, opts?: { readonly parse?: (raw: unknown) => T }): Token<T> {
  const parse = opts?.parse ?? ((raw: unknown): T => raw as T);
  return Object.freeze({
    prefix,
    for(key: string): TokenRef<T> {
      return Object.freeze({ raw: key === "" ? prefix : `${prefix}:${key}`, parse });
    },
  });
}

/** A concrete token from an already formed string. */
export function rawToken<T>(raw: string, parse?: (raw: unknown) => T): TokenRef<T> {
  return Object.freeze({ raw, parse: parse ?? ((v: unknown): T => v as T) });
}

// ---- Errors a handler may throw ----------------------------------------------------------------

/** Overrides the retry backoff of a state (still counts toward its attempts). */
export class RetryAfterError extends Error {
  readonly delayMs: number;
  constructor(delayMs: number, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "RetryAfterError";
    this.delayMs = delayMs;
  }
}

/** Skips the remaining retries: the run enters `onPermanentFailure` or fails. */
export class FatalError extends Error {
  readonly code: string;
  constructor(code: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "FatalError";
    this.code = code;
  }
}

/** Waits `delayMs` before the next attempt, e.g. for an HTTP 429 `Retry-After`. */
export function retryAfter(delayMs: number, cause: unknown): RetryAfterError {
  return new RetryAfterError(delayMs, cause);
}

/** Marks `cause` permanent: no more retries. */
export function fatal(code: string, cause: unknown): FatalError {
  return new FatalError(code, cause);
}

// ---- Transitions -------------------------------------------------------------------------------

export type TransitionKind = "goto" | "sleep" | "complete" | "fail";

/**
 * What a state handler returns. Build one with the `goto`, `sleep`, `sleepUntil`, `complete` and
 * `fail` functions of the handler's context, where `goto` accepts only the declared targets.
 */
export class Transition<D> {
  /** @internal */ readonly kind: TransitionKind;
  /** @internal */ readonly next: string;
  /** @internal */ readonly sleepMs: number | undefined;
  /** @internal */ readonly sleepUntilAt: Instant | undefined;
  /** @internal */ readonly data: D;
  /** @internal */ readonly output: unknown;
  /** @internal */ readonly hasOutput: boolean;
  /** @internal */ readonly errorCode: string;
  /** @internal */ readonly errorMessage: string;
  /** @internal */ readonly attrs: Readonly<Record<string, string>>;
  /** @internal */ readonly events: readonly DomainEvent[];

  /** @internal */
  constructor(init: {
    readonly kind: TransitionKind;
    readonly data: D;
    readonly next?: string;
    readonly sleepMs?: number;
    readonly sleepUntilAt?: Instant;
    readonly output?: unknown;
    readonly hasOutput?: boolean;
    readonly errorCode?: string;
    readonly errorMessage?: string;
    readonly attrs?: Readonly<Record<string, string>>;
    readonly events?: readonly DomainEvent[];
  }) {
    this.kind = init.kind;
    this.next = init.next ?? "";
    this.sleepMs = init.sleepMs;
    this.sleepUntilAt = init.sleepUntilAt;
    this.data = init.data;
    this.output = init.output;
    this.hasOutput = init.hasOutput ?? false;
    this.errorCode = init.errorCode ?? "";
    this.errorMessage = init.errorMessage ?? "";
    this.attrs = init.attrs ?? {};
    this.events = init.events ?? [];
  }

  /** Sets a searchable run attribute atomically with this transition (short, non-sensitive values). */
  withAttr(name: string, value: string): Transition<D> {
    return new Transition<D>({ ...this.#init(), attrs: { ...this.attrs, [name]: value } });
  }

  /** Writes a domain event to the outbox in the transition's transaction. */
  withEvent(event: DomainEvent): Transition<D> {
    return new Transition<D>({ ...this.#init(), events: [...this.events, event] });
  }

  #init(): ConstructorParameters<typeof Transition<D>>[0] {
    return {
      kind: this.kind,
      data: this.data,
      next: this.next,
      ...(this.sleepMs !== undefined ? { sleepMs: this.sleepMs } : {}),
      ...(this.sleepUntilAt !== undefined ? { sleepUntilAt: this.sleepUntilAt } : {}),
      output: this.output,
      hasOutput: this.hasOutput,
      errorCode: this.errorCode,
      errorMessage: this.errorMessage,
      attrs: this.attrs,
      events: this.events,
    };
  }
}

/** The transition builders a handler's context carries; `Tr` is the union of its declared targets. */
export interface TransitionBuilders<D, Tr extends string, O> {
  /** Advance at once to `next` with updated durable data. */
  goto(next: Tr, data: D): Transition<D>;
  /** Suspend for `ms`, then enter `next`. */
  sleep(ms: number, next: Tr, data: D): Transition<D>;
  /** Suspend until `at`, then enter `next`. */
  sleepUntil(at: Instant, next: Tr, data: D): Transition<D>;
  /** End the run COMPLETED (the state must be declared `terminal`). */
  complete(output: O, data: D): Transition<D>;
  /** End the run FAILED with a stable code and a reader-safe message (no personal data). */
  fail(code: string, message: string, data: D): Transition<D>;
}

/** @internal */
export function transitionBuilders<D, Tr extends string, O>(): TransitionBuilders<D, Tr, O> {
  return {
    goto: (next, data) => new Transition<D>({ kind: "goto", next, data }),
    sleep: (ms, next, data) => new Transition<D>({ kind: "sleep", next, data, sleepMs: ms }),
    sleepUntil: (at, next, data) => new Transition<D>({ kind: "sleep", next, data, sleepUntilAt: at }),
    complete: (output, data) => new Transition<D>({ kind: "complete", data, output, hasOutput: true }),
    fail: (code, message, data) =>
      new Transition<D>({ kind: "fail", data, errorCode: code, errorMessage: message }),
  };
}

// ---- Handler contexts --------------------------------------------------------------------------

/** Read-only facts about the executing run. */
export interface RunMeta {
  readonly id: string;
  readonly workflow: string;
  readonly version: number;
  /** The state now executing. */
  readonly state: string;
  readonly startedBy: string | undefined;
  /** How many transitions committed before this execution. */
  readonly transitions: number;
  /** The injected clock; use it and never `Date.now()` in a handler. */
  readonly now: Instant;
  readonly createdAt: Instant;
  /** The permanent failure that led here when entering an `onPermanentFailure` state. */
  readonly lastError: LastError | undefined;
  /** A searchable run attribute. */
  attr(name: string): string | undefined;
  /** A boolean flag pinned when the run started (`pinBool`). */
  pinnedBool(flag: string | { readonly key: string }, fallback: boolean): boolean;
  /** An enum flag pinned when the run started (`pinEnum`). */
  pinnedEnum<T extends string>(flag: string | { readonly key: string }, fallback: T): T;
}

/** Passed to a `txState` handler: writes through `tx` commit with the transition. */
export interface TxContext<D, Tr extends string, O> extends RunMeta, TransitionBuilders<D, Tr, O> {
  readonly data: D;
  readonly ctx: Context;
  readonly tx: Tx;
}

/** Passed to an `externalState` handler; it runs outside any transaction. */
export interface ExternalContext<D, Tr extends string, O>
  extends RunMeta,
    TransitionBuilders<D, Tr, O> {
  readonly data: D;
  readonly ctx: Context;
  /** Aborts when the step timeout elapses. */
  readonly signal: AbortSignal;
  /** 1-based number of this attempt. */
  readonly attempt: number;
  readonly maxAttempts: number;
  /** `{run_id}:{state}:{transitions}` counted as at the first attempt: stable across the retries of one entry into the state. */
  readonly idempotencyKey: string;
}

/** Passed to a wait state's signal handler inside the wait-resolution transaction. */
export interface SignalContext<D, Tr extends string, O> extends RunMeta, TransitionBuilders<D, Tr, O> {
  readonly data: D;
  readonly ctx: Context;
  readonly tx: Tx;
  /** The concrete token that received the signal. */
  readonly token: string;
  /** The principal that submitted the signal; undefined for an external webhook. */
  readonly resumedBy: string | undefined;
}

/** Business inbox metadata of a waiting state (`Workflows.pendingWaits`). */
export interface WaitMeta {
  readonly assigneeRole?: string;
  readonly assigneePrincipal?: string;
  readonly label?: string;
}

type MaybePromise<T> = T | Promise<T>;

interface SignalBranch<D> {
  readonly token: string;
  readonly meta: WaitMeta;
  readonly handler: (s: unknown, payload: unknown) => MaybePromise<Transition<D>>;
  readonly parse: (raw: unknown) => unknown;
}

interface TimeoutSpec<D> {
  readonly afterMs: number | undefined;
  readonly at: Instant | undefined;
  readonly target: string;
  readonly update: ((data: D) => D) | undefined;
}

/**
 * What a wait state waits for: one or more typed signals and an optional timeout. Build it inside
 * the state's builder function with `onSignal`, `timeout`, `timeoutAt` and `keepTokens`.
 *
 * A wait's tokens belong to the wait: the run holds them while it waits (or from its start, for a
 * token claimed at start) and releases them when the wait ends, by a signal or by its timeout.
 */
export class WaitBuilder<D, Tr extends string, To extends string, O> {
  readonly #branches: SignalBranch<D>[] = [];
  #timeout: TimeoutSpec<D> | undefined;
  #keepTokens = false;

  /**
   * Adds a typed signal branch. Several calls make a multi-event wait: the token whose signal
   * arrives first wakes the run and runs its handler.
   */
  onSignal<T>(
    token: TokenRef<T>,
    handler: (s: SignalContext<D, Tr, O>, payload: T) => MaybePromise<Transition<D>>,
    meta: WaitMeta = {},
  ): this {
    this.#branches.push({
      token: token.raw,
      meta,
      handler: handler as SignalBranch<D>["handler"],
      parse: token.parse,
    });
    return this;
  }

  /** Moves to `target` (declared by `timeoutTo` or `transitionsTo`) if no signal arrives within `afterMs`. */
  timeout(afterMs: number, target: To | Tr, update?: (data: D) => D): this {
    this.#timeout = { afterMs, at: undefined, target, update };
    return this;
  }

  /** Moves to `target` if no signal arrives before `at`. */
  timeoutAt(at: Instant, target: To | Tr, update?: (data: D) => D): this {
    this.#timeout = { afterMs: undefined, at, target, update };
    return this;
  }

  /**
   * Keeps this wait's tokens on the run after the wait ends, until the run ends. A signal sent
   * between visits is then stored (and accepted under `requireActive`), and the next time the run
   * waits on that token it takes it. Use it for a loop where the same question comes back, such as
   * an approval that escalates and returns to the same wait.
   *
   * Without it, when the wait ends (whichever branch won, or its timeout) all its tokens are
   * released and every other signal stored for them is discarded: a decision answers one question,
   * so a stale or repeated one (a second "approve" from round one) can never answer a later wait.
   * A later signal for a released token finds no run: a no-op, or `NOT_FOUND` /
   * `WORKFLOW_WAIT_NOT_FOUND` under `requireActive`.
   */
  keepTokens(): this {
    this.#keepTokens = true;
    return this;
  }

  /** @internal */
  _keepTokens(): boolean {
    return this.#keepTokens;
  }

  /** @internal */
  _branches(): readonly SignalBranch<D>[] {
    return this.#branches;
  }

  /** @internal */
  _timeout(): TimeoutSpec<D> | undefined {
    return this.#timeout;
  }
}

// ---- State definitions -------------------------------------------------------------------------

interface CommonStateOptions<Tr extends string> {
  /** Shown in the diagram and the operator UI; reword freely. */
  readonly label?: string;
  /** A declared stage key (`stages` of the kind). */
  readonly stage?: string;
  /** Every state this one may move to; checked at start-up and again at run time. */
  readonly transitionsTo?: readonly Tr[];
  /** The state may return `complete`/`fail`. */
  readonly terminal?: boolean;
  /** Attempts of a failing state, 1..20 (default 3). */
  readonly retries?: number;
  /** Backoff between attempts; the last value repeats (default 10s, 1m, 5m). */
  readonly backoffMs?: readonly number[];
  /** Per-attempt timeout of an external state (default 30s, at most 5m). */
  readonly stepTimeoutMs?: number;
  /** The compensation state entered when retries are exhausted or a `fatal` error is thrown. */
  readonly onPermanentFailure?: string;
}

export type TxStateOptions<Tr extends string> = CommonStateOptions<Tr>;
export type ExternalStateOptions<Tr extends string> = CommonStateOptions<Tr>;
export interface WaitStateOptions<Tr extends string, To extends string> extends CommonStateOptions<Tr> {
  /** The state a timeout moves to (drawn as `: timeout`). */
  readonly timeoutTo?: To;
}

/** @internal */
export interface ErasedTransition {
  readonly kind: TransitionKind;
  readonly next: string;
  readonly sleepMs: number | undefined;
  readonly sleepUntilAt: Instant | undefined;
  readonly dataJson: string;
  readonly outputJson: string | undefined;
  readonly errorCode: string;
  readonly errorMessage: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly events: readonly DomainEvent[];
}

/** @internal */
export function eraseTransition(tr: unknown): ErasedTransition {
  if (!(tr instanceof Transition)) {
    throw new Error("workflow: state handler did not return a Transition");
  }
  return {
    kind: tr.kind,
    next: tr.next,
    sleepMs: tr.sleepMs,
    sleepUntilAt: tr.sleepUntilAt,
    dataJson: toJson(tr.data),
    outputJson: tr.hasOutput ? toJson(tr.output) : undefined,
    errorCode: tr.errorCode,
    errorMessage: tr.errorMessage,
    attrs: tr.attrs,
    events: tr.events,
  };
}

/** @internal what the engine passes to every handler runner. */
export interface RunFacts {
  readonly meta: RunMeta;
  readonly ctx: Context;
  readonly rawData: string | undefined;
}

/** @internal */
export interface ErasedWait {
  readonly branches: readonly {
    readonly token: string;
    readonly meta: WaitMeta;
    readonly handle: (
      facts: RunFacts,
      tx: Tx,
      token: string,
      resumedBy: string | undefined,
      rawPayload: string | undefined,
    ) => Promise<ErasedTransition>;
  }[];
  readonly timeout:
    | {
        readonly afterMs: number | undefined;
        readonly at: Instant | undefined;
        readonly target: string;
        readonly update: ((rawData: string | undefined) => string) | undefined;
      }
    | undefined;
  /** The wait keeps its tokens on the run when it ends (`WaitBuilder.keepTokens`). */
  readonly keepTokens: boolean;
}

/** @internal */
export interface StateDef {
  readonly name: string;
  readonly label: string;
  readonly stage: string;
  readonly kind: StateKind;
  readonly transitions: readonly string[];
  readonly timeoutTarget: string;
  readonly errorTarget: string;
  readonly terminal: boolean;
  readonly maxAttempts: number;
  readonly backoffMs: readonly number[];
  readonly stepTimeoutMs: number;
  readonly runTx?: (facts: RunFacts, tx: Tx) => Promise<ErasedTransition>;
  readonly runExternal?: (
    facts: RunFacts,
    attempt: number,
    maxAttempts: number,
    signal: AbortSignal,
  ) => Promise<ErasedTransition>;
  readonly runWait?: (facts: RunFacts) => ErasedWait;
}

/** @internal */
export function allowsTarget(sd: StateDef, target: string, isTimeout: boolean, isError: boolean): boolean {
  if (isTimeout && sd.timeoutTarget === target) return true;
  if (isError && sd.errorTarget === target) return true;
  return sd.transitions.includes(target);
}

/** @internal */
export function backoffFor(sd: StateDef, attempt: number): number {
  if (sd.backoffMs.length === 0) return DEFAULT_BACKOFF_MS[0] ?? 10_000;
  const idx = Math.max(attempt - 1, 0);
  return sd.backoffMs[Math.min(idx, sd.backoffMs.length - 1)] ?? 10_000;
}

/** @internal */
export interface KindSpec {
  readonly name: string;
  readonly description: string;
  readonly version: number;
  readonly initial: string;
  readonly maxActive: number;
  readonly maxTransitions: number;
  readonly defaultTimeoutMs: number;
  readonly purgeWhenFinished: boolean;
  readonly stages: readonly Stage[];
  readonly allowManualSignal: boolean;
}

/** @internal the type-erased compiled definition the engine runs. */
export interface WorkflowDef {
  readonly spec: KindSpec;
  readonly stateOrder: readonly string[];
  readonly states: ReadonlyMap<string, StateDef>;
  readonly initData: (rawInput: string | undefined) => string;
  readonly problems: readonly string[];
}

export interface KindOptions {
  readonly description?: string;
  /** Positive integer recorded on every new run (default 1); bump it when a graph changes shape. */
  readonly version?: number;
  /** The entry state (required). */
  readonly initialState: string;
  /** Active runs of this kind one client may have at once (default 100, 1..10000). */
  readonly maxActivePerClient?: number;
  /** Committed transitions per run, a guard against loops (default 256, 1..10000). */
  readonly maxTransitions?: number;
  /** Overall run deadline in ms; 0 or omitted for none; at most 365 days. */
  readonly defaultTimeoutMs?: number;
  /** Wipe input, data, output, resume payloads and transition details when a run ends. */
  readonly purgeWhenFinished?: boolean;
  readonly stages?: readonly Stage[];
  /** Let operators holding `{app}:admin:workflows:signal` deliver a signal by hand. */
  readonly allowOperatorSignal?: boolean;
}

declare const KIND_TYPES: unique symbol;

/** A workflow type declared once in code: typed input `I`, durable state data `D` and output `O`. */
export interface WorkflowKind<I, D, O> {
  readonly name: string;
  /** @internal */
  readonly spec: KindSpec;
  readonly [KIND_TYPES]?: (input: I, data: D, output: O) => void;
  /** Starts defining the state machine; `initData` maps the input to the first state data. */
  define(initData: (input: I) => D): WorkflowBuilder<I, D, O>;
}

/** Declares a workflow kind. A bad declaration is reported by `register`, never thrown. */
export function defineKind<I, D, O>(name: string, options: KindOptions): WorkflowKind<I, D, O> {
  const spec: KindSpec = {
    name,
    description: options.description ?? "",
    version: options.version ?? 1,
    initial: options.initialState,
    maxActive: options.maxActivePerClient ?? DEFAULT_MAX_ACTIVE_PER_CLIENT,
    maxTransitions: options.maxTransitions ?? DEFAULT_MAX_TRANSITIONS,
    defaultTimeoutMs: options.defaultTimeoutMs ?? 0,
    purgeWhenFinished: options.purgeWhenFinished ?? false,
    stages: options.stages ?? [],
    allowManualSignal: options.allowOperatorSignal ?? false,
  };
  const kind: WorkflowKind<I, D, O> = {
    name,
    spec,
    define: (initData) => new WorkflowBuilder<I, D, O>(spec, initData),
  };
  return Object.freeze(kind);
}

function quote(s: string): string {
  return JSON.stringify(s);
}

/**
 * Builds the state machine of a kind. Add states with `txState`, `externalState` and `waitState`,
 * then pass the builder to `Workflows.register`, which validates the whole graph at once.
 */
export class WorkflowBuilder<I, D, O> {
  readonly #spec: KindSpec;
  readonly #initData: (input: I) => D;
  readonly #order: string[] = [];
  readonly #states = new Map<string, StateDef>();
  readonly #problems: string[] = [];

  /** @internal */
  constructor(spec: KindSpec, initData: (input: I) => D) {
    this.#spec = spec;
    this.#initData = initData;
    if (typeof initData !== "function") {
      this.#problems.push("workflow: define requires an initData function");
    }
  }

  #add(sd: StateDef): void {
    if (!NAME_PATTERN.test(sd.name)) {
      this.#problems.push(`state name ${quote(sd.name)} must match [a-z][a-z0-9-]{0,62}`);
    }
    if (this.#states.has(sd.name)) {
      this.#problems.push(`duplicate state ${quote(sd.name)}`);
      return;
    }
    this.#order.push(sd.name);
    this.#states.set(sd.name, sd);
  }

  #common(
    name: string,
    kind: StateKind,
    o: CommonStateOptions<string> & { readonly timeoutTo?: string },
  ): Omit<StateDef, "runTx" | "runExternal" | "runWait"> {
    return {
      name,
      label: o.label ?? "",
      stage: o.stage ?? "",
      kind,
      transitions: [...(o.transitionsTo ?? [])],
      timeoutTarget: o.timeoutTo ?? "",
      errorTarget: o.onPermanentFailure ?? "",
      terminal: o.terminal ?? false,
      maxAttempts: o.retries ?? DEFAULT_STEP_RETRIES,
      backoffMs: o.backoffMs !== undefined && o.backoffMs.length > 0 ? [...o.backoffMs] : [...DEFAULT_BACKOFF_MS],
      stepTimeoutMs: o.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS,
    };
  }

  /**
   * A state that runs inside the engine's transaction: writes through `s.tx` commit atomically with
   * the transition. Its `goto` targets are checked against `transitionsTo` at compile time.
   */
  txState<const Tr extends string = never>(
    name: string,
    options: TxStateOptions<Tr>,
    handler: (s: TxContext<D, Tr, O>) => MaybePromise<Transition<D>>,
  ): this {
    if (typeof handler !== "function") this.#problems.push(`state ${quote(name)}: nil handler`);
    const builders = transitionBuilders<D, Tr, O>();
    this.#add({
      ...this.#common(name, "TX", options),
      runTx: async (facts, tx) => {
        const s: TxContext<D, Tr, O> = {
          ...facts.meta,
          ...builders,
          data: fromJson<D>(facts.rawData),
          ctx: facts.ctx,
          tx,
        };
        return eraseTransition(await handler(s));
      },
    });
    return this;
  }

  /**
   * A state that runs outside any transaction (network calls) with a deterministic idempotency key,
   * retries and backoff. Throw `retryAfter(...)` or `fatal(...)` to steer the retries.
   */
  externalState<const Tr extends string = never>(
    name: string,
    options: ExternalStateOptions<Tr>,
    handler: (s: ExternalContext<D, Tr, O>) => MaybePromise<Transition<D>>,
  ): this {
    if (typeof handler !== "function") this.#problems.push(`state ${quote(name)}: nil handler`);
    const builders = transitionBuilders<D, Tr, O>();
    this.#add({
      ...this.#common(name, "EXTERNAL", options),
      runExternal: async (facts, attempt, maxAttempts, signal) => {
        const s: ExternalContext<D, Tr, O> = {
          ...facts.meta,
          ...builders,
          data: fromJson<D>(facts.rawData),
          ctx: facts.ctx,
          signal,
          attempt,
          maxAttempts,
          // the RETRY rows of earlier attempts raised `transitions`: take them off so every attempt of one entry has one key
          idempotencyKey: `${facts.meta.id}:${facts.meta.state}:${facts.meta.transitions - (attempt - 1)}`,
        };
        return eraseTransition(await handler(s));
      },
    });
    return this;
  }

  /**
   * A state that parks the run until one of the signals `build` declares arrives, or its timeout
   * fires. `build` runs each time the state is entered or woken, with the current data.
   */
  waitState<const Tr extends string = never, const To extends string = never>(
    name: string,
    options: WaitStateOptions<Tr, To>,
    build: (run: RunMeta, data: D, wait: WaitBuilder<D, Tr, To, O>) => WaitBuilder<D, Tr, To, O>,
  ): this {
    if (typeof build !== "function") this.#problems.push(`state ${quote(name)}: nil wait builder`);
    const builders = transitionBuilders<D, Tr, O>();
    this.#add({
      ...this.#common(name, "WAIT", options),
      runWait: (facts) => {
        const data = fromJson<D>(facts.rawData);
        const wb = build(facts.meta, data, new WaitBuilder<D, Tr, To, O>());
        const branches = wb._branches().map((b) => ({
          token: b.token,
          meta: b.meta,
          handle: async (
            f: RunFacts,
            tx: Tx,
            token: string,
            resumedBy: string | undefined,
            rawPayload: string | undefined,
          ): Promise<ErasedTransition> => {
            const payload =
              rawPayload === undefined || rawPayload === "null" ? undefined : b.parse(JSON.parse(rawPayload));
            const s: SignalContext<D, Tr, O> = {
              ...f.meta,
              ...builders,
              data: fromJson<D>(f.rawData),
              ctx: f.ctx,
              tx,
              token,
              resumedBy,
            };
            return eraseTransition(await b.handler(s, payload));
          },
        }));
        const t = wb._timeout();
        return {
          branches,
          keepTokens: wb._keepTokens(),
          timeout:
            t === undefined
              ? undefined
              : {
                  afterMs: t.afterMs,
                  at: t.at,
                  target: t.target,
                  update:
                    t.update === undefined
                      ? undefined
                      : (raw: string | undefined): string => toJson(t.update?.(fromJson<D>(raw)) as D),
                },
        };
      },
    });
    return this;
  }

  /** Every graph, naming and limit problem of this definition, all at once. Empty means valid. */
  validate(): string[] {
    return this.compile().validate();
  }

  /** The deterministic Mermaid `stateDiagram-v2` of this definition. */
  mermaid(): string {
    return mermaidOf(this.#spec, this.#order, this.#states);
  }

  /** @internal */
  compile(): CompiledDef {
    const def: WorkflowDef = {
      spec: this.#spec,
      stateOrder: [...this.#order],
      states: new Map(this.#states),
      initData: (rawInput) => {
        const input = fromJson<I>(rawInput);
        return toJson(this.#initData(input));
      },
      problems: [...this.#problems],
    };
    return new CompiledDef(def);
  }
}

/** @internal */
export class CompiledDef {
  readonly def: WorkflowDef;
  constructor(def: WorkflowDef) {
    this.def = def;
  }

  validate(): string[] {
    return validateDef(this.def);
  }
}

// ---- Validation --------------------------------------------------------------------------------

function validateDef(d: WorkflowDef): string[] {
  const probs = [...d.problems];
  const sp = d.spec;
  if (!NAME_PATTERN.test(sp.name)) {
    probs.push(`workflow name ${quote(sp.name)} must match [a-z][a-z0-9-]{0,62}`);
  }
  if (!Number.isInteger(sp.version) || sp.version < 1) {
    probs.push(`workflow ${quote(sp.name)}: version must be >= 1`);
  }
  if (
    !Number.isInteger(sp.maxActive) ||
    sp.maxActive < MIN_MAX_ACTIVE_PER_CLIENT ||
    sp.maxActive > MAX_MAX_ACTIVE_PER_CLIENT
  ) {
    probs.push(
      `workflow ${quote(sp.name)}: maxActive must be ${MIN_MAX_ACTIVE_PER_CLIENT}..${MAX_MAX_ACTIVE_PER_CLIENT}`,
    );
  }
  if (
    !Number.isInteger(sp.maxTransitions) ||
    sp.maxTransitions < MIN_MAX_TRANSITIONS ||
    sp.maxTransitions > MAX_MAX_TRANSITIONS
  ) {
    probs.push(
      `workflow ${quote(sp.name)}: maxTransitions must be ${MIN_MAX_TRANSITIONS}..${MAX_MAX_TRANSITIONS}`,
    );
  }
  if (!Number.isFinite(sp.defaultTimeoutMs) || sp.defaultTimeoutMs < 0 || sp.defaultTimeoutMs > MAX_DEFAULT_TIMEOUT_MS) {
    probs.push(`workflow ${quote(sp.name)}: defaultTimeoutMs must be 0..${MAX_DEFAULT_TIMEOUT_MS}`);
  }
  if (sp.initial === "") {
    probs.push(`workflow ${quote(sp.name)}: initialState is required`);
  } else if (!d.states.has(sp.initial)) {
    probs.push(`workflow ${quote(sp.name)}: initial state ${quote(sp.initial)} is not defined`);
  }

  const stageKeys = new Set<string>();
  for (const st of sp.stages) {
    if (!NAME_PATTERN.test(st.key)) {
      probs.push(`workflow ${quote(sp.name)}: stage key ${quote(st.key)} must match [a-z][a-z0-9-]{0,62}`);
    }
    if (stageKeys.has(st.key)) {
      probs.push(`workflow ${quote(sp.name)}: duplicate stage key ${quote(st.key)}`);
    }
    stageKeys.add(st.key);
  }

  for (const name of d.stateOrder) {
    const sd = d.states.get(name);
    if (sd === undefined) continue;
    if (!Number.isInteger(sd.maxAttempts) || sd.maxAttempts < 1 || sd.maxAttempts > MAX_STEP_RETRIES) {
      probs.push(`workflow ${quote(sp.name)} state ${quote(name)}: retries must be 1..${MAX_STEP_RETRIES}`);
    }
    if (!(sd.stepTimeoutMs > 0) || sd.stepTimeoutMs > MAX_STEP_TIMEOUT_MS) {
      probs.push(
        `workflow ${quote(sp.name)} state ${quote(name)}: stepTimeout must be >0 and <= ${MAX_STEP_TIMEOUT_MS}ms`,
      );
    }
    if (sd.stage !== "" && stageKeys.size > 0 && !stageKeys.has(sd.stage)) {
      probs.push(
        `workflow ${quote(sp.name)} state ${quote(name)}: stage ${quote(sd.stage)} is not declared in stages`,
      );
    }
    const hasOutgoing = sd.transitions.length > 0 || sd.timeoutTarget !== "" || sd.errorTarget !== "";
    if (!hasOutgoing && !sd.terminal) {
      probs.push(`workflow ${quote(sp.name)} state ${quote(name)}: must declare transitionsTo or terminal`);
    }
    for (const target of sd.transitions) {
      if (!d.states.has(target)) {
        probs.push(
          `workflow ${quote(sp.name)} state ${quote(name)}: transition target ${quote(target)} is not defined`,
        );
      }
    }
    if (sd.timeoutTarget !== "" && !d.states.has(sd.timeoutTarget)) {
      probs.push(
        `workflow ${quote(sp.name)} state ${quote(name)}: timeout target ${quote(sd.timeoutTarget)} is not defined`,
      );
    }
    if (sd.errorTarget !== "" && !d.states.has(sd.errorTarget)) {
      probs.push(
        `workflow ${quote(sp.name)} state ${quote(name)}: error target ${quote(sd.errorTarget)} is not defined`,
      );
    }
  }

  if (d.states.has(sp.initial)) {
    const visited = new Set<string>([sp.initial]);
    const queue: string[] = [sp.initial];
    while (queue.length > 0) {
      const cur = queue.shift() as string;
      const sd = d.states.get(cur);
      if (sd === undefined) continue;
      const edges = [...sd.transitions];
      if (sd.timeoutTarget !== "") edges.push(sd.timeoutTarget);
      if (sd.errorTarget !== "") edges.push(sd.errorTarget);
      for (const next of edges) {
        if (d.states.has(next) && !visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    for (const name of d.stateOrder) {
      if (!visited.has(name)) {
        probs.push(
          `workflow ${quote(sp.name)} state ${quote(name)}: unreachable from initial state ${quote(sp.initial)}`,
        );
      }
    }
  }
  return probs;
}

// ---- Mermaid -----------------------------------------------------------------------------------

/**
 * What a state is called inside a diagram; its label is what a reader sees. A name does not do: Mermaid
 * reads a hyphen as the start of an arrow, and note, class or default as words of its own.
 */
const mermaidId = (name: string): string => `s_${name.replaceAll("-", "_")}`;

/** @internal */
export function mermaidOf(
  spec: KindSpec,
  order: readonly string[],
  states: ReadonlyMap<string, StateDef>,
): string {
  let b = "stateDiagram-v2\n";
  if (spec.initial !== "") b += `    [*] --> ${mermaidId(spec.initial)}\n`;
  for (const name of order) {
    const sd = states.get(name);
    if (sd === undefined) continue;
    b += `    state "${(sd.label === "" ? name : sd.label).replaceAll('"', "'")}" as ${mermaidId(name)}\n`;
  }
  for (const name of order) {
    const sd = states.get(name);
    if (sd === undefined) continue;
    if (sd.terminal && sd.transitions.length === 0) {
      b += `    ${mermaidId(name)} --> [*]\n`;
    } else {
      for (const t of sd.transitions) b += `    ${mermaidId(name)} --> ${mermaidId(t)}\n`;
      if (sd.terminal) b += `    ${mermaidId(name)} --> [*]\n`;
    }
    if (sd.timeoutTarget !== "") b += `    ${mermaidId(name)} --> ${mermaidId(sd.timeoutTarget)} : timeout\n`;
    if (sd.errorTarget !== "") b += `    ${mermaidId(name)} --> ${mermaidId(sd.errorTarget)} : on error\n`;
  }
  return b;
}

/** @internal Mermaid of a definition with per-run `visited`, `current` and `failed` classes. */
export function mermaidForRunOf(
  spec: KindSpec,
  order: readonly string[],
  states: ReadonlyMap<string, StateDef>,
  run: { readonly state: string; readonly currentState: string },
  visitedNames: Iterable<string>,
): string {
  let b = mermaidOf(spec, order, states);
  const visited = new Set(visitedNames);
  b += "    classDef visited fill:#dcfce7,stroke:#16a34a,color:#14532d\n";
  b += "    classDef current fill:#dbeafe,stroke:#2563eb,stroke-width:2px,color:#1e3a8a\n";
  b += "    classDef failed fill:#fee2e2,stroke:#dc2626,stroke-width:2px,color:#7f1d1d\n";
  const terminal = run.state === "COMPLETED" || run.state === "FAILED" || run.state === "CANCELLED";
  for (const name of order) {
    if (name === run.currentState && run.state === "FAILED") b += `    class ${mermaidId(name)} failed\n`;
    else if (name === run.currentState && !terminal) b += `    class ${mermaidId(name)} current\n`;
    else if (visited.has(name) || (name === run.currentState && run.state === "COMPLETED")) {
      b += `    class ${mermaidId(name)} visited\n`;
    }
  }
  return b;
}
