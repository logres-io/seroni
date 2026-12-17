import type { Clock, Context, Ids, Instant, Logger, Permission } from "@seroni/core";
import type { ClientId } from "@seroni/core";
import type { Db } from "@seroni/db";
import type { Runs } from "@seroni/longrun";
import type { ObjectStores } from "@seroni/objectstore";
import type { Protector } from "@seroni/protect";
import type { Events, UseCaseRunner } from "@seroni/usecase";
import type { HookTable } from "./hooks.ts";
import type { PurgePrefixConfig } from "./settings.ts";
import type { PlatformSource } from "./source.ts";
import type { ClientState } from "./state.ts";

/** What the registry, its use cases and the steps of its runs share once the module is built. */
export interface LifecycleInner {
  readonly db: Db;
  readonly runner: UseCaseRunner;
  readonly runs: Runs;
  readonly clock: Clock;
  readonly ids: Ids;
  readonly events: Events;
  readonly logger: Logger;
  readonly hooks: HookTable;
  readonly stores: ObjectStores | undefined;
  readonly protector: Protector | undefined;
  readonly exportStore: string | undefined;
  readonly prefixes: readonly PurgePrefixConfig[];
  readonly exportPermission: Permission | undefined;
  readonly isOperator: (ctx: Context) => boolean;
  readonly transitionAttempts: number;
  readonly purgeLeadMs: number;
  readonly minWaitMs: number;
  readonly backupRetentionMs: number;
  /** The application's code; its name until `connectPlatform` gives the code on the platform. */
  application: string;
  /** Set by `connectPlatform`: the platform, and where it delivers the module's own jobs. */
  source: PlatformSource | undefined;
  target: string | undefined;
  /** Drops the client's cached row on this replica. */
  forget(client: ClientId): void;
  /** Logs and counts a change of state; nothing when the state is the same. */
  changed(client: ClientId, from: ClientState | undefined, to: ClientState, cause: string): void;
}

export function laterInstant(a: Instant, b: Instant): Instant {
  return b > a ? b : a;
}

export function plusMs(at: Instant, ms: number): Instant {
  return (at + ms) as Instant;
}
