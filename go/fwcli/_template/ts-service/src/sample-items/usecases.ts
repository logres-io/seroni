import { err, formatRfc3339, instantFromMillis, ok, useCaseName, type Clock, type Context, type Ids, type Result } from "@seroni/core";
import {
  Grant,
  andDispatch,
  auditCommand,
  authorizationError,
  command,
  createDispatchJob,
  freshFor,
  internalUseCaseError,
  mapLoaded,
  noChange,
  notFoundError,
  requirePermission,
  save,
  type DomainEvent,
  type Events,
  type UseCase,
  type UseCaseError,
} from "@seroni/usecase";
import {
  MANAGE_PERMISSION,
  SAMPLE_ITEM_CLOSED,
  SAMPLE_ITEM_FLAGGED,
  SAMPLE_ITEM_ID_PREFIX,
  SAMPLE_ITEM_OPENED,
  closed,
  flagged,
  newSampleItem,
  type SampleItemId,
  type SampleItemTitle,
} from "./domain.ts";
import { sampleItemRepository } from "./repository.ts";

// The use cases are the only way a sample item changes: the JSON operations and the receiver of the
// review timer all run them.

/**
 * The code of the review timer's dispatch job. It starts with the application's code: the platform
 * signs a job that has no subscription with that application's service account.
 */
export const REVIEW_JOB = "sample-app:sample-domain:sample-item:review";

/** How long after it was opened a sample item is looked at again. */
export const REVIEW_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export interface SampleItemUseCaseDeps {
  readonly ids: Ids;
  readonly clock: Clock;
  readonly events: Events;
  /** The address of this service's review endpoint (`receivers.dispatchTarget`), handed in as a value. */
  readonly reviewTarget: string;
}

export interface OpenSampleItem {
  readonly title: SampleItemTitle;
}

/** The command of the use cases that change one stored sample item. */
export interface SampleItemCommand {
  readonly id: SampleItemId;
}

export interface SampleItemUseCases {
  readonly open: UseCase<OpenSampleItem, DomainEvent>;
  readonly close: UseCase<SampleItemCommand, DomainEvent>;
  readonly flag: UseCase<SampleItemCommand, DomainEvent>;
}

export const sampleItemNotFound = (): UseCaseError =>
  notFoundError("SAMPLE_ITEM_NOT_FOUND", "There is no such sample item.");

function openSampleItem(deps: SampleItemUseCaseDeps): UseCase<OpenSampleItem, DomainEvent> {
  return {
    name: useCaseName("open-sample-item"),
    authorize: (ctx) => requirePermission(ctx, MANAGE_PERMISSION),
    auditData: auditCommand<OpenSampleItem>({ title: "include" }),
    async execute(ctx, authorized) {
      const { title } = command(authorized);
      const id = deps.ids.next(SAMPLE_ITEM_ID_PREFIX);
      const now = deps.clock.now();
      const reviewAt = instantFromMillis(now + REVIEW_AFTER_MS);
      // The review timer: a dispatch job to this service's own review endpoint, which the platform
      // holds until it is due. It is part of the plan, so it is written in the transaction that
      // stores the sample item, or not at all. The key makes a use case that runs twice set one timer.
      const timer = createDispatchJob({
        code: REVIEW_JOB,
        targetUrl: deps.reviewTarget,
        jsonPayload: { id },
        scheduledFor: reviewAt,
        idempotencyKey: `review:${id}`,
      });
      if (!timer.ok) return err(internalUseCaseError("REVIEW_TIMER", timer.error));
      const event = deps.events.of(ctx, SAMPLE_ITEM_OPENED, id, {
        sampleItemId: id,
        title,
        reviewAt: formatRfc3339(reviewAt),
      });
      return ok(andDispatch(save(freshFor(ctx, newSampleItem(id, title, now)), sampleItemRepository, event), timer.value));
    },
  };
}

function closeSampleItem(deps: SampleItemUseCaseDeps): UseCase<SampleItemCommand, DomainEvent> {
  return {
    name: useCaseName("close-sample-item"),
    authorize: (ctx) => requirePermission(ctx, MANAGE_PERMISSION),
    auditData: auditCommand<SampleItemCommand>({ id: "include" }),
    async execute(ctx, authorized, db) {
      const { id } = command(authorized);
      const found = await sampleItemRepository.find(db, ctx.client, id);
      if (!found.ok) return found;
      if (found.value === undefined) return err(sampleItemNotFound());
      if (found.value.value.status === "CLOSED") return ok(noChange("already closed"));
      const next = mapLoaded(found.value, (current) => closed(current, deps.clock.now()));
      return ok(save(next, sampleItemRepository, deps.events.of(ctx, SAMPLE_ITEM_CLOSED, id, { sampleItemId: id })));
    },
  };
}

/** Only the application's service principal, which a receiver runs as: a person cannot flag. */
function requireService(ctx: Context): Result<Grant, UseCaseError> {
  return ctx.principal?.kind === "service"
    ? ok(Grant.service())
    : err(authorizationError("SERVICE_REQUIRED", "Only a service may do this."));
}

function flagSampleItem(deps: SampleItemUseCaseDeps): UseCase<SampleItemCommand, DomainEvent> {
  return {
    name: useCaseName("flag-sample-item"),
    authorize: requireService,
    auditData: auditCommand<SampleItemCommand>({ id: "include" }),
    // A timer cannot be taken back, so this decides from the state it finds: a sample item closed or
    // flagged since the timer was set is no change.
    async execute(ctx, authorized, db) {
      const { id } = command(authorized);
      const found = await sampleItemRepository.find(db, ctx.client, id);
      if (!found.ok) return found;
      if (found.value === undefined) return err(sampleItemNotFound());
      const { status, flagged: already } = found.value.value;
      if (status === "CLOSED" || already) return ok(noChange("closed or flagged already"));
      const next = mapLoaded(found.value, (current) => flagged(current, deps.clock.now()));
      return ok(save(next, sampleItemRepository, deps.events.of(ctx, SAMPLE_ITEM_FLAGGED, id, { sampleItemId: id })));
    },
  };
}

export function sampleItemUseCases(deps: SampleItemUseCaseDeps): SampleItemUseCases {
  return { open: openSampleItem(deps), close: closeSampleItem(deps), flag: flagSampleItem(deps) };
}
