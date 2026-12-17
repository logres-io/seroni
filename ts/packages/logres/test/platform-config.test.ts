import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { ClientId, PLATFORM_CLIENT_ID, permissionMatches as corePermissionMatches, type Logger } from "@seroni/core";
import { ServiceClient, noCircuitBreaker, noRetry } from "@seroni/httpclient";
import { FakeClock } from "@seroni/testing";
import {
  PlatformClient,
  PlatformConfigAdmin,
  PlatformConfigClient,
  PlatformSecretStore,
  hasPermission,
  permissionMatches,
  platformConfigPermissions,
  sanitizeOnBehalfOf,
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

describe("@seroni/logres — PlatformConfigClient & PlatformConfigAdmin", () => {
  let server: http.Server;
  let baseUrl = "";
  let requests: RecordedReq[] = [];
  let handler: (req: RecordedReq, res: http.ServerResponse) => void = (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ items: [] }));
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
        handler(rec, res);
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
        auth: { kind: "bearer", token: () => "svc-tok" },
        retry: noRetry(),
        circuitBreaker: noCircuitBreaker(),
      }),
    });
  }

  it("sanitizes X-On-Behalf-Of per platform-config.md §2", () => {
    assert.equal(sanitizeOnBehalfOf(undefined), undefined);
    assert.equal(sanitizeOnBehalfOf("   \r\n\t  "), undefined);
    assert.equal(sanitizeOnBehalfOf("prn_01ABC\r\nInjected: yes\u0000"), "prn_01ABCInjected: yes");
    assert.equal(sanitizeOnBehalfOf("  prn_äöü_123  "), "prn__123");
    assert.equal(sanitizeOnBehalfOf("a".repeat(300))?.length, 256);
  });

  it("caches snapshots, masks secrets even if platform leaks plaintext, resolves getPlain with global fallback, and serves stale-on-error", async () => {
    requests = [];
    const clock = FakeClock.atIso("2026-10-25T12:00:00Z");
    const platform = makePlatform({ clock });
    const config = new PlatformConfigClient({
      platform,
      clock,
      cacheTtlMs: 30_000,
      staleIfErrorMs: 60_000,
    });

    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          items: [
            { section: "general", property: "region", valueType: "PLAIN", value: "eu-west" },
            {
              section: "general",
              property: "region",
              clientId: "clt_0ACME",
              clientIdentifier: "acme",
              valueType: "PLAIN",
              value: "za-jhb",
            },
            // Even if a buggy platform sends plaintext on a SECRET row, framework MUST mask to "***"
            {
              section: "secrets",
              property: "ftp-pass",
              clientId: "clt_0ACME",
              clientIdentifier: "acme",
              valueType: "SECRET",
              value: "LEAKED-PLAINTEXT",
            },
          ],
        }),
      );
    };

    const list1 = await config.list();
    assert.equal(list1.ok, true);
    assert.equal(requests.length, 1);
    if (list1.ok) {
      const secretRow = list1.value.find((i) => i.property === "ftp-pass")!;
      assert.equal(secretRow.valueType, "SECRET");
      assert.equal(secretRow.value, "***");
      assert.equal(platform.canonicalClient("acme"), "clt_0ACME");
    }

    // Cached reads: getPlain for acme (override), globex (falls back to global), and without fallback
    const pAcme = await config.getPlain("general", "region", { clientId: "acme" });
    assert.equal(pAcme.ok && pAcme.value === "za-jhb", true);
    const pGlobex = await config.getPlain("general", "region", { clientId: "globex" });
    assert.equal(pGlobex.ok && pGlobex.value === "eu-west", true);
    const pGlobexStrict = await config.getPlain("general", "region", {
      clientId: "globex",
      fallbackToGlobal: false,
    });
    assert.equal(pGlobexStrict.ok && pGlobexStrict.value === undefined, true);
    // getPlain never returns SECRET values
    const pSecret = await config.getPlain("secrets", "ftp-pass", { clientId: "acme" });
    assert.equal(pSecret.ok && pSecret.value === undefined, true);
    assert.equal(requests.length, 1);

    // Filter by clientId keeps only that client's rows (excludes global)
    const acmeOnly = await config.list({ clientId: "acme" });
    assert.equal(acmeOnly.ok && acmeOnly.value.length === 2, true);
    if (acmeOnly.ok) assert.equal(acmeOnly.value.every((r) => r.clientId === "clt_0ACME"), true);

    // Advance past TTL -> platform 503 -> stale snapshot served!
    clock.advanceMs(45_000);
    handler = (_req, res) => {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "UNAVAILABLE" }));
    };
    const stale = await config.getPlain("general", "region", { clientId: "acme" });
    assert.equal(stale.ok && stale.value === "za-jhb", true);
    assert.equal(requests.length, 2);
  });

  it("evicts PlatformSecretStore caches when PlatformConfigClient sets or deletes a secret", async () => {
    requests = [];
    const clock = FakeClock.atIso("2026-10-25T12:00:00Z");
    const platform = makePlatform({ clock });
    const secretStore = new PlatformSecretStore({ platform, clock });
    const config = new PlatformConfigClient({ platform, clock, secretStores: [secretStore] });

    let currentSecret = "initial-val";
    handler = (req, res) => {
      if (req.method === "GET" && req.pathname.endsWith("/secret")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ value: currentSecret, clientId: "clt_0ACME" }));
      } else if (req.method === "PUT") {
        const parsed = JSON.parse(req.body) as { value: string };
        currentSecret = parsed.value;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ clientId: "clt_0ACME", valueType: "SECRET", value: "***" }));
      } else {
        res.writeHead(204);
        res.end();
      }
    };

    const s1 = await secretStore.find(ClientId.of("acme"), "api-key");
    assert.equal(s1.ok && s1.value.kind === "found" && s1.value.value.reveal() === "initial-val", true);

    const setRes = await config.set({
      section: "secrets",
      property: "api-key",
      clientId: "acme",
      value: "rotated-val",
      valueType: "SECRET",
      onBehalfOf: "prn_admin1",
    });
    assert.equal(setRes.ok, true);
    if (setRes.ok) assert.equal(setRes.value.value, "***");

    // Secret store cache was evicted, so next find sees rotated-val
    const s2 = await secretStore.find(ClientId.of("acme"), "api-key");
    assert.equal(s2.ok && s2.value.kind === "found" && s2.value.value.reveal() === "rotated-val", true);
  });

  it("enforces PlatformConfigAdmin permissions, INVALID_NAME, CLIENT_FORBIDDEN, X-On-Behalf-Of, no-store, masking, and safe audit logs", async () => {
    requests = [];
    const { logger, entries } = createCapturingLogger();
    const platform = makePlatform({ logger });
    const config = new PlatformConfigClient({ platform, logger, cacheTtlMs: 0 });
    const admin = new PlatformConfigAdmin({ config, logger });
    const perms = platformConfigPermissions("orders");

    // 1. Permission gates: 403 without any platform call
    const noPerms = { principalId: "prn_u1", client: "acme", permissions: [] };
    assert.equal((await admin.list(noPerms)).ok, false);
    assert.equal((await admin.set(noPerms, { section: "secrets", property: "k1", value: "v", valueType: "PLAIN" })).ok, false);
    assert.equal((await admin.delete(noPerms, { section: "secrets", property: "k1" })).ok, false);
    // manage does NOT imply reveal!
    const manageOnly = { principalId: "prn_u1", client: "acme", permissions: [perms.manage] };
    const revDenied = await admin.reveal(manageOnly, { section: "secrets", property: "k1", clientId: "acme" });
    assert.equal(revDenied.ok, false);
    if (!revDenied.ok) assert.equal(revDenied.error.httpStatus, 403);
    // a pattern grants only a permission of as many segments (core and admin contracts)
    for (const held of ["*", "orders:*", "orders:admin:*", "orders:admin:*:*:*"]) {
      const wide = await admin.list({ principalId: "prn_u1", client: "acme", permissions: [held] });
      assert.equal(!wide.ok && wide.error.httpStatus, 403, held);
    }
    assert.equal(hasPermission(["orders:admin:*:view"], perms.view), true);
    assert.equal(hasPermission(["orders:admin:*:view"], perms.manage), false);
    assert.equal(permissionMatches, corePermissionMatches);
    assert.equal(requests.length, 0);

    // 2. INVALID_NAME, SECRET_VALUE_MASKED, SECRET_VALUE_REQUIRED before any platform call
    const fullAdmin = {
      principalId: "prn_op1",
      client: "acme",
      permissions: [perms.view, perms.manage, perms.reveal, perms.allClients],
    };
    const badSec = await admin.set(fullAdmin, { section: "Bad_Sec", property: "k1", value: "x", valueType: "PLAIN" });
    assert.equal(!badSec.ok && badSec.error.code === "INVALID_NAME", true);
    const badProp = await admin.set(fullAdmin, { section: "secrets", property: "bad-", value: "x", valueType: "PLAIN" });
    assert.equal(!badProp.ok && badProp.error.code === "INVALID_NAME", true);
    const maskedVal = await admin.set(fullAdmin, { section: "secrets", property: "k1", value: "***", valueType: "SECRET" });
    assert.equal(!maskedVal.ok && maskedVal.error.code === "SECRET_VALUE_MASKED", true);
    const blankVal = await admin.set(fullAdmin, { section: "secrets", property: "k1", value: "  ", valueType: "SECRET" });
    assert.equal(!blankVal.ok && blankVal.error.code === "SECRET_VALUE_REQUIRED", true);
    assert.equal(requests.length, 0);

    // 3. Client confinement (CLIENT_FORBIDDEN without all-clients)
    const clientAdmin = {
      principalId: "prn_acme_admin",
      client: "acme",
      permissions: [perms.view, perms.manage, perms.reveal],
    };
    const otherSet = await admin.set(clientAdmin, {
      section: "secrets",
      property: "k1",
      clientId: "globex",
      value: "v1",
      valueType: "SECRET",
    });
    assert.equal(!otherSet.ok && otherSet.error.httpStatus === 403 && otherSet.error.code === "CLIENT_FORBIDDEN", true);
    const platformUser = {
      principalId: "prn_plat",
      client: PLATFORM_CLIENT_ID,
      permissions: [perms.view, perms.manage],
    };
    const platClientSet = await admin.set(platformUser, {
      section: "secrets",
      property: "k1",
      clientId: "acme",
      value: "v1",
      valueType: "PLAIN",
    });
    assert.equal(!platClientSet.ok && platClientSet.error.code === "CLIENT_FORBIDDEN", true);
    assert.equal(requests.length, 0);

    // 4. List learns aliases and confines non-all-clients user to global + own client rows
    handler = (req, res) => {
      if (req.method === "GET" && req.pathname === "/api/platform-config/orders") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            items: [
              { section: "general", property: "tz", valueType: "PLAIN", value: "UTC" },
              {
                section: "secrets",
                property: "sftp-pass",
                clientId: "clt_0ACME",
                clientIdentifier: "acme",
                valueType: "SECRET",
                value: "SHOULD-BE-MASKED",
              },
              {
                section: "secrets",
                property: "sftp-pass",
                clientId: "clt_0GLOBEX",
                clientIdentifier: "globex",
                valueType: "SECRET",
                value: "OTHER-CLIENT-SECRET",
              },
            ],
          }),
        );
      } else if (req.method === "PUT") {
        res.writeHead(200, { "Content-Type": "application/json" });
        // Fake platform returns plaintext; framework MUST still answer "***"
        res.end(
          JSON.stringify({
            clientId: "clt_0ACME",
            valueType: "SECRET",
            value: "TOP-SECRET-VALUE",
            updatedAt: "2026-10-25T12:00:00Z",
          }),
        );
      } else if (req.method === "GET" && req.pathname.endsWith("/secret")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            section: "secrets",
            property: "sftp-pass",
            clientId: "clt_0ACME",
            value: "TOP-SECRET-VALUE",
            updatedAt: "2026-10-25T12:00:00Z",
          }),
        );
      } else if (req.method === "DELETE") {
        res.writeHead(204);
        res.end();
      }
    };

    const listRes = await admin.list(clientAdmin);
    assert.equal(listRes.ok, true);
    if (listRes.ok) {
      // Sees global + acme only (globex filtered out); secret masked to "***"
      assert.equal(listRes.value.items.length, 2);
      assert.equal(listRes.value.items.some((i) => i.clientId === "clt_0GLOBEX"), false);
      const sec = listRes.value.items.find((i) => i.property === "sftp-pass")!;
      assert.equal(sec.value, "***");
    }
    // List sends NO X-On-Behalf-Of header
    assert.equal(requests[0]!.headers["x-on-behalf-of"], undefined);

    // Now that listing learned acme -> clt_0ACME, clientAdmin may also act by stored id clt_0ACME!
    const setRes = await admin.set(clientAdmin, {
      section: "secrets",
      property: "sftp-pass",
      clientId: "clt_0ACME",
      value: "TOP-SECRET-VALUE",
      valueType: "SECRET",
    });
    assert.equal(setRes.ok, true);
    if (setRes.ok) assert.equal(setRes.value.value, "***");
    assert.equal(requests[1]!.headers["x-on-behalf-of"], "prn_acme_admin");

    // Reveal returns Cache-Control: no-store and forwards X-On-Behalf-Of
    const revRes = await admin.reveal(clientAdmin, {
      section: "secrets",
      property: "sftp-pass",
      clientId: "acme",
    });
    assert.equal(revRes.ok, true);
    if (revRes.ok) {
      assert.equal(revRes.value.item.value, "TOP-SECRET-VALUE");
      assert.equal(revRes.value.headers["Cache-Control"], "no-store");
    }
    assert.equal(requests[2]!.headers["x-on-behalf-of"], "prn_acme_admin");

    // Delete forwards X-On-Behalf-Of
    const delRes = await admin.delete(clientAdmin, {
      section: "secrets",
      property: "sftp-pass",
      clientId: "acme",
    });
    assert.equal(delRes.ok, true);
    assert.equal(requests[3]!.headers["x-on-behalf-of"], "prn_acme_admin");

    // Audit logs recorded set, reveal, delete at INFO and NEVER logged the secret value!
    const infoLogs = entries.filter((e) => e.level === "info");
    assert.equal(infoLogs.length, 3);
    assert.equal(JSON.stringify(entries).includes("TOP-SECRET-VALUE"), false);
    assert.equal(JSON.stringify(entries).includes("SHOULD-BE-MASKED"), false);

    // Reveal 404 -> 404 CONFIG_NOT_FOUND; 400 NOT_A_SECRET -> 400 NOT_A_SECRET; disabled -> 503 PLATFORM_NOT_CONFIGURED
    handler = (_req, res) => {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Config_NOT_FOUND" }));
    };
    const nf = await admin.reveal(fullAdmin, { section: "secrets", property: "missing" });
    assert.equal(!nf.ok && nf.error.httpStatus === 404 && nf.error.code === "CONFIG_NOT_FOUND", true);

    handler = (_req, res) => {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "NOT_A_SECRET" }));
    };
    const nas = await admin.reveal(fullAdmin, { section: "general", property: "tz" });
    assert.equal(!nas.ok && nas.error.httpStatus === 400 && nas.error.code === "NOT_A_SECRET", true);

    const disabledAdmin = new PlatformConfigAdmin({
      config: new PlatformConfigClient({ platform: makePlatform({ enabled: false }) }),
    });
    const dis = await disabledAdmin.list(fullAdmin);
    assert.equal(!dis.ok && dis.error.httpStatus === 503 && dis.error.code === "PLATFORM_NOT_CONFIGURED", true);
  });
});
