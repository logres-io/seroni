import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  MemoryMetrics,
  withActiveSpan,
  type ActiveSpan,
  type SpanAttributes,
} from "@seroni/core";
import { connectionTarget, createDbHandle, requireTable } from "@seroni/db";
import { createSqlClient } from "@seroni/runtime";
import { acquireTestPostgres, createIsolatedDatabase } from "@seroni/testing";

let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
before(async () => {
  pg = await acquireTestPostgres();
});
after(() => pg?.release());

class RecordingSpan implements ActiveSpan {
  readonly attrs: Record<string, unknown>[] = [];
  isRecording(): boolean {
    return true;
  }
  startChild(_kind: string, _name: string, attrs?: SpanAttributes): ActiveSpan {
    const c = new RecordingSpan();
    if (attrs) c.attrs.push({ ...attrs });
    this.kids.push(c);
    return c;
  }
  readonly kids: RecordingSpan[] = [];
  startLinkedRoot(): ActiveSpan {
    return new RecordingSpan();
  }
  setAttributes(a: SpanAttributes): void {
    this.attrs.push({ ...a });
  }
  recordEvent(): void {}
  rename(): void {}
  markFailed(): void {}
  trustCaller(): void {}
  markStream(): void {}
  carrier(): undefined {
    return undefined;
  }
  end(): void {}
}

describe("db statement spans and pool gauges", () => {
  it("connectionTarget reads the database and host, never the credentials", () => {
    assert.deepEqual(connectionTarget("jdbc:postgresql://u:secret@db.example:5432/orders?x=1"), {
      namespace: "orders",
      serverAddress: "db.example",
    });
    assert.deepEqual(connectionTarget("not a url"), {});
  });

  it("a statement span carries db.namespace and server.address; the pool gauges are set", async () => {
    const iso = await createIsolatedDatabase(pg.baseUrl, createSqlClient);
    try {
      const metrics = new MemoryMetrics();
      const db = createDbHandle("main", iso.client, { metrics, url: iso.url });
      const root = new RecordingSpan();
      const res = await withActiveSpan(root, () => db.query("SELECT 1 AS one"));
      assert.ok(res.ok);
      const attrs = Object.assign({}, ...root.kids.flatMap((k) => k.attrs));
      const target = connectionTarget(iso.url);
      assert.equal(attrs["db.namespace"], target.namespace);
      assert.equal(attrs["server.address"], target.serverAddress);
      assert.ok(String(attrs["db.namespace"]).length > 0);
      assert.equal(JSON.stringify(attrs).includes("secret"), false);
      const fam = metrics.snapshot().families.find((f) => f.name === "fw_db_pool_connections");
      assert.ok(fam, "fw_db_pool_connections is registered");
      const states = fam.series.map((s) => s.labels["state"]).sort();
      assert.deepEqual(states, ["idle", "in_use", "max"]);
      const max = fam.series.find((s) => s.labels["state"] === "max");
      assert.ok(max && max.kind === "gauge" && max.value >= 1);
    } finally {
      await iso.drop();
    }
  });

  it("requireTable names who needs the table and the fix", async () => {
    const iso = await createIsolatedDatabase(pg.baseUrl, createSqlClient);
    try {
      const db = createDbHandle("reports", iso.client);
      const missing = await requireTable(db, "fw_widgets", "the widgets module");
      assert.equal(missing.ok, false);
      if (!missing.ok) {
        const text = missing.error.problems.map((p) => p.message).join("\n");
        assert.match(text, /the widgets module needs table 'fw_widgets' in database instance 'reports', but it does not exist; migrations do not run on this instance/);
      }
      assert.ok((await db.execute("CREATE TABLE fw_widgets (id int)")).ok);
      assert.equal((await requireTable(db, "fw_widgets", "the widgets module")).ok, true);
    } finally {
      await iso.drop();
    }
  });
});
