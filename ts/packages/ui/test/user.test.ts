import assert from "node:assert/strict";
import { test } from "node:test";
import { initials, shellUser, shellUserOfContext } from "../src/index.ts";
import { ctxOf } from "./helpers.ts";

test("initials and the shell user's fallbacks", () => {
  const cases: Record<string, string> = {
    "Ada Lovelace": "AL",
    ada: "A",
    "ada.lovelace@example.org": "AL",
    "  grace   brewster   hopper ": "GB",
    prn_0HZXEQ: "P0",
    "": "?",
    "@x": "?",
    "élan vital": "ÉV",
    "___": "?",
  };
  for (const [input, want] of Object.entries(cases)) assert.equal(initials(input), want, JSON.stringify(input));
  // no principal, no shell user
  assert.equal(shellUser(undefined), undefined);
  assert.equal(shellUserOfContext(undefined), undefined);
});

test("the shell user is the name, else the email, else the principal id", () => {
  assert.deepEqual(shellUser({ id: "prn_1", name: "Test User", email: "prn_1@example.test" }), { name: "Test User", email: "prn_1@example.test", initials: "TU" });
  assert.deepEqual(shellUser({ id: "prn_1", email: "ada.lovelace@example.org" }), { name: "ada.lovelace@example.org", email: "ada.lovelace@example.org", initials: "AL" });
  assert.deepEqual(shellUser({ id: "prn_0HZXEQ", name: "" }), { name: "prn_0HZXEQ", email: "", initials: "P0" });
});

test("the Context carries only the principal id", () => {
  assert.deepEqual(shellUserOfContext(ctxOf("acme", "prn_1")), { name: "prn_1", email: "", initials: "P1" });
});
