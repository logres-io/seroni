/**
 * Test helpers for applications using `@seroni/metering`: {@link TestMeteringPlatform}
 * (in-process stand-in for `POST /api/usage/check`) and {@link recordedUsage} (reads `USAGE`
 * outbox rows back from PostgreSQL).
 */

import {
  err,
  ok,
  parseRfc3339,
  type Instant,
  type Result,
} from "@seroni/core";
import type { Db } from "@seroni/db";
import {
  databaseError,
  platformUnavailableError,
  serializationError,
  type MeteringError,
  type PlatformCheckError,
} from "./errors.ts";
import {
  CheckReply,
  type CheckQuestion,
  type MeteringPlatform,
} from "./platform.ts";

/**
 * Stand-in {@link MeteringPlatform} for tests.
 *
 * Every check returns `CheckReply.unlimited()` unless `answer` configured a reply for
 * `(client, meter)` or `fail` set an error.
 */
export class TestMeteringPlatform implements MeteringPlatform {
  readonly #application: string;
  #disabled = false;
  readonly #answers = new Map<string, CheckReply>();
  #failure: PlatformCheckError | undefined;
  #delayMs: number | undefined;
  readonly #questions: CheckQuestion[] = [];

  constructor(application: string) {
    this.#application = application;
  }

  #key(client: string, meter: string): string {
    return `${client}\0${meter}`;
  }

  application(): string {
    return this.#application;
  }

  enabled(): boolean {
    return !this.#disabled;
  }

  /** Marks the stand-in disabled so the `platform` driver refuses start-up. */
  disable(): void {
    this.#disabled = true;
  }

  /** Re-enables the stand-in. */
  enable(): void {
    this.#disabled = false;
  }

  /** Sets the reply returned for subsequent checks matching `(client, meter)`. */
  answer(client: string, meter: string, reply: CheckReply): void {
    this.#answers.set(this.#key(client, meter), reply);
  }

  /** Makes all subsequent checks fail with `error` (or succeed again when `undefined`). */
  fail(error: PlatformCheckError | undefined): void {
    this.#failure = error;
  }

  /** Adds an artificial delay in milliseconds before answering checks (for timeout tests). */
  setDelayMs(delayMs: number | undefined): void {
    this.#delayMs = delayMs;
  }

  /** Returns every {@link CheckQuestion} received so far, in order (cached hits ask nothing). */
  questions(): readonly CheckQuestion[] {
    return [...this.#questions];
  }

  /** Clears recorded questions. */
  clearQuestions(): void {
    this.#questions.length = 0;
  }

  async check(
    question: CheckQuestion,
    _timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Result<CheckReply, PlatformCheckError>> {
    if (this.#delayMs !== undefined && this.#delayMs > 0) {
      const completed = await sleepWithSignal(this.#delayMs, signal);
      if (!completed) {
        return err(platformUnavailableError("quota check cancelled"));
      }
    }

    this.#questions.push({ ...question });

    if (this.#failure !== undefined) {
      return err(this.#failure);
    }

    const configured = this.#answers.get(this.#key(question.clientCode, question.meter));
    return ok(configured ?? CheckReply.unlimited());
  }
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** One `USAGE` row read back from `outbox_messages` via {@link recordedUsage}. */
export interface RecordedUsage {
  /** Outbox row id (also the entry's deduplication id on the platform). */
  readonly id: string;
  /** Declared meter code from the JSON payload. */
  readonly meter: string;
  /** Quantity from the JSON payload. */
  readonly quantity: number;
  /** Instant from the JSON payload (`occurredAt`). */
  readonly occurredAt: Instant;
  /** Client code from the JSON payload (`clientCode`). */
  readonly clientCode: string;
  /** Correlation id from the JSON payload (`correlationId`). */
  readonly correlationId: string;
  /** Optional reference from the JSON payload (`reference`). */
  readonly reference?: string;
  /** Value of the `outbox_messages.client_id` column. */
  readonly clientId: string;
  /** Value of the `outbox_messages.status` column. */
  readonly status: number;
  /** Exact raw JSON payload stored in `outbox_messages.payload`. */
  readonly payload: string;
}

/**
 * Reads every `USAGE` row from `outbox_messages` in creation order (delivered or not).
 */
export async function recordedUsage(db: Db): Promise<Result<readonly RecordedUsage[], MeteringError>> {
  const res = await db.query(
    "SELECT id, COALESCE(client_id, '') AS client_id, status, payload " +
      "FROM outbox_messages WHERE type = 'USAGE' ORDER BY created_at, id",
  );
  if (!res.ok) {
    return err(databaseError(res.error.message, res.error));
  }

  const out: RecordedUsage[] = [];
  for (const row of res.value.rows) {
    const id = String(row["id"] ?? "");
    const clientId = String(row["client_id"] ?? "");
    const status = Number(row["status"] ?? 0);
    const payload = String(row["payload"] ?? "");

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payload) as Record<string, unknown>;
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return err(serializationError(`USAGE row '${id}' cannot be read: ${msg}`));
    }

    const rawOccurredAt = parsed["occurredAt"];
    if (typeof rawOccurredAt !== "string") {
      return err(serializationError(`USAGE row '${id}' is missing occurredAt`));
    }
    const instRes = parseRfc3339(rawOccurredAt);
    if (!instRes.ok) {
      return err(
        serializationError(`USAGE row '${id}' has invalid occurredAt '${rawOccurredAt}': ${instRes.error}`),
      );
    }

    const meter = typeof parsed["meter"] === "string" ? parsed["meter"] : "";
    const quantity = typeof parsed["quantity"] === "number" ? parsed["quantity"] : 0;
    const clientCode = typeof parsed["clientCode"] === "string" ? parsed["clientCode"] : "";
    const correlationId = typeof parsed["correlationId"] === "string" ? parsed["correlationId"] : "";
    const reference =
      typeof parsed["reference"] === "string" ? parsed["reference"] : undefined;

    out.push({
      id,
      meter,
      quantity,
      occurredAt: instRes.value,
      clientCode,
      correlationId,
      ...(reference !== undefined ? { reference } : {}),
      clientId,
      status,
      payload,
    });
  }

  return ok(out);
}
