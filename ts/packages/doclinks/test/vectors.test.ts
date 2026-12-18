import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import {
  ClientId,
  CorrelationId,
  createContext,
  nodeCrypto,
} from "@seroni/core";
import { App } from "@seroni/core";
import { memoryStore, ObjectStores, ObjectStoresModule } from "@seroni/objectstore";
import { Interval } from "@seroni/partitions";
import { FakeClock, readConformanceJson } from "@seroni/testing";
import {
  DOCLINKS_V0001_SQL,
  MAX_EXPIRY_MS,
  RETENTION_MS,
  TABLE_NAME,
  checkBaseUrl,
  defaultRefusalPage,
  documentLinksModule,
  encodeSecret,
  findLinks,
  formatLinkUrl,
  hashSecret,
  isValidId,
  linkBase,
  parseLanguage,
  parseSecretQuery,
  refusalHeaders,
  table,
  validPath,
  validReference,
} from "../src/index.ts";

interface LinksVectors {
  readonly secrets: readonly {
    readonly name: string;
    readonly bytesHex: string;
    readonly text: string;
    readonly sha256Hex: string;
  }[];
  readonly urls: readonly {
    readonly name: string;
    readonly base: string;
    readonly path: string;
    readonly id: string;
    readonly secretText: string;
    readonly url: string;
  }[];
  readonly queries: readonly {
    readonly name: string;
    readonly query: string;
    readonly secretHex?: string;
    readonly refused?: boolean;
  }[];
  readonly ids: readonly {
    readonly name: string;
    readonly id: string;
    readonly valid: boolean;
  }[];
}

const vectors = readConformanceJson<LinksVectors>("document-links/links.json");

function hexToBytes(hex: string): Uint8Array {
  const buf = Buffer.from(hex, "hex");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex");
}

describe("conformance/document-links/links.json", () => {
  it("encodes and hashes every secret vector", () => {
    assert.equal(vectors.secrets.length, 4);
    for (const v of vectors.secrets) {
      const secret = hexToBytes(v.bytesHex);
      assert.equal(encodeSecret(secret), v.text, `encodeSecret(${v.name})`);
      assert.equal(bytesToHex(hashSecret(secret)), v.sha256Hex, `hashSecret(${v.name})`);
    }
  });

  it("formats every URL vector", () => {
    assert.equal(vectors.urls.length, 4);
    for (const v of vectors.urls) {
      const secret = parseSecretQuery(`k=${v.secretText}`);
      assert.ok(secret !== undefined, `secretText for ${v.name}`);
      assert.equal(formatLinkUrl(v.base, v.path, v.id, secret), v.url, `formatLinkUrl(${v.name})`);
    }
  });

  it("parses or refuses every query vector", () => {
    assert.equal(vectors.queries.length, 16);
    for (const v of vectors.queries) {
      const parsed = parseSecretQuery(v.query);
      if (v.refused) {
        assert.equal(parsed, undefined, `expected query '${v.name}' to be refused`);
      } else {
        assert.ok(parsed !== undefined, `expected query '${v.name}' to be accepted`);
        assert.equal(bytesToHex(parsed), v.secretHex, `secretHex for '${v.name}'`);
      }
    }
  });

  it("validates or refuses every id vector", () => {
    assert.equal(vectors.ids.length, 13);
    for (const v of vectors.ids) {
      assert.equal(isValidId(v.id), v.valid, `isValidId(${v.name}: '${v.id}')`);
    }
  });
});

