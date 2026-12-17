import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { canonicalJson, compareCodePoints, goQuote, goTrimSpace, sortedUnique } from "../src/index.ts";

describe("code point order (Go's byte order on UTF-8)", () => {
  const bmpHigh = "\uE000"; // UTF-8 EE 80 80
  const astral = "\u{1F600}"; // UTF-8 F0 9F 98 80, UTF-16 D83D DE00

  it("puts a code point above U+FFFF after one above U+E000, which the default sort does not", () => {
    assert.equal(compareCodePoints(bmpHigh, astral), -1);
    assert.equal(compareCodePoints(astral, bmpHigh), 1);
    assert.equal(bmpHigh < astral, false, "UTF-16 code unit order is the opposite");
    const bytes = (s: string) => Buffer.from(s, "utf8");
    assert.equal(Buffer.compare(bytes(bmpHigh), bytes(astral)), -1);
  });

  it("agrees with the byte order on random strings", () => {
    const pool = ["a", "Z", "-", ":", "\u00e9", "\u2236", "\u3000", "\uE000", "\uFFFD", "\u{10000}", "\u{1F600}", "\u{10FFFF}"];
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
    const word = () => Array.from({ length: next() % 4 }, () => pool[next() % pool.length]).join("");
    for (let i = 0; i < 2000; i++) {
      const a = word();
      const b = word();
      assert.equal(compareCodePoints(a, b), Buffer.compare(Buffer.from(a), Buffer.from(b)), JSON.stringify([a, b]));
    }
  });

  it("orders a prefix before the longer string, and equal strings as equal", () => {
    assert.equal(compareCodePoints("ab", "abc"), -1);
    assert.equal(compareCodePoints("abc", "ab"), 1);
    assert.equal(compareCodePoints("", ""), 0);
    assert.equal(compareCodePoints("\u{1F600}", "\u{1F600}a"), -1);
  });

  it("sortedUnique drops adjacent duplicates after sorting", () => {
    assert.deepEqual(sortedUnique(["b", "a", "b", "\u{1F600}", "\uE000", "a"]), ["a", "b", "\uE000", "\u{1F600}"]);
  });
});

describe("Go's TrimSpace", () => {
  it("trims U+0085 and U+00A0, which JavaScript's trim keeps and strips respectively; keeps U+FEFF", () => {
    assert.equal(goTrimSpace("\u0085 x \u00a0\u3000\u2029"), "x");
    assert.equal(goTrimSpace("\ufeffx\ufeff"), "\ufeffx\ufeff");
    assert.equal("\u0085x".trim(), "\u0085x");
    assert.equal(goTrimSpace(" \t\r\n\v\fx y \n"), "x y");
    assert.equal(goTrimSpace(""), "");
  });
});

describe("goQuote and canonicalJson", () => {
  it("quotes as Go's %q does for the characters that occur in names", () => {
    assert.equal(goQuote('a"b\\c\n\t\x01'), '"a\\"b\\\\c\\n\\t\\x01"');
    assert.equal(goQuote("\u00e9\u{1F600}"), '"\u00e9\u{1F600}"');
  });

  it("sorts keys by code point at every depth, keeps array order, skips undefined", () => {
    assert.equal(
      canonicalJson({ b: 1, a: { z: [3, { y: 1, x: 2 }], "\u{1F600}": 1, "\uE000": 2 }, "10": 0, "9": 1, u: undefined }),
      '{"10":0,"9":1,"a":{"z":[3,{"x":2,"y":1}],"\uE000":2,"\u{1F600}":1},"b":1}',
    );
    assert.equal(canonicalJson(null), "null");
    assert.equal(canonicalJson("x"), '"x"');
  });
});
