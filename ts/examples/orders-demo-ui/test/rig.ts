import assert from "node:assert/strict";
import { formatStartupError, noopLogger } from "@seroni/core";
import { TestClient, type HttpHeadersInit, type HttpMethod } from "@seroni/http";
import { FakeClock } from "@seroni/testing";
import { declareDemo, type Store } from "../src/index.ts";
import { attrOf, parseBodyFragment, parseDocument, selectAll, textOf, type Element, type Node } from "./selector.ts";

/** The instant the demo's clock stands at (Go's `now`). */
export const NOW = "2026-10-16T12:00:00Z";

/** The port the rig's origin names: the same-origin check compares against `http://127.0.0.1:4711`. */
export const PORT = 4711;

export const XSS = "<script>alert(1)</script><img src=x onerror=alert(2)>";

export const FORM = { "Content-Type": "application/x-www-form-urlencoded" } as const;

export interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: string;
  /** The body as a document. */
  doc(): Node;
}

export interface Rig {
  readonly store: Store;
  get(target: string, headers?: Record<string, string>): Promise<Answer>;
  datastarGet(target: string): Promise<Answer>;
  /** A form post with the fields (`datastar`: as a Datastar action). */
  post(path: string, fields: Readonly<Record<string, string>>, datastar: boolean): Promise<Answer>;
  /** Any request, with the headers as they are. */
  send(method: string, target: string, body: string, headers?: Record<string, string>): Promise<Answer>;
}

async function answer(res: Response): Promise<Answer> {
  const body = await res.text();
  return { status: res.status, headers: res.headers, body, doc: () => parseDocument(body) };
}

/** The whole demo (the orders pages, the admin pages, the resolver), in process, with a fixed clock and no listener. */
export async function newRig(): Promise<Rig> {
  const demo = declareDemo({ appEnv: "test", port: PORT, clock: FakeClock.atIso(NOW), logger: noopLogger() });
  const configured = await demo.app.configure();
  if (!configured.ok) return assert.fail(formatStartupError(configured.error));
  const built = demo.build(configured.value.boot);
  if (!built.ok) return assert.fail(formatStartupError(built.error));
  const store = demo.store();
  if (store === undefined) return assert.fail("the demo built no store");
  const client = new TestClient(built.value.app);
  const send = async (method: string, target: string, body: string, headers: HttpHeadersInit = {}): Promise<Answer> =>
    answer(await client.send({ method: method as HttpMethod, path: target, ...(body !== "" || method === "POST" ? { body } : {}), headers }));
  return {
    store,
    get: (target, headers) => send("GET", target, "", headers),
    datastarGet: (target) => send("GET", target, "", { "Datastar-Request": "true" }),
    post: (path, fields, datastar) =>
      send("POST", path, new URLSearchParams(fields).toString(), { ...FORM, ...(datastar ? { "Datastar-Request": "true" } : {}) }),
    send,
  };
}

/** The elements of `root` that match `selector`. */
export function sel(root: Node, selector: string): Element[] {
  return selectAll(root, selector);
}

/** The first element that matches; the test fails when there is none. */
export function first(root: Node, selector: string): Element {
  const found = selectAll(root, selector)[0];
  if (found === undefined) return assert.fail(`${selector} matched no element`);
  return found;
}

export function count(root: Node, selector: string, want: number): void {
  assert.equal(selectAll(root, selector).length, want, `${selector} matched a different number of elements`);
}

/** The text of the elements that match. */
export function text(root: Node, selector: string): string {
  return textOf(...selectAll(root, selector));
}

export { attrOf, textOf };

export function contains(what: string, got: string, ...wants: string[]): void {
  for (const w of wants) assert.ok(got.includes(w), `${what} does not contain ${JSON.stringify(w)}:\n${got}`);
}

export function lacks(what: string, got: string, ...nots: string[]): void {
  for (const w of nots) assert.ok(!got.includes(w), `${what} contains ${JSON.stringify(w)}:\n${got}`);
}

/** The HTML of the `data: elements` lines of a stream, as a fragment. */
export function dialogFromStream(sse: string): Node {
  let html = "";
  for (const line of sse.split("\n")) if (line.startsWith("data: elements ")) html += line.slice("data: elements ".length);
  return parseBodyFragment(html);
}

/** Every order of the store whose customer contains `q`. */
export function listAll(store: Store, q: string): ReturnType<Store["list"]> {
  return store.list({ q, sort: "created", descending: true, page: 1, rows: 100 });
}
