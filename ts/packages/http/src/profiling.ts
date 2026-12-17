import type { Profiler, Session } from "node:inspector";
import type { Readable } from "node:stream";
import { getHeapSnapshot } from "node:v8";
import { err, nodeCrypto, ok, serviceError, type CryptoPort, type Result, type Secret, type ServiceError } from "@seroni/core";
import { bearerIs } from "./endpoints.ts";
import { markStreamed, route, validationError, type Route } from "./types.ts";

/** Where the runtime's profiles are served with `http.profiling.enabled`, as Go has it. */
export const PROFILING_PATH = "/debug/pprof";

const DEFAULT_SECONDS = 30;
const MAX_SECONDS = 60;

/** What takes the profiles. `runtimeProfiler()` is V8's and JavaScriptCore's own. */
export interface RuntimeProfiler {
  /** Why this runtime cannot take a profile, or undefined when it can. Asked at start-up. */
  unavailable(): Promise<string | undefined>;
  /** A CPU profile (`.cpuprofile` JSON) over `ms`, or until `signal` aborts. */
  cpu(ms: number, signal: AbortSignal): Promise<string>;
  /** A heap snapshot (`.heapsnapshot` JSON). The process stands still while it is taken. */
  heap(): ReadableStream<Uint8Array>;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const end = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    if (signal.aborted) end();
    else signal.addEventListener("abort", end, { once: true });
  });
}

function heapStream(source: Readable): ReadableStream<Uint8Array> {
  const chunks = source[Symbol.asyncIterator]() as AsyncIterator<Uint8Array | string>;
  const utf8 = new TextEncoder();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const r = await chunks.next();
        if (r.done === true) controller.close();
        else controller.enqueue(typeof r.value === "string" ? utf8.encode(r.value) : new Uint8Array(r.value));
      },
      cancel: () => void source.destroy(),
    },
    { highWaterMark: 0 },
  );
}

/** The profiler of the running process, through `node:inspector` and `node:v8`. Nothing runs until a profile is asked for. */
export function runtimeProfiler(): RuntimeProfiler {
  const open = async (): Promise<Session> => {
    // loaded when it is needed: a runtime can be built without it
    const inspector = await import("node:inspector");
    const session = new inspector.Session();
    session.connect();
    return session;
  };
  const post = <T>(session: Session, method: string): Promise<T> =>
    new Promise((resolve, reject) => {
      session.post(method, (e: Error | null, result?: object) => (e ? reject(e) : resolve(result as T)));
    });
  return {
    async unavailable() {
      try {
        const session = await open();
        try {
          await post(session, "Profiler.enable");
          await post(session, "Profiler.disable");
        } finally {
          session.disconnect();
        }
        return undefined;
      } catch (e: unknown) {
        return e instanceof Error ? e.message || e.name : "the inspector cannot take a CPU profile";
      }
    },
    async cpu(ms, signal) {
      const session = await open();
      try {
        await post(session, "Profiler.enable");
        await post(session, "Profiler.start");
        await sleep(ms, signal);
        const { profile } = await post<Profiler.StopReturnType>(session, "Profiler.stop");
        return JSON.stringify(profile);
      } finally {
        session.disconnect();
      }
    },
    heap: () => heapStream(getHeapSnapshot()),
  };
}

export interface ProfilingRouteOptions {
  readonly bearerToken: Secret;
  readonly profiler?: RuntimeProfiler;
  readonly crypto?: CryptoPort;
}

function seconds(url: string): Result<number, ServiceError> {
  const raw = new URL(url).searchParams.get("seconds") ?? "";
  if (raw === "") return ok(DEFAULT_SECONDS);
  const n = /^[+-]?\d{1,9}$/.test(raw) ? Number(raw) : 0;
  if (n < 1 || n > MAX_SECONDS) return err(validationError({}, `seconds must be a whole number from 1 to ${MAX_SECONDS}`));
  return ok(n);
}

/**
 * The profiling endpoints (tracing contract section 10), each behind the bearer token:
 * `GET /debug/pprof/profile?seconds=` (a CPU profile, 1 to 60 seconds, default 30) and
 * `GET /debug/pprof/heap` (a heap snapshot). Chrome's developer tools open both files. Go's other profiles
 * have no counterpart in a JavaScript runtime and are 404.
 */
export function profilingRoutes(opts: ProfilingRouteOptions): readonly Route[] {
  const crypto = opts.crypto ?? nodeCrypto();
  const profiler = opts.profiler ?? runtimeProfiler();
  let running = false;
  const guarded = (name: string, serve: (req: Request) => Promise<Result<Response, ServiceError>>): Route =>
    route({
      method: "GET",
      path: `${PROFILING_PATH}/${name}`,
      module: "http",
      auth: "public",
      bypassGlobalMiddleware: true,
      handler: (req) =>
        bearerIs(req, opts.bearerToken, crypto)
          ? serve(req)
          : err(serviceError(401, "UNAUTHENTICATED", "a bearer token is required")),
    });
  // long by design, so its span is not slow work
  const file = (body: string | ReadableStream<Uint8Array>): Response =>
    markStreamed(new Response(body as string, { headers: { "Content-Type": "application/octet-stream" } }));
  return [
    guarded("profile", async (req) => {
      const length = seconds(req.url);
      if (!length.ok) return length;
      if (running) return err(serviceError(409, "PROFILE_RUNNING", "a CPU profile is already being taken"));
      running = true;
      try {
        return ok(file(await profiler.cpu(length.value * 1000, req.signal)));
      } finally {
        running = false;
      }
    }),
    guarded("heap", async () => ok(file(profiler.heap()))),
  ];
}
