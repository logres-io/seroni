import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  activeSpan,
  childSpan,
  clientTurn,
  startChildSpan,
  withActiveSpan,
  withoutActiveSpan,
  type ActiveSpan,
  type SpanAttributes,
} from "../src/index.ts";

class FakeSpan implements ActiveSpan {
  readonly log: string[] = [];
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
  isRecording(): boolean {
    return true;
  }
  startChild(kind: string, name: string, attrs?: SpanAttributes): ActiveSpan {
    const c = new FakeSpan(name);
    c.log.push(`start ${kind} ${JSON.stringify(attrs ?? {})}`);
    kids.push(c);
    return c;
  }
  startLinkedRoot(): ActiveSpan {
    return new FakeSpan("linked");
  }
  setAttributes(): void {}
  recordEvent(): void {}
  rename(): void {}
  markFailed(message: string, errorType?: string): void {
    this.log.push(`failed ${message} ${errorType}`);
  }
  trustCaller(): void {}
  markStream(): void {}
  carrier(): undefined {
    return undefined;
  }
  end(): void {
    this.log.push("end");
  }
}
const kids: FakeSpan[] = [];

describe("the span seam in core", () => {
  it("does nothing without an active span", async () => {
    assert.equal(activeSpan(), undefined);
    assert.equal(startChildSpan("CLIENT", "x"), undefined);
    assert.equal(childSpan("INTERNAL", "x", undefined, (s) => (s === undefined ? "none" : "some")), "none");
    assert.equal(await childSpan("INTERNAL", "x", undefined, async (s) => (s === undefined ? "none" : "some")), "none");
    await assert.rejects(childSpan("INTERNAL", "x", undefined, async () => Promise.reject(new TypeError("t"))), TypeError);
  });

  it("childSpan binds, ends on return, resolve, throw and reject, and marks a throw failed with a fixed message", async () => {
    kids.length = 0;
    const root = new FakeSpan("root");
    await withActiveSpan(root, async () => {
      assert.equal(childSpan("INTERNAL", "sync", { a: 1 }, (s) => (activeSpan() === s ? "bound" : "unbound")), "bound");
      await childSpan("INTERNAL", "async", undefined, async () => {
        await Promise.resolve();
        assert.equal(activeSpan()?.isRecording(), true);
      });
      assert.throws(() => childSpan("INTERNAL", "throws", undefined, () => { throw new RangeError("secret text"); }), RangeError);
      await assert.rejects(childSpan("INTERNAL", "rejects", undefined, async () => { throw new SyntaxError("secret text"); }));
      await clientTurn("acme", "c1", async () => {});
    });
    assert.deepEqual(kids.map((k) => k.log.at(-1)), ["end", "end", "end", "end", "end"]);
    assert.deepEqual(kids[2]?.log, ['start INTERNAL {}', "failed the operation failed RangeError", "end"]);
    assert.deepEqual(kids[3]?.log.slice(1), ["failed the operation failed SyntaxError", "end"]);
    assert.equal(kids[4]?.name, "client turn");
    assert.equal(kids[4]?.log[0], 'start INTERNAL {"fw.client":"acme","fw.correlation_id":"c1"}');
  });

  it("withoutActiveSpan detaches, and parallel runs keep their own span", async () => {
    const a = new FakeSpan("a");
    const b = new FakeSpan("b");
    const seen = await Promise.all([
      withActiveSpan(a, async () => {
        await new Promise((r) => setTimeout(r, 5));
        return (activeSpan() as FakeSpan).name;
      }),
      withActiveSpan(b, async () => (activeSpan() as FakeSpan).name),
      withActiveSpan(a, async () => withoutActiveSpan(() => activeSpan())),
    ]);
    assert.deepEqual(seen, ["a", "b", undefined]);
  });
});
