import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { ClientId, Secret, type Logger } from "@seroni/core";
import { ServiceClient, noCircuitBreaker, noRetry } from "@seroni/httpclient";
import { SecretResolver } from "@seroni/secrets";
import { FakeClock } from "@seroni/testing";
import {
  PlatformClient,
  PlatformSecretStore,
  createPlatformSecretStore,
} from "../src/index.ts";

interface RecordedReq {
  method: string;
  pathname: string;
  search: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface LogEntry {
  level: string;
  msg: string;
  fields?: Record<string, unknown>;
}

function createCapturingLogger(): { logger: Logger; entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const make = (bound: Record<string, unknown> = {}): Logger => ({
    debug(msg, fields) {
      entries.push({ level: "debug", msg, fields: { ...bound, ...fields } });
    },
    info(msg, fields) {
      entries.push({ level: "info", msg, fields: { ...bound, ...fields } });
    },
    warn(msg, fields) {
      entries.push({ level: "warn", msg, fields: { ...bound, ...fields } });
    },
    error(msg, fields) {
      entries.push({ level: "error", msg, fields: { ...bound, ...fields } });
    },
    child(fields) {
      return make({ ...bound, ...fields });
    },
  });
  return { logger: make(), entries };
}

describe("@seroni/logres — PlatformSecretStore over mock HTTP platform", () => {
  let server: http.Server;
  let baseUrl = "";
  let requests: RecordedReq[] = [];
  let handler: (
    req: RecordedReq,
    res: http.ServerResponse,
  ) => void | Promise<void> = (_req, res) => {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Config_NOT_FOUND", message: "not found" }));
  };

  before(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const u = new URL(req.url ?? "/", "http://127.0.0.1");
        const rec: RecordedReq = {
          method: req.method ?? "GET",
          pathname: u.pathname,
          search: u.search,
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        };
        requests.push(rec);
        Promise.resolve(handler(rec, res)).catch((e: unknown) => {
          res.writeHead(500);
          res.end(String(e));
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function makePlatform(opts?: { enabled?: boolean; clock?: FakeClock; logger?: Logger }): PlatformClient {
    return new PlatformClient({
      application: "orders",
      enabled: opts?.enabled ?? true,
      clock: opts?.clock,
      logger: opts?.logger,
      httpClient: new ServiceClient({
        name: "platform",
        baseUrl,
        auth: { kind: "bearer", token: () => "svc-tok-123" },
        retry: noRetry(),
        circuitBreaker: noCircuitBreaker(),
      }),
    });
  }

  const SECRET_VAL = "pl4tf0rm-s3cr3t-0xC0FFEE";

  it("reveals per-client secrets, supports custom section, sends bearer auth and no X-On-Behalf-Of", async () => {
    requests = [];
    const { logger, entries } = createCapturingLogger();
    handler = (req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          section: req.pathname.includes("/ftp/") ? "ftp" : "secrets",
          property: "sftp-password",
          clientId: "clt_0ACME",
          value: SECRET_VAL,
          updatedAt: "2026-11-07T10:00:00Z",
        }),
      );
    };

    const platform = makePlatform({ logger });
    const defaultStore = new PlatformSecretStore({ platform, logger });
    const ftpStore = new PlatformSecretStore({ platform, name: "platform-ftp", section: "ftp", logger });
    const resolver = new SecretResolver({
      stores: { platform: defaultStore, "platform-ftp": ftpStore },
      defaultStore: "platform",
    });

    const found = await resolver.require(ClientId.of("clt_0ACME"), "sftp-password");
    assert.equal(found.ok, true);
    if (found.ok) assert.equal(found.value.reveal(), SECRET_VAL);

    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.method, "GET");
    assert.equal(requests[0]!.pathname, "/api/config/orders/secrets/sftp-password/secret");
    assert.equal(requests[0]!.search, "?clientId=clt_0ACME");
    assert.equal(requests[0]!.headers["authorization"], "Bearer svc-tok-123");
    assert.equal(requests[0]!.headers["x-on-behalf-of"], undefined);

    // Custom section
    const ftpRes = await resolver.require(ClientId.of("globex"), "platform-ftp:sftp-password");
    assert.equal(ftpRes.ok, true);
    assert.equal(requests[1]!.pathname, "/api/config/orders/ftp/sftp-password/secret");
    assert.equal(requests[1]!.search, "?clientId=globex");

    // Logs must never contain the secret value
    assert.equal(JSON.stringify(entries).includes(SECRET_VAL), false);
    assert.equal(defaultStore.toString().includes(SECRET_VAL), false);
  });

  it("enforces strict not-found codes (Config_NOT_FOUND / Client_NOT_FOUND), never caches not-found, and fails on other 404s", async () => {
    requests = [];
    const platform = makePlatform();
    const store = new PlatformSecretStore({ platform });
    const resolver = new SecretResolver({ stores: { platform: store } });

    for (const code of ["Config_NOT_FOUND", "Client_NOT_FOUND"]) {
      handler = (_req, res) => {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: code, message: "missing" }));
      };
      const res = await resolver.resolve(ClientId.of("clt_0ACME"), "sftp-password");
      assert.equal(res.ok, true);
      if (res.ok) assert.equal(res.value.kind, "not-found", code);
    }