describe("migration, table declaration, and static helpers", () => {
  it("embeds the V0001 migration byte-for-byte identically to Go and Rust", () => {
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const localSql = readFileSync(
      path.resolve(thisDir, "../migrations/V0001__create_document_links.sql"),
      "utf8",
    );
    assert.equal(DOCLINKS_V0001_SQL, localSql);
    const bytes = Buffer.from(DOCLINKS_V0001_SQL, "utf8");
    assert.equal(bytes.byteLength, 1462);
    assert.equal(
      nodeCrypto().sha256Hex(bytes),
      "bd92d4de38e5de8cf71b29ef36ee854e41dd90d7951edee54fc721ebdc62de21",
    );
  });

  it("declares the partition table with weekly dl_ bounds and 105-day retention", () => {
    const decl = table();
    assert.equal(decl.name, TABLE_NAME);
    assert.equal(decl.interval, Interval.WEEK);
    assert.equal(decl.ahead, 4);
    assert.deepEqual(decl.by, { kind: "ID", column: "id", prefix: "dl" });
    assert.deepEqual(decl.retention, { kind: "DROP", afterMs: RETENTION_MS });
    assert.equal(RETENTION_MS, MAX_EXPIRY_MS + 15 * 24 * 60 * 60 * 1000);
  });

  it("pins the default 404 refusal HTML page bytes and protective headers", () => {
    const page1 = defaultRefusalPage();
    assert.equal(page1.byteLength, 491);
    const digest = createHash("sha256").update(page1).digest("hex");
    // Mutating returned buffer must not affect future calls
    page1[0] = 0;
    const page2 = defaultRefusalPage();
    assert.equal(createHash("sha256").update(page2).digest("hex"), digest);
    assert.equal(new TextDecoder().decode(page2).startsWith("<!DOCTYPE html>\n"), true);

    const headers = refusalHeaders();
    assert.equal(headers["Cache-Control"], "private, no-store");
    assert.equal(headers["Referrer-Policy"], "no-referrer");
    assert.equal(headers["X-Robots-Tag"], "noindex, nofollow");
    assert.equal(headers["X-Content-Type-Options"], "nosniff");
    assert.equal(headers["Content-Type"], "text/html; charset=utf-8");
    assert.equal(
      headers["Content-Security-Policy"],
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
  });

  it("parses Accept-Language tags per contract §19", () => {
    assert.equal(parseLanguage(""), "");
    assert.equal(parseLanguage("*"), "");
    assert.equal(parseLanguage("en-US,en;q=0.9"), "en-us");
    assert.equal(parseLanguage("  FR-CA ; q=0.8 , en "), "fr-ca");
    assert.equal(parseLanguage("de"), "de");
    assert.equal(parseLanguage("zh-Hans-CN"), "zh-hans-cn");
    assert.equal(parseLanguage("en_US"), "");
    assert.equal(parseLanguage("en/US"), "");
    assert.equal(parseLanguage("a".repeat(35)), "a".repeat(35));
    assert.equal(parseLanguage("a".repeat(36)), "");
  });

  it("validates public base URLs, route paths, and references", () => {
    assert.equal(checkBaseUrl("https://app.example.test", false), undefined);
    assert.equal(checkBaseUrl("https://app.example.test/sub/", false), undefined);
    assert.equal(checkBaseUrl("http://localhost:8080", true), undefined);
    assert.ok(checkBaseUrl("http://localhost:8080", false)?.includes("https"));
    assert.ok(checkBaseUrl("ftp://app.example.test", true)?.includes("https"));
    assert.ok(checkBaseUrl("https://user:pass@app.example.test", true));
    assert.ok(checkBaseUrl("https://app.example.test/?x=1", true));
    assert.ok(checkBaseUrl("https://app.example.test/#frag", true));
    assert.ok(checkBaseUrl("https://app.example.test?", true));
    assert.ok(checkBaseUrl("https://app.example.test#", true));
    assert.ok(checkBaseUrl("/relative/path", true));
    assert.ok(checkBaseUrl("https:app.example.test", true));
    assert.ok(checkBaseUrl("https:///app.example.test", true));

    assert.equal(linkBase("https://app.example.test/", "/d"), "https://app.example.test/d");
    assert.equal(linkBase("https://app.example.test", "/d"), "https://app.example.test/d");

    assert.equal(validPath("/document-links"), true);
    assert.equal(validPath("/a/b-c_1.2"), true);
    assert.equal(validPath("/"), false);
    assert.equal(validPath("/document-links/"), false);
    assert.equal(validPath("document-links"), false);
    assert.equal(validPath("/doc//links"), false);

    assert.equal(validReference("invoice:inv_1"), true);
    assert.equal(validReference("a".repeat(255)), true);
    assert.equal(validReference("a".repeat(256)), false);
    assert.equal(validReference("€".repeat(255)), true);
    assert.equal(validReference("😀".repeat(255)), true);
    assert.equal(validReference("😀".repeat(256)), false);
    assert.equal(validReference(""), false);
    assert.equal(validReference("inv\n1"), false);
    assert.equal(validReference("inv\u00001"), false);
    assert.equal(validReference("inv\u007f1"), false);
    assert.equal(validReference("inv\u00851"), false);
  });

  it("extracts links from rendered text and HTML via findLinks", () => {
    const u1 =
      "https://app.example.test/document-links/dl_6H40J16G00MN5?k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
    const u2 =
      "http://localhost:8080/d/dl_0000000000001?k=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const body = `<p>Invoice: <a href="${u1}">download</a> and copy ${u2}.</p>`;
    assert.deepEqual(findLinks(body), [u1, u2]);
    assert.deepEqual(findLinks("no links here"), []);
  });

  it("redacts DocumentLink on toString/inspect and refuses JSON serialization", async () => {
    const clock = FakeClock.atIso("2026-12-04T12:00:00Z");
    const env = new Map<string, string>([
      ["APP_ENV", "test"],
      ["DOCUMENT_LINKS_PUBLIC_BASE_URL", "https://app.example.test"],
      ["OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", "https://app.example.test"],
    ]);
    const declaring = App.declare({
      name: "doclinks-redact-test",
      clock,
      env: { get: (k) => env.get(k) },
      fs: {
        readText: async () => ({ ok: false, error: "not-found" }),
        readBytes: async () => ({ ok: false, error: "not-found" }),
        listFiles: async () => ({ ok: false, error: "not-found" }),
        exists: async () => false,
      },
    });
    const objDeclared = declaring.module(ObjectStoresModule);
    const dlDeclared = declaring.module(documentLinksModule());
    const cfg = await declaring.configure();
    assert.ok(cfg.ok);

    const storesRes = await ObjectStores.builder()
      .declared(objDeclared)
      .store("invoices", memoryStore())
      .build(cfg.value.boot);
    assert.ok(storesRes.ok);

    const fakeDb = {
      name: "test",
      query: async () => ({ ok: true as const, value: { rows: [], rowCount: 0 } }),
      execute: async () => ({ ok: true as const, value: 0 }),
      stats: () => ({ total: 1, active: 0, idle: 1, waiting: 0, max: 1 }),
      _client: {} as never,
      _tracer: undefined,
      _clock: clock,
    };

    const bare = await dlDeclared.build(cfg.value.boot, {} as never);
    assert.ok(!bare.ok);
    assert.equal(bare.error.problems.length, 4);

    const linksRes = await dlDeclared.build(cfg.value.boot, {
      db: fakeDb,
      partitions: { tables: () => [TABLE_NAME] },
      stores: storesRes.value,
      limit: async (s, next) => next(s),
    });
    assert.ok(linksRes.ok);

    const ctx = createContext({
      client: ClientId.of("acme"),
      correlation: CorrelationId.of("corr-1"),
    });
    const linkRes = linksRes.value.newLink(
      ctx,
      { store: "invoices", key: "clients/acme/inv-1.pdf" },
      "invoice:1",
    );
    assert.ok(linkRes.ok);
    const link = linkRes.value;
    const expected = `[document link ${link.id}]`;
    const secret = link.url().slice(link.url().indexOf("?k=") + 3);

    assert.equal(link.toString(), expected);
    assert.equal(`${link}`, expected);
    assert.equal(String(link), expected);
    assert.equal(link.valueOf(), expected);
    assert.equal(inspect(link), expected);
    assert.equal(Object.keys(link).length, 0);
    assert.equal(Object.entries(link).length, 0);
    assert.equal(JSON.stringify({ ...link }), "{}");
    assert.ok(!inspect(link).includes(secret));
    assert.ok(!String(link).includes(secret));

    assert.throws(() => JSON.stringify(link), /not written as JSON/);
    assert.throws(() => JSON.stringify({ link }), /not written as JSON/);
  });
});
