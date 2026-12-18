import assert from "node:assert/strict";
import { err, ok, serviceError, ClientId, CorrelationId, createContext, type Context, type Result, type ServiceError } from "@seroni/core";
import { TestClient, compileApp, type ContextResolver, type Route } from "@seroni/http";
import type { LiveTimers } from "../src/index.ts";

/** Timers a test fires by hand: no real time passes. */
export class ManualTimers implements LiveTimers {
  readonly intervals: { ms: number; fn: () => void; live: boolean }[] = [];
  every(ms: number, fn: () => void): () => void {
    const t = { ms, fn, live: true };
    this.intervals.push(t);
    return () => {
      t.live = false;
    };
  }
  active(): { ms: number; fn: () => void }[] {
    return this.intervals.filter((t) => t.live);
  }
  fire(ms: number): void {
    const t = this.active().find((x) => x.ms === ms);
    if (t === undefined) throw new Error(`no timer of ${ms} ms`);
    t.fn();
  }
}

/** Reads an event stream as it arrives. */
export class Reader {
  readonly #reader: { read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>; cancel(): Promise<void> };
  text = "";
  done = false;
  constructor(res: Response) {
    assert.equal(res.status, 200);
    assert.ok((res.headers.get("content-type") ?? "").startsWith("text/event-stream"));
    this.#reader = (res.body as ReadableStream<Uint8Array>).getReader();
  }
  /** Reads until the text holds `want`, or the stream ends. */
  async until(want: string): Promise<string> {
    const dec = new TextDecoder();
    while (!this.text.includes(want) && !this.done) {
      const { value, done } = await this.#reader.read();
      if (done) this.done = true;
      else this.text += dec.decode(value);
    }
    assert.ok(this.text.includes(want), `the stream ended before ${want}:\n${this.text}`);
    return this.text;
  }
  /** Reads to the end of the stream (the server ended it). */
  async ends(): Promise<string> {
    const dec = new TextDecoder();
    while (!this.done) {
      const { value, done } = await this.#reader.read();
      if (done) this.done = true;
      else this.text += dec.decode(value);
    }
    return this.text;
  }
  cancel(): Promise<void> {
    return this.#reader.cancel();
  }
}

/** A caller is `x-principal` of client `x-client` (default acme); no principal, no Context. */
const resolver: ContextResolver = {
  resolve: async (req): Promise<Result<Context, ServiceError>> => {
    const principal = req.headers.get("x-principal");
    if (principal === null) return err(serviceError(401, "UNAUTHENTICATED", "authentication required"));
    return ok(
      createContext({
        client: ClientId.of(req.headers.get("x-client") ?? "acme"),
        correlation: CorrelationId.of("corr-1"),
        principal: { id: principal as never, kind: "user", permissions: [] },
      }),
    );
  },
};

/** An application over `routes` that resolves the caller from `x-client` and `x-principal`. */
export function serveAs(routes: readonly Route[]): TestClient {
  const app = compileApp({ routes, resolver });
  if (!app.ok) throw new Error(JSON.stringify(app.error));
  return new TestClient(app.value.handler);
}

/** A caller as headers. */
export const as = (client: string, principal: string): Record<string, string> => ({ "x-client": client, "x-principal": principal, "datastar-request": "true" });

/** The context of a caller, for `show`. */
export function ctxFor(client: string, principal: string): Context {
  return createContext({
    client: ClientId.of(client),
    correlation: CorrelationId.of("corr-1"),
    principal: { id: principal as never, kind: "user", permissions: [] },
  });
}
