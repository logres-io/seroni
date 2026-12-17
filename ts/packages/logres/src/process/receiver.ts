import {
  err,
  noopLogger,
  ok,
  parseJsonNoDuplicateKeys,
  serviceError,
  systemClock,
  type Clock,
  type Logger,
  type Result,
} from "@seroni/core";
import { problem, readBody, route, json, type Route } from "@seroni/http";
import {
  PROTOCOL_VERSION,
  parseDecisionRequest,
  type DecisionError,
  type DecisionRequest,
  type ProcessRegistry,
} from "@seroni/process";
import {
  gateFailureToServiceError,
  verifyReceiverGate,
  type HeaderEntry,
  type ReceiverGateConfig,
} from "../signature.ts";

export const DEFAULT_PREFIX = "/fc";

/** Where the platform posts a decision request for `code`: `{prefix}/process/{code}/decide`. */
export function decidePath(code: string, prefix: string = DEFAULT_PREFIX): string {
  return `${prefix}/process/${code}/decide`;
}

export interface ProcessReceiverOptions {
  readonly registry: ProcessRegistry;
  /** The same gate the dispatch and scheduled-job receivers use. */
  readonly gate: ReceiverGateConfig;
  readonly prefix?: string;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly ready?: boolean;
}

/**
 * Answers `POST {prefix}/process/{code}/decide`. The coordinator owns instances, locks and deferral;
 * this only turns one signed request into one decision.
 */
export class ProcessReceiver {
  readonly prefix: string;
  readonly #registry: ProcessRegistry;
  readonly #gate: ReceiverGateConfig;
  readonly #clock: Clock;
  readonly #logger: Logger;
  #ready: boolean;

  constructor(opts: ProcessReceiverOptions) {
    const prefix = (opts.prefix ?? DEFAULT_PREFIX).trim();
    if (!prefix.startsWith("/") || (prefix.length > 1 && prefix.endsWith("/"))) {
      throw new Error(`Invalid receivers prefix '${prefix}' (must start with '/' and have no trailing '/')`);
    }
    this.prefix = prefix;
    this.#registry = opts.registry;
    this.#gate = opts.gate;
    this.#clock = opts.clock ?? systemClock();
    this.#logger = opts.logger ?? noopLogger();
    this.#ready = opts.ready ?? true;
  }

  setReady(ready: boolean): void {
    this.#ready = ready;
  }

  /**
   * Order matches the dispatch receiver: an unknown code is a 404 before any signature work, then
   * readiness, then the signature gate, then the body.
   */
  async handleDecide(
    headers: Headers | readonly HeaderEntry[],
    bodyBytes: Uint8Array,
    code: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    const def = this.#registry.get(code);
    if (def === undefined) return problem(serviceError(404, "NOT_FOUND", "no route for this path"));
    if (!this.#ready) return problem(serviceError(503, "UNAVAILABLE", "the receivers are not ready"));

    const gate = verifyReceiverGate({ ...this.#gate, clock: this.#gate.clock ?? this.#clock }, headers, bodyBytes);
    if (!gate.ok) {
      this.#logger.warn("receiver authentication refused", { reason: gate.error.reason });
      return problem(gateFailureToServiceError(gate.error));
    }

    const req = readRequest(bodyBytes);
    if (!req.ok) return problem(serviceError(400, "VALIDATION", req.error));
    if (req.value.protocolVersion !== PROTOCOL_VERSION) {
      return problem(serviceError(400, "VALIDATION", "unsupported protocolVersion"));
    }
    if (req.value.processCode !== code) {
      return problem(serviceError(400, "VALIDATION", "processCode does not match the request path"));
    }

    const out = await def.handleDecision(req.value, signal);
    if (!out.ok) return this.#refuse(code, out.error);
    return json(200, out.value);
  }

  #refuse(code: string, e: DecisionError): Response {
    // The handler's own error can hold event data, so only its type reaches the log.
    this.#logger.error("process decision failed", {
      process: code,
      reason: e.code,
      cause: e.cause instanceof Error ? e.cause.name : e.cause === undefined ? undefined : typeof e.cause,
    });
    switch (e.code) {
      case "MALFORMED_REQUEST":
      case "DECODE_EVENT":
        return problem(serviceError(400, "VALIDATION", e.message));
      case "DECODE_STATE":
      case "HANDLER_FAILED":
      case "INVALID_DECISION":
        return problem(serviceError(500, "INTERNAL", "the decision could not be produced"));
    }
  }

  /** Routes to mount on `@seroni/http` (`compileApp`), next to the other receivers' routes. */
  routes(): readonly Route[] {
    return [
      route({
        method: "POST",
        path: `${this.prefix}/process/:code/decide`,
        module: "process",
        auth: "public",
        handler: async (req, c) => {
          const bytes = await readBody(req, c.maxBodyBytes);
          if (!bytes.ok) return bytes;
          return this.handleDecide(req.headers, bytes.value, c.params["code"] ?? "");
        },
      }),
    ];
  }
}

function readRequest(bytes: Uint8Array): Result<DecisionRequest, string> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return err("the request body is not UTF-8");
  }
  const parsed = parseJsonNoDuplicateKeys(text);
  if (!parsed.ok) return err("the request is not valid JSON");
  const req = parseDecisionRequest(parsed.value);
  if (!req.ok) return err(`invalid decision request: ${req.error.join("; ")}`);
  return ok(req.value);
}
