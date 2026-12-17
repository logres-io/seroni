import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Secret } from "@seroni/core";
import { FakeClock } from "@seroni/testing";
import { MemoryExporter, SpanKind, Tracer, seededIdGenerator, startSpan, withSpan } from "../src/index.ts";

describe("error text on a span is scrubbed as go/trace.Span.Fail does", () => {
  it("names the operation of a leaking error, never its path, address or payload", async () => {
    const cases: [Error, string][] = [
      [Object.assign(new Error("ENOENT: open '/var/secrets/k.pem'"), { code: "ENOENT", syscall: "open", path: "/var/secrets/k.pem" }), "file open error"],
      [Object.assign(new Error("connect ECONNREFUSED 10.1.2.3:5432"), { code: "ECONNREFUSED", syscall: "connect" }), "network dial error"],
      [Object.assign(new Error("getaddrinfo ENOTFOUND internal.corp"), { code: "ENOTFOUND", syscall: "getaddrinfo", hostname: "internal.corp" }), "DNS lookup error"],
      [new SyntaxError('Unexpected token C in JSON "CANARY"'), "invalid JSON syntax"],
    ];
    for (const [e, want] of cases) {
      for (const how of ["failError", "fail"] as const) {
        const rec = new MemoryExporter();
        const t = Tracer.create({ clock: FakeClock.atIso("2026-12-12T07:00:00Z"), ids: seededIdGenerator(1), sink: rec.sink(), sampleRatio: 1 });
        assert.ok(t.ok);
        const root = t.value.root(SpanKind.SERVER, "root");
        await withSpan(root, async () => {
          const s = startSpan("work", SpanKind.INTERNAL);
          if (how === "failError") s.failError(e);
          else s.fail(e);
          s.end();
        });
        root.end();
        const text = JSON.stringify(rec.find("work"));
        assert.ok(text.includes(want), `${how}: ${want} in ${text}`);
        assert.equal(/ENOENT|ECONNREFUSED|10\.1\.2\.3|corp|CANARY|k\.pem/.test(text), false, text);
      }
    }
  });

  it("never records a Secret", async () => {
    const rec = new MemoryExporter();
    const t = Tracer.create({ clock: FakeClock.atIso("2026-12-12T07:00:00Z"), ids: seededIdGenerator(1), sink: rec.sink(), sampleRatio: 1 });
    assert.ok(t.ok);
    const root = t.value.root(SpanKind.SERVER, "root");
    await withSpan(root, async () => {
      const s = startSpan("work", SpanKind.INTERNAL);
      s.failError(new Error("wrapped", { cause: Secret.of("canary-secret-value") }));
      s.end();
    });
    root.end();
    assert.equal(JSON.stringify(rec.find("work")).includes("canary-secret-value"), false);
  });
});
