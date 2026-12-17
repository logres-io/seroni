import type { Clock, CounterFamily, Ids, Logger, TimerFamily } from "@seroni/core";
import type { Db } from "@seroni/db";
import type { Events, OutboxWriter } from "@seroni/usecase";
import type { WorkflowDef } from "./definition.ts";
import type { WorkflowPushes } from "./push.ts";

export interface EngineMetrics {
  readonly started: CounterFamily;
  readonly finished: CounterFamily;
  readonly transitions: CounterFamily;
  readonly stateTime: TimerFamily;
  readonly waitTime: TimerFamily;
  readonly repaired: CounterFamily;
}

/** What the module works with once built; shared by the worker, the plan steps, the reads and the loops. */
export interface EngineCore {
  readonly appName: string;
  readonly env: string;
  readonly db: Db;
  readonly clock: Clock;
  readonly ids: Ids;
  readonly logger: Logger;
  readonly outbox: OutboxWriter;
  readonly events: Events;
  readonly budgetMs: number;
  readonly maxSleepHopMs: number;
  readonly maxPayload: number;
  readonly poolId: string | undefined;
  readonly poolCode: string | undefined;
  readonly repairGraceMs: number;
  readonly pushes: WorkflowPushes | undefined;
  /** `workflow.progress-interval`. */
  readonly pushEveryMs: number;
  readonly metrics: EngineMetrics;
  readonly defs: Map<string, WorkflowDef>;
  /** The application's code on the platform; until delivery is bound, the application's name. */
  application: string;
  /** Where the platform delivers the wake jobs; empty until something delivers them. */
  target: string;
}
