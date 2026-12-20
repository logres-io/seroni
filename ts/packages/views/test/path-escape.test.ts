import assert from "node:assert/strict";
import { test } from "node:test";
import { pathEscape } from "../src/index.ts";

test("pathEscape writes what Go's url.PathEscape writes", () => {
  // what Go answered (net/url PathEscape, run 2026-12-18)
  const go: readonly (readonly [string, string])[] = [
    ["", ""],
    ["!*'()", "%21%2A%27%28%29"],
    ["#frag", "%23frag"],
    ["$&+:=@-_.~", "$&+:=@-_.~"],
    ["100%", "100%25"],
    ["<x>\"'`", "%3Cx%3E%22%27%60"],
    ["a b/c?d;e,f", "a%20b%2Fc%3Fd%3Be%2Cf"],
    ["a+b=c&d", "a+b=c&d"],
    ["orders:clerk", "orders:clerk"],
    ["u2", "u2"],
    ["wfr_01TEST", "wfr_01TEST"],
    ["\u00fcn\u00efc\u00f6d\u00e9", "%C3%BCn%C3%AFc%C3%B6d%C3%A9"],
    ["\u{1F600}", "%F0%9F%98%80"],
  ];
  for (const [input, want] of go) assert.equal(pathEscape(input), want, JSON.stringify(input));
});
