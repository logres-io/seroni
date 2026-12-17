import type { Db } from "@seroni/db";
import { DispatchResults, type Receivers } from "@seroni/logres";
import { retryOnConflict, type UseCaseRunner } from "@seroni/usecase";
import { SampleItemId } from "./domain.ts";
import { REVIEW_JOB, type SampleItemUseCases } from "./usecases.ts";

/**
 * The named dispatch endpoint the review timer is delivered to
 * (`POST {flowcatalyst.receivers.path}/dispatch/sample-items-review`). It is this aggregate's own, so
 * a failure or a slow delivery here never holds up another consumer.
 */
export const REVIEW_ENDPOINT = "sample-items-review";

/** The name a delivery is claimed under in `fw_dispatch_once`. */
const REVIEW_HANDLER = "flag-sample-item";

export interface ReviewDeps {
  readonly db: Db;
  readonly runner: UseCaseRunner;
  readonly useCases: SampleItemUseCases;
}

function reviewedId(data: unknown): unknown {
  return typeof data === "object" && data !== null ? (data as { readonly id?: unknown }).id : undefined;
}

/**
 * Registers the review timer's handler. A delivery can arrive more than once and a timer cannot be
 * taken back, so the claim in `fw_dispatch_once` skips a job done already, and the use case makes no
 * change to a sample item closed or flagged since. It answers ack when nothing is left to do, reject
 * for a delivery that can never be processed, and throws for a failure that may pass: the platform
 * delivers again.
 */
export function registerReview(receivers: Receivers, deps: ReviewDeps): void {
  receivers.onDispatchNamed(REVIEW_ENDPOINT, REVIEW_JOB, async (ctx, delivery) => {
    const id = SampleItemId.parse(reviewedId(delivery.data));
    if (!id.ok) return DispatchResults.reject("the delivery names no sample item");

    // One transaction: the claim, the sample item, its event and its audit row commit together, so a
    // delivery that fails half way is done again in full.
    const done = await delivery.once(deps.db, REVIEW_HANDLER, async (tx) => {
      const run = await deps.runner.runJoined(deps.useCases.flag, ctx, { id: id.value }, tx, {
        conflict: retryOnConflict(3),
      });
      if (run.ok) return "flagged";
      if (run.error.kind === "NOT_FOUND") return "missing";
      throw new Error(`flag-sample-item failed: ${run.error.code}`);
    });
    if (!done.ok) throw new Error(`the review could not be stored: ${done.error.kind}`);
    return done.value.kind === "ran" && done.value.value === "missing"
      ? DispatchResults.reject("the sample item does not exist")
      : DispatchResults.ack();
  });
}