    // Adding the secret immediately resolves without eviction (not-found was not cached)
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ value: SECRET_VAL, clientId: "clt_0ACME" }));
    };
    const found = await resolver.require(ClientId.of("clt_0ACME"), "sftp-password");
    assert.equal(found.ok, true);
    if (found.ok) assert.equal(found.value.reveal(), SECRET_VAL);

    // Non-platform 404s (empty, HTML proxy page, generic NOT_FOUND) are errors, NOT NotFound
    const store2 = new PlatformSecretStore({ platform: makePlatform() });
    for (const body of ["", "<html>gateway 404</html>", JSON.stringify({ error: "NOT_FOUND" })]) {
      handler = (_req, res) => {
        res.writeHead(404, { "Content-Type": "text/html" });
        res.end(body);
      };
      const r = await store2.find(ClientId.of("clt_0ACME"), "sftp-password");
      assert.equal(r.ok, false, `expected store error for 404 body=${body}`);
      if (!r.ok) {
        assert.equal(r.error.kind, "io");
        assert.equal(r.error.message.includes("404"), true);
        assert.equal(r.error.message.includes("gateway"), false);
      }
    }
  });

  it("refuses NOT_A_SECRET and invalid client identifiers without HTTP calls, and maps 403/5xx/empty without leaking bodies", async () => {
    requests = [];
    const platform = makePlatform();
    const store = new PlatformSecretStore({ platform });

    // Invalid client identifiers refused without any HTTP call
    for (const bad of ["-acme", "acme-", "a.b", "clt_", "_platform"]) {
      const r = await store.find(ClientId.of(bad), "sftp-password");
      assert.equal(r.ok, true);
      if (r.ok) assert.equal(r.value.kind, "refused", `bad client '${bad}'`);
    }
    assert.equal(requests.length, 0);

    // 400 NOT_A_SECRET -> Refused
    handler = (_req, res) => {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "NOT_A_SECRET", message: "property is PLAIN" }));
    };
    const plainRes = await store.find(ClientId.of("acme"), "plain-prop");
    assert.equal(plainRes.ok, true);
    if (plainRes.ok) {
      assert.equal(plainRes.value.kind, "refused");
      if (plainRes.value.kind === "refused") {
        assert.equal(plainRes.value.reason, "the platform property is not a secret");
      }
    }

    // 403 -> permission error naming application, never leaking value
    handler = (_req, res) => {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "FORBIDDEN", message: "denied" }));
    };
    const forb = await store.find(ClientId.of("acme"), "sftp-password");
    assert.equal(forb.ok, false);
    if (!forb.ok) {
      assert.equal(forb.error.kind, "permission");
      assert.equal(forb.error.message.includes("orders"), true);
      assert.equal(forb.error.message.includes("not authorised to reveal"), true);
    }

    // 500 with sensitive-looking body -> io error without body
    handler = (_req, res) => {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(`internal crash: ${SECRET_VAL}`);
    };
    const srvErr = await store.find(ClientId.of("acme"), "sftp-password");
    assert.equal(srvErr.ok, false);
    if (!srvErr.ok) {
      assert.equal(srvErr.error.kind, "io");
      assert.equal(srvErr.error.message.includes(SECRET_VAL), false);
    }

    // 200 with empty value -> error
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ value: "" }));
    };
    const emptyErr = await store.find(ClientId.of("acme"), "sftp-password");
    assert.equal(emptyErr.ok, false);
  });

  it("coalesces canonical client cache entries (acme <-> clt_0ACME), deduplicates single-flight, handles in-flight eviction, and serves stale-on-error", async () => {
    requests = [];
    const clock = FakeClock.atIso("2026-11-07T12:00:00Z");
    const { logger, entries } = createCapturingLogger();
    const platform = makePlatform({ clock, logger });
    const store = new PlatformSecretStore({
      platform,
      clock,
      logger,
      cache: { ttlMs: 60_000, staleIfErrorMs: 120_000 },
    });

    // 1. Canonical coalescing: fetch via identifier "acme" -> platform answers "clt_0ACME"
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ value: "v1-secret", clientId: "clt_0ACME" }));
    };
    const r1 = await store.find(ClientId.of("acme"), "api-key");
    assert.equal(r1.ok, true);
    assert.equal(requests.length, 1);
    assert.equal(platform.canonicalClient("acme"), "clt_0ACME");
    assert.equal(store.canonical(ClientId.of("acme")), "clt_0ACME");

    // Second lookup using stored id "clt_0ACME" hits the SAME cache entry!
    const r2 = await store.find(ClientId.of("clt_0ACME"), "api-key");
    assert.equal(r2.ok, true);
    if (r2.ok && r2.value.kind === "found") assert.equal(r2.value.value.reveal(), "v1-secret");
    assert.equal(requests.length, 1);

    // 2. Stale-on-error: advance past TTL (60s) but within stale window (+120s)
    clock.advanceMs(90_000);
    handler = (_req, res) => {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "UNAVAILABLE" }));
    };
    const staleRes = await store.find(ClientId.of("acme"), "api-key");
    assert.equal(staleRes.ok, true);
    if (staleRes.ok && staleRes.value.kind === "found") {
      assert.equal(staleRes.value.value.reveal(), "v1-secret");
    }
    assert.equal(requests.length, 2);
    assert.equal(entries.some((e) => e.level === "warn" && !JSON.stringify(e).includes("v1-secret")), true);

    // NotFound drops stale entry and does NOT serve stale
    handler = (_req, res) => {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Config_NOT_FOUND" }));
    };
    const nfRes = await store.find(ClientId.of("acme"), "api-key");
    assert.equal(nfRes.ok, true);
    if (nfRes.ok) assert.equal(nfRes.value.kind, "not-found");
    assert.equal(requests.length, 3);

    // 3. Single-flight deduplication + eviction during in-flight call
    let releaseFetch: (() => void) | undefined;
    let callCount = 0;
    handler = async (_req, res) => {
      callCount++;
      await new Promise<void>((resolve) => {
        releaseFetch = resolve;
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ value: "inflight-val", clientId: "clt_0ACME" }));
    };

    const p1 = store.find(ClientId.of("acme"), "sf-key");
    const p2 = store.find(ClientId.of("clt_0ACME"), "sf-key");
    // Wait a tick for the HTTP request to hit the handler
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(callCount, 1);

    // Evict while in flight -> response must NOT populate the cache
    store.evict(ClientId.of("acme"), "sf-key");
    releaseFetch!();
    const [a, b] = await Promise.all([p1, p2]);
    assert.equal(a.ok && a.value.kind === "found" && a.value.value.reveal() === "inflight-val", true);
    assert.equal(b.ok && b.value.kind === "found" && b.value.value.reveal() === "inflight-val", true);

    // Next lookup MUST hit the platform again because eviction kept inflight-val out of cache
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ value: "fresh-val", clientId: "clt_0ACME" }));
    };
    const afterEvict = await store.find(ClientId.of("acme"), "sf-key");
    assert.equal(afterEvict.ok && afterEvict.value.kind === "found" && afterEvict.value.value.reveal() === "fresh-val", true);
  });

  it("supports writable put() through SecretResolver, evicts cache on success/failure, and validates startup options", async () => {
    requests = [];
    const platform = makePlatform();
    const store = new PlatformSecretStore({ platform });
    const resolver = new SecretResolver({ stores: { platform: store } });
    assert.equal(resolver.writable("keyring"), true);

    // Prime cache first
    handler = (_req, res) => {
      if (_req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ value: "old-ring", clientId: "clt_0ACME" }));
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ clientId: "clt_0ACME", valueType: "SECRET", value: "***" }));
      }
    };
    const r0 = await resolver.require(ClientId.of("acme"), "keyring");
    assert.equal(r0.ok && r0.value.reveal() === "old-ring", true);

    // Write new value via resolver.put -> PUT with valueType SECRET and no X-On-Behalf-Of
    const putRes = await resolver.put(ClientId.of("acme"), "keyring", Secret.of("new-ring-secret"));
    assert.equal(putRes.ok, true);
    const putReq = requests.find((r) => r.method === "PUT")!;
    assert.equal(putReq.pathname, "/api/config/orders/secrets/keyring");
    assert.equal(putReq.search, "?clientId=acme");
    assert.equal(putReq.headers["x-on-behalf-of"], undefined);
    assert.deepEqual(JSON.parse(putReq.body), { value: "new-ring-secret", valueType: "SECRET" });

    // Cache was evicted on put, so next GET fetches updated value
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ value: "new-ring-secret", clientId: "clt_0ACME" }));
    };
    const r1 = await resolver.require(ClientId.of("acme"), "keyring");
    assert.equal(r1.ok && r1.value.reveal() === "new-ring-secret", true);

    // Startup validation via createPlatformSecretStore
    const badSection = createPlatformSecretStore({ platform, section: "Bad Section" });
    assert.equal(badSection.ok, false);
    const disabledRes = createPlatformSecretStore({ platform: makePlatform({ enabled: false }) });
    assert.equal(disabledRes.ok, false);
    const badCache = createPlatformSecretStore({ platform, cache: { ttlMs: -1 } });
    assert.equal(badCache.ok, false);
  });
});
