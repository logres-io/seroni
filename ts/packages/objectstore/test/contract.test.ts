import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { memoryEnvironment } from "@seroni/core";
import { FakeClock } from "@seroni/testing";
import { S3ObjectStore, folderStore, memoryStore, type ObjectStore, type StoreFactory } from "@seroni/objectstore";
import { STORE_SUITE_STREAM_BYTES, buildStoreContractCases } from "@seroni/objectstore/testing";
import { TEST_BUCKET, TEST_CREDS, TEST_REGION, startMockS3 } from "./mock-s3.ts";
import { createServedHarness } from "./served.ts";

const LIMITS = { maxBytes: 4096, maxStreamBytes: STORE_SUITE_STREAM_BYTES } as const;

interface Started {
  readonly store: ObjectStore;
  readonly clock: FakeClock;
  close(): Promise<void>;
}

function suite(name: string, start: () => Promise<Started>): void {
  describe(`store contract: ${name}`, () => {
    let started: Started;
    before(async () => {
      started = await start();
    });
    after(() => started.close());
    const cases = buildStoreContractCases({
      createStore: () => started.store,
      maxBytes: LIMITS.maxBytes,
      capabilities: {
        get clock() {
          return started.clock;
        },
        wait: (ms) => started.clock.advanceMs(ms),
      },
    });
    for (const c of cases) it(c.name, () => c.run());
  });
}

const served = async (factory: StoreFactory, alsoClose?: () => Promise<void>): Promise<Started> => {
  const harness = await createServedHarness(factory);
  return {
    store: harness.store,
    clock: harness.clock,
    async close() {
      await harness.close();
      await alsoClose?.();
    },
  };
};

suite("memory", () => served(memoryStore(LIMITS)));

suite("folder", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "seroni-contract-"));
  return served(folderStore(dir, LIMITS), () => rm(dir, { recursive: true, force: true }));
});

suite("S3", async () => {
  const clock = FakeClock.atIso("2026-12-03T10:00:00Z");
  const mock = await startMockS3(clock);
  const store = await S3ObjectStore.create(
    "t",
    TEST_BUCKET,
    { ...LIMITS, prefix: "suite", region: TEST_REGION, endpoint: mock.endpoint, credentials: TEST_CREDS, clock },
    memoryEnvironment({}),
  );
  assert.ok(store.ok);
  return { store: store.value, clock, close: () => mock.close() };
});

describe("buildStoreContractCases", () => {
  it("leaves the capabilities out for a store that has none, and finds a store that breaks a rule", async () => {
    const values = new Map<string, Uint8Array>();
    const careless: ObjectStore = {
      name: "careless",
      put: async (key, content) => ({ ok: true, value: void values.set(key, content) }),
      putObject: async (key, content) => ({ ok: true, value: void values.set(key, content) }),
      get: async (key) => ({ ok: true, value: values.get(key) }),
      getObject: async () => ({ ok: true, value: undefined }),
      delete: async (key) => ({ ok: true, value: void values.delete(key) }),
    };
    const cases = buildStoreContractCases({ createStore: () => careless, maxBytes: 1024 });
    assert.equal(cases.length, 13);
    const broken: string[] = [];
    for (const c of cases) await c.run().catch(() => broken.push(c.name));
    assert.deepEqual(broken, [
      "a caller cannot change a stored value afterwards",
      "keys that could escape or are malformed are refused",
      "content over the limit is refused and nothing is stored",
      "the content type is kept with the value",
      "a content type that is not a media type is refused",
    ]);
  });
});
