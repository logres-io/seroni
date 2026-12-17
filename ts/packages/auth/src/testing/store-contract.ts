import assert from "node:assert/strict";
import { instantFromMillis, type Clock, type Result } from "@seroni/core";
import { isWellFormedHandle, newHandle, type RecordKind, type SessionStore } from "../sessions.ts";

/** The store under test. */
export interface SessionStoreHarness {
  readonly name: string;
  /** A fresh, empty store that reads its time from `clock`. */
  create(clock: Clock): Promise<SessionStore>;
}

export interface SessionStoreContractCase {
  readonly name: string;
  run(): Promise<void>;
}

const START = Date.UTC(2026, 9, 13, 8, 0, 0);
const MINUTE = 60_000;

/**
 * The contract of a server's session store (contract section 6.3): a record is gone after its expiry,
 * a delete or a take, and a handle is 43 random characters. The cookie store is no server store: it
 * cannot revoke.
 *
 * ```ts
 * for (const c of buildSessionStoreContractCases(harness)) it(c.name, () => c.run());
 * ```
 */
export function buildSessionStoreContractCases(h: SessionStoreHarness): readonly SessionStoreContractCase[] {
  interface Rig {
    readonly store: SessionStore;
    readonly now: () => number;
    readonly advance: (ms: number) => void;
    create(kind: RecordKind, json: string, lifetimeMs: number): Promise<string>;
    read(kind: RecordKind, handle: string): Promise<unknown>;
    take(kind: RecordKind, handle: string): Promise<unknown>;
  }
  const value = <T>(what: string, r: Result<T, string>): T => (r.ok ? r.value : assert.fail(`${what} failed: ${r.error}`));
  // A database gives the JSON back in its own spelling, so records are compared parsed.
  const record = (json: string | null): unknown => (json === null ? null : JSON.parse(json));

  const contract = (name: string, check: (rig: Rig) => Promise<void>): SessionStoreContractCase => ({
    name: `${h.name}: ${name}`,
    async run() {
      let now = START;
      const store = await h.create({
        now: () => instantFromMillis(now),
        monotonicMs: () => now - START,
        monotonicNanos: () => BigInt(now - START) * 1_000_000n,
      });
      await check({
        store,
        now: () => now,
        advance: (ms) => {
          now += ms;
        },
        create: async (kind, json, lifetimeMs) => value("create", await store.create(kind, json, now + lifetimeMs)),
        read: async (kind, handle) => record(value("read", await store.read(kind, handle))),
        take: async (kind, handle) => record(value("take", await store.take(kind, handle))),
      });
    },
  });

  return [
    contract("malformed handles are none without failing", async ({ store, read, take }) => {
      const a = "a".repeat(42);
      for (const bad of ["", "x", a, `${a}aa`, `${a}!`, "' OR 1=1 --", "v1.k1.abc"]) {
        assert.equal(await read("session", bad), null, `read of '${bad}'`);
        assert.equal(await take("login", bad), null, `take of '${bad}'`);
        value("delete", await store.delete("session", bad));
      }
    }),
    contract("an unknown handle is none", async ({ read, take }) => {
      assert.equal(await read("session", newHandle()), null);
      assert.equal(await take("login", newHandle()), null);
    }),
    contract("a record is read back by its handle and kind only", async ({ create, read, take }) => {
      const handle = await create("session", '{"v":1,"a":"b"}', 5 * MINUTE);
      assert.ok(isWellFormedHandle(handle), "the handle is not 43 characters of base64url");
      assert.deepEqual(await read("session", handle), { v: 1, a: "b" });
      assert.equal(await read("login", handle), null, "another kind must not read the record");
      assert.equal(await take("login", handle), null, "another kind must not take the record");
      assert.deepEqual(await read("session", handle), { v: 1, a: "b" }, "the record must survive a take of another kind");
    }),
    contract("a record is gone at its expiry", async ({ advance, create, read, take }) => {
      const handle = await create("session", "{}", 5 * MINUTE);
      advance(5 * MINUTE - 1);
      assert.deepEqual(await read("session", handle), {}, "the record must be there a millisecond before its expiry");
      advance(1);
      assert.equal(await read("session", handle), null, "the record must be gone at its expiry");
      const other = await create("login", "{}", MINUTE);
      advance(MINUTE);
      assert.equal(await take("login", other), null, "a take must not give an expired record");
    }),
    contract("take gives the record once", async ({ create, read, take }) => {
      const handle = await create("login", '{"s":1}', 10 * MINUTE);
      assert.deepEqual(await take("login", handle), { s: 1 });
      assert.equal(await take("login", handle), null, "a second take gave the record again");
      assert.equal(await read("login", handle), null, "a taken record can still be read");
    }),
    contract("takes at once give the record to exactly one", async ({ create, take }) => {
      const handle = await create("login", "{}", 10 * MINUTE);
      const taken = await Promise.all(Array.from({ length: 16 }, () => take("login", handle)));
      assert.equal(taken.filter((r) => r !== null).length, 1, "exactly one take must get the record");
    }),
    contract("update replaces the record and its expiry", async ({ store, now, advance, create, read }) => {
      const handle = await create("session", '{"n":1}', 5 * MINUTE);
      const next = value("update", await store.update("session", handle, '{"n":2}', now() + 30 * MINUTE));
      assert.equal(next, handle, "update must keep the handle");
      advance(10 * MINUTE);
      assert.deepEqual(await read("session", handle), { n: 2 }, "the updated record and expiry must apply");
    }),
    contract("update does not bring a deleted record back", async ({ store, now, create, read }) => {
      const handle = await create("session", '{"n":1}', 5 * MINUTE);
      value("delete", await store.delete("session", handle));
      value("update", await store.update("session", handle, '{"n":2}', now() + 30 * MINUTE));
      assert.equal(await read("session", handle), null, "update brought a deleted record back");
    }),
    contract("delete revokes, and deleting twice is fine", async ({ store, create, read }) => {
      const handle = await create("session", "{}", 5 * MINUTE);
      value("delete", await store.delete("session", handle));
      value("delete", await store.delete("session", handle));
      assert.equal(await read("session", handle), null, "delete must revoke");
      assert.equal(store.revocable, true, "a server store is revocable");
    }),
    contract("handles are unique", async ({ create }) => {
      const handles = await Promise.all(Array.from({ length: 200 }, () => create("session", "{}", MINUTE)));
      assert.equal(new Set(handles).size, 200, "a handle was given twice");
    }),
  ];
}
