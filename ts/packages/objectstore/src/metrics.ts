import type { Clock, CounterFamily, Metrics, Result, TimerFamily } from "@seroni/core";
import { isStoreFailure, type ObjectStoreError } from "./errors.ts";
import type {
  Lister,
  Multiparter,
  ObjectMetadata,
  ObjectStore,
  Presigner,
  StoredObject,
  Streamer,
} from "./types.ts";

export interface StoreObserver {
  readonly clock: Clock;
  readonly durations: TimerFamily;
  readonly failures: CounterFamily;
}

export function createStoreObserver(metrics: Metrics, clock: Clock): StoreObserver {
  const durations = metrics.timer(
    "fw_objectstore_operation_duration_seconds",
    "Time an object store operation took, by store and operation.",
    ["store", "operation"],
  );
  const failures = metrics.counter(
    "fw_objectstore_operation_errors_total",
    "Object store operations that failed unexpectedly (excluding invalid arguments, unsupported capabilities and missing uploads).",
    "store",
    "operation",
  );
  return { clock, durations, failures };
}

export async function observeOp<T>(
  storeName: string,
  operation: string,
  observer: StoreObserver | undefined,
  fn: () => Promise<Result<T, ObjectStoreError>>,
): Promise<Result<T, ObjectStoreError>> {
  const startMs = observer ? observer.clock.monotonicMs() : 0;
  const res = await fn();
  if (observer) {
    const elapsedMs = Math.max(0, observer.clock.monotonicMs() - startMs);
    observer.durations.labels(storeName, operation).recordMs(elapsedMs);
    if (!res.ok && isStoreFailure(res.error)) {
      observer.failures.labels(storeName, operation).inc();
    }
  }
  return res;
}

const UNWRAP_SYM = Symbol.for("seroni.objectstore.unwrap");

interface WrappedStore extends ObjectStore {
  readonly [UNWRAP_SYM]: {
    readonly inner: ObjectStore;
    readonly observer: StoreObserver;
  };
}

export function unwrapStore(store: ObjectStore): {
  readonly inner: ObjectStore;
  readonly observer?: StoreObserver;
} {
  const maybe = (store as Partial<WrappedStore>)[UNWRAP_SYM];
  if (maybe) {
    return maybe;
  }
  return { inner: store };
}

/**
 * Wraps an `ObjectStore` to record operation latency and unexpected error metrics
 * while preserving all optional capabilities.
 */
export function instrumentStore(inner: ObjectStore, observer: StoreObserver): ObjectStore {
  const wrapped: WrappedStore = {
    [UNWRAP_SYM]: { inner, observer },
    get name(): string {
      return inner.name;
    },
    put(key: string, content: Uint8Array): Promise<Result<void, ObjectStoreError>> {
      return observeOp(inner.name, "put", observer, () => inner.put(key, content));
    },
    putObject(
      key: string,
      content: Uint8Array,
      contentType?: string,
    ): Promise<Result<void, ObjectStoreError>> {
      return observeOp(inner.name, "put", observer, () =>
        inner.putObject(key, content, contentType),
      );
    },
    get(key: string): Promise<Result<Uint8Array | undefined, ObjectStoreError>> {
      return observeOp(inner.name, "get", observer, () => inner.get(key));
    },
    getObject(key: string): Promise<Result<StoredObject | undefined, ObjectStoreError>> {
      return observeOp(inner.name, "get", observer, () => inner.getObject(key));
    },
    delete(key: string): Promise<Result<void, ObjectStoreError>> {
      return observeOp(inner.name, "delete", observer, () => inner.delete(key));
    },
    ...(inner.head
      ? {
          head(key: string): Promise<Result<ObjectMetadata | undefined, ObjectStoreError>> {
            return observeOp(inner.name, "head", observer, () => inner.head!(key));
          },
        }
      : {}),
    ...(inner.ping
      ? {
          ping(): Promise<Result<void, ObjectStoreError>> {
            return inner.ping!();
          },
        }
      : {}),
    ...(inner.close
      ? {
          close(): Promise<void> {
            return inner.close!();
          },
        }
      : {}),
    asPresigner(): Presigner | undefined {
      return inner.asPresigner?.();
    },
    asStreamer(): Streamer | undefined {
      return inner.asStreamer?.();
    },
    asLister(): Lister | undefined {
      return inner.asLister?.();
    },
    asMultiparter(): Multiparter | undefined {
      return inner.asMultiparter?.();
    },
  };
  return wrapped;
}
