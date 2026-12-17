import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { gunzipSync } from "node:zlib";
import { App, MemoryMetrics, memoryEnvironment, memoryFileSystem, noopLogger } from "@seroni/core";
import { runMigrations } from "@seroni/db";
import { ObjectStores, memoryStore } from "@seroni/objectstore";
import { createSqlClient } from "@seroni/runtime";
import { FakeClock, acquireTestPostgres, createIsolatedDatabase, deterministicIds } from "@seroni/testing";
import {
  Interval,
  PARTITIONS_MIGRATION_SET,
  archiveThenDropAfter,
  buildPartitions,
  byId,
  objectStoresArchive,
} from "../src/index.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
before(async () => {
  pg = await acquireTestPostgres();
});
after(() => pg?.release());

describe("objectStoresArchive: an @seroni/objectstore store archives dropped partitions", () => {
  it("archives a due partition into the named object store, then drops it", async () => {
    const iso = await createIsolatedDatabase(pg.baseUrl, createSqlClient);
    try {
      const app = App.declare({
        name: "archive",
        fs: memoryFileSystem({}),
        env: memoryEnvironment({ APP_ENV: "test" }),
        logger: noopLogger(),
      });
      const cfg = await app.configure();
      assert.ok(cfg.ok);
      const stores = await ObjectStores.builder().store("cold", memoryStore()).build(cfg.value.boot);
      assert.ok(stores.ok, JSON.stringify(stores));
      assert.ok((await runMigrations(iso.db, [PARTITIONS_MIGRATION_SET])).ok);
      assert.ok(
        (
          await iso.client.execSimple(
            `CREATE TABLE events (id text COLLATE "C" PRIMARY KEY, payload text NOT NULL) PARTITION BY RANGE (id)`,
          )
        ).ok,
      );
      const clock = FakeClock.atIso("2026-10-15T00:00:00Z");
      const built = await buildPartitions({
        databases: iso.db,
        clock,
        metrics: new MemoryMetrics(),
        objectStores: objectStoresArchive(stores.value),
        tables: [
          {
            name: "events",
            by: byId("evt"),
            interval: Interval.MONTH,
            ahead: 1,
            retention: archiveThenDropAfter(31 * DAY_MS, "cold"),
          },
        ],
      });
      assert.ok(built.ok, JSON.stringify(built));
      const id = deterministicIds(clock, 7).next("evt");
      assert.ok((await iso.db.execute("INSERT INTO events (id, payload) VALUES ($1, 'hello')", [id])).ok);
      clock.setWallIso("2026-12-05T00:00:00Z");
      const pass = await built.value.pass();
      assert.ok(pass.ok, JSON.stringify(pass));
      assert.equal(pass.value[0]?.archived, 1);
      const got = await stores.value.get("cold")!.getObject("partitions/public.events/events_p20261001.ndjson.gz");
      assert.ok(got.ok && got.value !== undefined);
      assert.equal(got.value.contentType, "application/gzip");
      assert.deepEqual(JSON.parse(gunzipSync(got.value.content).toString("utf8").trim()), { id, payload: "hello" });
    } finally {
      await iso.drop();
    }
  });
});
