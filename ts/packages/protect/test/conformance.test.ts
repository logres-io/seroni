import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ClientId,
  CorrelationId,
  createContext,
  formatRfc3339,
} from "@seroni/core";
import { SecretResolver } from "@seroni/secrets";
import { readConformanceJson } from "@seroni/testing";
import {
  DEFAULT_KEY_NAME,
  ProtectedField,
  ProtectedValue,
  createProtector,
  memoryKeyStore,
  memoryProtectLock,
  parseSecret,
} from "../src/index.ts";
import { sealBytes } from "../src/crypto.ts";

interface KeyRingVector {
  readonly name: string;
  readonly secret: string;
  readonly expect: {
    readonly outcome: "ring" | "erased" | "refused";
    readonly kids?: readonly string[];
    readonly erasedAt?: string;
  };
}

interface KeyRingsFile {
  readonly cases: readonly KeyRingVector[];
}

interface SealVector {
  readonly name: string;
  readonly ring: string;
  readonly client: string;
  readonly field: string;
  readonly nonce: string;
  readonly plaintext: string;
  readonly sealed: string;
}

interface OpenVector {
  readonly name: string;
  readonly ring: string | null;
  readonly client: string;
  readonly field: string;
  readonly sealed: string;
  readonly expect: {
    readonly outcome: "opened" | "erased" | "malformed";
    readonly plaintext?: string;
  };
}

interface SealFile {
  readonly seal: readonly SealVector[];
  readonly open: readonly OpenVector[];
}

interface IndexVector {
  readonly name: string;
  readonly ring: string;
  readonly field: string;
  readonly normalised: string;
  readonly values: readonly string[];
}

interface IndexFile {
  readonly cases: readonly IndexVector[];
}

function makeCtx(client: string) {
  return createContext({
    client: ClientId.of(client),
    correlation: CorrelationId.of("corr-conformance"),
  });
}

describe("conformance/protect/keyrings.json", () => {
  const file = readConformanceJson<KeyRingsFile>("protect/keyrings.json");

  it(`loads all ${file.cases.length} key-ring vectors`, () => {
    assert.ok(file.cases.length >= 20);
  });

  for (const tc of file.cases) {
    it(tc.name, () => {
      const parsed = parseSecret(tc.secret);
      if (tc.expect.outcome === "refused") {
        assert.equal(parsed.ok, false, `expected refused for ${tc.name}`);
        return;
      }
      assert.equal(parsed.ok, true, `expected ok for ${tc.name}: ${parsed.ok ? "" : parsed.error}`);
      if (tc.expect.outcome === "ring") {
        assert.equal(parsed.value.kind, "ring");
        assert.deepEqual(parsed.value.ring.kids, tc.expect.kids);
      } else {
        assert.equal(parsed.value.kind, "erased");
        if (tc.expect.erasedAt !== undefined) {
          assert.notEqual(parsed.value.at, null, `expected erasedAt for ${tc.name}`);
          assert.equal(formatRfc3339(parsed.value.at!), tc.expect.erasedAt);
        } else {
          assert.equal(parsed.value.at, null, `expected no erasedAt for ${tc.name}`);
        }
      }
    });
  }
});

describe("conformance/protect/seal.json", () => {
  const file = readConformanceJson<SealFile>("protect/seal.json");

  describe("seal vectors", () => {
    for (const tc of file.seal) {
      it(tc.name, async () => {
        const store = memoryKeyStore();
        const client = ClientId.of(tc.client);
        store.set(client, DEFAULT_KEY_NAME, tc.ring);

        const field = ProtectedField.of(tc.field);
        const built = createProtector({
          resolver: new SecretResolver({ stores: { mem: store }, defaultStore: "mem" }),
          fields: [field],
          lock: memoryProtectLock(),
        });
        assert.equal(built.ok, true);
        const protector = built.value;
        const ctx = makeCtx(tc.client);

        // The protector offers no call that seals with a chosen nonce
        const ring = parseSecret(tc.ring);
        assert.ok(ring.ok && ring.value.kind === "ring");
        const sealed = sealBytes(
          ring.value.ring._current()!,
          tc.client,
          tc.field,
          new Uint8Array(Buffer.from(tc.nonce, "hex")),
          new Uint8Array(Buffer.from(tc.plaintext, "utf8")),
        );
        assert.equal(sealed, tc.sealed);

        // Round-trip open through public API
        const openedRes = await protector.open(ctx, field, sealed);
        assert.equal(openedRes.ok, true, openedRes.ok ? "" : openedRes.error.message);
        assert.equal(openedRes.value.kind, "opened");
        assert.equal(openedRes.value.value.reveal(), tc.plaintext);
      });
    }
  });

  describe("open vectors", () => {
    for (const tc of file.open) {
      it(tc.name, async () => {
        const store = memoryKeyStore();
        const client = ClientId.of(tc.client);
        if (tc.ring !== null) {
          store.set(client, DEFAULT_KEY_NAME, tc.ring);
        }

        const field = ProtectedField.of(tc.field);
        const built = createProtector({
          resolver: new SecretResolver({ stores: { mem: store }, defaultStore: "mem" }),
          fields: [field],
          lock: memoryProtectLock(),
        });
        assert.equal(built.ok, true);
        const protector = built.value;
        const ctx = makeCtx(tc.client);

        const openedRes = await protector.open(ctx, field, tc.sealed);
        if (tc.expect.outcome === "malformed") {
          assert.equal(openedRes.ok, false, `expected malformed for ${tc.name}`);
          assert.equal(openedRes.error.kind, "malformed");
        } else if (tc.expect.outcome === "erased") {
          assert.equal(openedRes.ok, true, openedRes.ok ? "" : openedRes.error.message);
          assert.equal(openedRes.value.kind, "erased");
        } else {
          assert.equal(openedRes.ok, true, openedRes.ok ? "" : openedRes.error.message);
          assert.equal(openedRes.value.kind, "opened");
          assert.equal(openedRes.value.value.reveal(), tc.expect.plaintext);
        }
      });
    }
  });
});

describe("conformance/protect/index.json", () => {
  const file = readConformanceJson<IndexFile>("protect/index.json");

  for (const tc of file.cases) {
    it(tc.name, async () => {
      const store = memoryKeyStore();
      const client = ClientId.of("acme");
      store.set(client, DEFAULT_KEY_NAME, tc.ring);

      const field = ProtectedField.of(tc.field);
      const built = createProtector({
        resolver: new SecretResolver({ stores: { mem: store }, defaultStore: "mem" }),
        fields: [field],
        lock: memoryProtectLock(),
      });
      assert.equal(built.ok, true);
      const protector = built.value;
      const ctx = makeCtx("acme");

      const val = ProtectedValue.of(tc.normalised);
      const searchRes = await protector.searchValues(ctx, field, val);
      assert.equal(searchRes.ok, true, searchRes.ok ? "" : searchRes.error.message);
      assert.deepEqual(searchRes.value, tc.values);

      const idxRes = await protector.index(ctx, field, val);
      assert.equal(idxRes.ok, true, idxRes.ok ? "" : idxRes.error.message);
      assert.equal(idxRes.value, tc.values[0]);
    });
  }
});
