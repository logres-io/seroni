import assert from "node:assert/strict";
import { it } from "node:test";
import { RequestAbort, webRequest } from "../src/exchange.ts";

const made = (abort: RequestAbort): Request =>
  webRequest({ method: "GET", target: "/a", headers: new Headers(), defaultHost: "localhost", body: undefined, abort })!.request;

// With a getter of its own each request had a hidden class of its own: 40% more work for a small answer, and three
// times the memory. The benchmark shows that late; this shows it at once.
it("requests share the getter of their signal, and each has its own signal", () => {
  const [one, two] = [new RequestAbort(), new RequestAbort()];
  const [a, b] = [made(one), made(two)];
  assert.equal(Object.getOwnPropertyDescriptor(a, "signal")!.get, Object.getOwnPropertyDescriptor(b, "signal")!.get);
  assert.equal(a.signal, a.signal);
  assert.notEqual(a.signal, b.signal);
  one.abort();
  assert.deepEqual([a.signal.aborted, b.signal.aborted], [true, false]);
});
