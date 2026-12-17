import type {
  Clock,
  Context,
  CounterFamily,
  Ids,
  Logger,
  Permission,
  Result,
  TimerFamily,
} from "@seroni/core";
import type { Db, DbError, Tx } from "@seroni/db";
import type { ObjectStores } from "@seroni/objectstore";
import { Events, OutboxWriter, type JsonObject } from "@seroni/usecase";
import type { Work } from "./kind.ts";
import type { Disposition } from "./worker.ts";

/** One progress push of a run: what `@seroni/push` is given to write. */
export interface RunPush {
  readonly topic: string;
  /** Always `long-run.changed`. */
  readonly type: string;
  /** `{id, kind, state, done, total, steps}`: counts and a state, never a value of the application's. */
  readonly data: JsonObject;
}

/**
 * The part of the push module this module needs (contract section 10). `publish` writes the push
 * in `tx`, the transaction of the step or transition that changed the run, so a push exists
 * exactly when the change committed. An error rolls that transaction back.
 */
export interface RunPushes {
  /** The push module's application code: the first segment of every topic. */
  readonly application: string;
  publish(
    tx: Tx,
    ctx: Context,
    push: RunPush,
    /** Takes what must happen only once `tx` has committed. */
    onCommit: (fn: () => void) => void,
  ): Promise<Result<void, DbError | { readonly message: string }>>;
}

/**
 * Asked before a delivery from the platform (or the local driver) does anything: `undefined` lets it
 * through, a disposition is the answer and the run is not touched. The client lifecycle holds back
 * the runs of a client that is not served with it. The repair loop does not ask: the time limit of a
 * held run still ends it.
 */
export type DeliveryGate = (
  ctx: Context,
  kind: string,
) => Promise<Result<Disposition | undefined, { readonly message: string }>>;

/** Delivery counters and timers. */
export interface RunMetrics {
  readonly started: CounterFamily;
  readonly finished: CounterFamily;
  readonly stepped: CounterFamily;
  readonly stepTime: TimerFamily;
  readonly repaired: CounterFamily;
}

/** What the module works with once built; shared by the worker, the reads, the loops and the routes. */
export interface RunsInner {
  readonly db: Db;
  readonly clock: Clock;
  readonly ids: Ids;
  readonly logger: Logger;
  readonly outbox: OutboxWriter;
  readonly events: Events;
  readonly pushes: RunPushes | undefined;
  readonly stores: ObjectStores | undefined;
  readonly signResults: boolean;
  readonly local: boolean;
  readonly base: string;
  readonly readAll: Permission | undefined;
  readonly cancelAll: Permission | undefined;
  readonly budgetMs: number;
  readonly backoffMs: number;
  readonly pushEveryMs: number;
  readonly maxCheckpoint: number;
  readonly maxResult: number;
  readonly poolId: string | undefined;
  readonly repairGraceMs: number;
  readonly metrics: RunMetrics;
  readonly kinds: Map<string, Work>;
  /** The application's code; until `deliverTo` the application's name. */
  application: string;
  /** Where the runs' jobs are delivered; empty until something delivers them. */
  target: string;
  /** Set by `Runs.gateDeliveries`. */
  gate: DeliveryGate | undefined;
}
