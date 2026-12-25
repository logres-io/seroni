import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ExportCheckpoint, TransitionCheckpoint } from "../src/runs.ts";
import { takeUpExport, takeUpTransition } from "../src/work.ts";

// A run that a new version takes over in the middle goes on by name: other hooks before the one
// under way, or fewer, leave none out and repeat none.
describe("the place of a run", () => {
  const keys = ["on-purge a", "on-purge b", "on-purge c"];
  const a = { name: "a", point: "on-purge", count: 1 };

  it("a transition takes up by name", () => {
    assert.equal(takeUpTransition({ unit: 0 }, keys).index, 0);
    const cp: TransitionCheckpoint = {
      done: ["on-purge a"], unit: 1, at: "on-purge b", inner: 7, counted: 5, after: "x", hooks: [a],
    };
    const same = takeUpTransition(cp, keys);
    assert.equal(same.index, 1);
    assert.deepEqual(same.checkpoint, cp);
    const fewer = takeUpTransition(cp, ["on-purge b", "on-purge c"]);
    assert.equal(fewer.index, 0);
    assert.equal(fewer.checkpoint.inner, 7);
    const more = takeUpTransition(cp, ["on-purge new", ...keys]);
    assert.equal(more.index, 0);
    assert.deepEqual(more.checkpoint, { done: ["on-purge a"], unit: 1, at: "on-purge new", hooks: [a] });
    assert.equal(takeUpTransition({ ...cp, done: ["on-purge a", "on-purge b"] }, ["on-purge b", "on-purge a"]).index, 2);

    const old: TransitionCheckpoint = { unit: 1, inner: 3, hooks: [a] }; // of a version that kept an index
    assert.equal(takeUpTransition(old, keys).index, 1);
    assert.equal(takeUpTransition(old, keys).checkpoint.inner, 3);
    assert.equal(takeUpTransition(old, ["on-purge new", "on-purge a"]).index, 0);
  });

  it("an export takes up by name", () => {
    const cp: ExportCheckpoint = { done: ["a"], hook: 1, at: "b", inner: 7 };
    assert.equal(takeUpExport(cp, ["a", "b"]).index, 1);
    assert.equal(takeUpExport(cp, ["a", "b"]).checkpoint.inner, 7);
    const more = takeUpExport(cp, ["new", "a", "b"]);
    assert.equal(more.index, 0);
    assert.equal(more.checkpoint.inner, undefined);
    assert.equal(takeUpExport({ hook: 1, inner: 3 }, ["a", "b"]).index, 1);
    assert.equal(takeUpExport({ hook: 1, inner: 3 }, ["a", "b"]).checkpoint.inner, 3);
    assert.equal(takeUpExport({ hook: 3 }, ["a"]).index, 1);
  });
});
