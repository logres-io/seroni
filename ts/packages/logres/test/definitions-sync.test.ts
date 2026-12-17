import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Logger } from "@seroni/core";
import { ServiceClient, noCircuitBreaker, noRetry } from "@seroni/httpclient";
import {
  PlatformClient,
  SYNC_CATEGORIES,
  canonicalResourceUri,
  formatSyncReport,
  validateDefinitionsCatalog,
  type DefinitionsCatalog,
} from "../src/index.ts";

interface RecordedSync {
  pathname: string;
  body: Record<string, unknown>;
}

describe("@seroni/logres — full 13-category definition sync & client-managed roles", () => {
  let server: http.Server;
  let baseUrl = "";
  let recorded: RecordedSync[] = [];
  let failResource: string | null = null;
  let failCode = "INTERNAL";
  let failStatus = 500;
  let failMessage = "boom";

  before(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const u = new URL(req.url ?? "/", "http://127.0.0.1");
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
          string,
          unknown
        >;
        recorded.push({ pathname: u.pathname, body: parsed });

        if (failResource !== null && u.pathname.endsWith(`/${failResource}/sync`)) {
          res.writeHead(failStatus, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: failCode, message: failMessage }));
          return;
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        if (u.pathname.endsWith("/scheduled-jobs/sync")) {
          res.end(JSON.stringify({ created: ["nightly"], updated: [], archived: [] }));
        } else if (u.pathname.endsWith("/push/sync")) {
          res.end(
            JSON.stringify({
              rules: { created: 1, updated: 0, deleted: 0 },
              syncedPatterns: ["orders:inbox:{principal}"],
            }),
          );
        } else if (u.pathname.endsWith("/flags/sync")) {
          res.end(
            JSON.stringify({
              created: 1,
              updated: 0,
              orphaned: 2,
              syncedKeys: ["checkout.v2"],
            }),
          );
        } else {
          res.end(JSON.stringify({ created: 1, updated: 0, deleted: 0 }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function makePlatform(opts?: { enabled?: boolean; logger?: Logger }): PlatformClient {
    return new PlatformClient({
      application: "orders",
      enabled: opts?.enabled ?? true,
      logger: opts?.logger,
      subscriptionTargetBaseUrl: "https://orders.example.test/",
      receiversPath: "/fc",
      receiversEnabled: true,
      httpClient: new ServiceClient({
        name: "platform",
        baseUrl,
        auth: { kind: "bearer", token: () => "svc-tok" },
        retry: noRetry(),
        circuitBreaker: noCircuitBreaker(),
      }),
    });
  }

  function fullCatalog(): DefinitionsCatalog {
    return {
      application: "orders",
      permissions: [
        { code: "orders:sales:order:read", description: "Read orders" },
        { code: "orders:sales:order:write", description: "Write orders" },
        { code: "orders:sales:order:orphan", description: "Granted by no role" },
      ],
      roles: [
        {
          name: "orders:admin",
          displayName: "Administrator",
          description: "Full access",
          permissions: ["orders:sales:order:read", "orders:sales:order:write", "orders:admin:flags:manage"],
        },
        {
          name: "clerk",
          displayName: "Clerk",
          clientManaged: true,
          permissions: ["orders:sales:order:read"],
        },
      ],
      eventTypes: [
        { code: "orders:sales:order:placed", name: "Order Placed", description: "An order was placed" },
      ],
      mailTypes: [
        {
          code: "orders:sales:order:confirmation",
          name: "Order Confirmation",
          description: "Sent on placement",
          repeatWindowSeconds: 300,
        },
      ],
      connections: [{ code: "main", name: "Main Connection" }],
      dispatchPools: [{ code: "fast", name: "Fast Pool", rateLimit: 300, concurrency: 5 }],
      subscriptions: [
        {
          code: "on-placed",
          name: "On Placed",
          eventTypes: ["orders:sales:order:placed"],
          target: "/fc/dispatch",
          connectionCode: "main",
          dispatchPoolCode: "fast",
          mode: "BLOCK_ON_ERROR",
          maxRetries: 5,
          timeoutSeconds: 20,
        },
      ],
      processes: [
        {
          code: "orders:sales:checkout",
          name: "Checkout Process",
          body: "graph TD; A-->B",
          diagramType: "mermaid",
          tags: ["sales"],
        },
      ],
      scheduledJobs: [
        {
          code: "nightly",
          name: "Nightly Export",
          cron: "0 0 2 * * *",
          timezone: "UTC",
          tracksCompletion: true,
        },
      ],
      docs: [{ slug: "getting-started", title: "Getting Started", content: "# Hello" }],
      push: {
        rules: [{ pattern: "orders:inbox:{principal}" }],
        keys: { keys: [{ kty: "OKP", crv: "Ed25519", x: "public-only-key", kid: "k1" }] },
      },
      flags: [
        {
          key: "checkout.v2",
          valueType: "BOOL",
          defaultValue: false,
          lifecycle: "RELEASE",
          governance: "CLIENT_MANAGED",
          exposeToClient: true,
        },
      ],
      meters: [
        {
          code: "orders:sales:order:created",
          name: "Orders Created",
          description: "Count of orders created",
          unit: "count",
        },
      ],
      resources: [{ uri: "https://Orders.Example.Test:443/mcp", name: "orders tools" }],
    };
  }

  it("syncs all 13 categories in exact dependency order with faithful wire JSON and warns on unused permissions", async () => {
    recorded = [];
    failResource = null;
    const warnings: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn(msg, fields) {
        warnings.push(`${msg} ${JSON.stringify(fields ?? {})}`);
      },
      error() {},
      child() {
        return logger;
      },
    };

    const platform = makePlatform({ logger });
    const catalog = fullCatalog();

    // DRY_RUN makes zero HTTP calls and reports all 13 categories
    const dry = await platform.sync(catalog, {
      mode: "DRY_RUN",
      hasAnyScheduledJobHandler: true,
      operatorsOnlyPermissions: ["orders:admin:flags:manage"],
    });
    assert.equal(dry.ok, true);
    assert.equal(recorded.length, 0);
    if (dry.ok) {
      assert.deepEqual(
        dry.value.categories.map((c) => c.category),
        [...SYNC_CATEGORIES],
      );
      assert.equal(dry.value.categories.every((c) => c.status === "WOULD_SYNC"), true);
      const lines = formatSyncReport(dry.value);
      assert.equal(lines.length, 13);
      assert.equal(lines[0]!.startsWith("ROLES           WOULD_SYNC"), true);
    }

    // APPLY sends all 13 POST requests in exact order
    const applied = await platform.sync(catalog, {
      mode: "APPLY",
      hasAnyScheduledJobHandler: true,
      operatorsOnlyPermissions: ["orders:admin:flags:manage"],
    });
    assert.equal(applied.ok, true);
    assert.deepEqual(
      recorded.map((r) => r.pathname),
      [
        "/api/applications/orders/roles/sync",
        "/api/applications/orders/event-types/sync",
        "/api/applications/orders/mail-types/sync",
        "/api/applications/orders/connections/sync",
        "/api/applications/orders/dispatch-pools/sync",
        "/api/applications/orders/subscriptions/sync",
        "/api/applications/orders/processes/sync",
        "/api/applications/orders/scheduled-jobs/sync",
        "/api/applications/orders/docs/sync",
        "/api/applications/orders/push/sync",
        "/api/applications/orders/flags/sync",
        "/api/applications/orders/meters/sync",
        "/api/applications/orders/resources/sync",
      ],
    );

    // Unused permission logged at WARN
    assert.equal(warnings.some((w) => w.includes("orders:sales:order:orphan")), true);

    // Roles: short names sent; clientManaged: true ONLY on marked role, omitted on unmarked role!
    const rolesPayload = recorded[0]!.body["roles"] as Array<Record<string, unknown>>;
    assert.equal(rolesPayload[0]!["name"], "admin");
    assert.equal("clientManaged" in rolesPayload[0]!, false);
    assert.equal(rolesPayload[1]!["name"], "clerk");
    assert.equal(rolesPayload[1]!["clientManaged"], true);

    // Dispatch pools uses `pools` key
    const poolsPayload = recorded[4]!.body["pools"] as Array<Record<string, unknown>>;
    assert.equal(poolsPayload[0]!["code"], "fast");
    assert.equal(poolsPayload[0]!["rateLimit"], 300);

    // Subscriptions resolves path target and wraps eventTypes as [{ eventTypeCode }]
    const subsPayload = recorded[5]!.body["subscriptions"] as Array<Record<string, unknown>>;
    assert.equal(subsPayload[0]!["target"], "https://orders.example.test/fc/dispatch");
    assert.deepEqual(subsPayload[0]!["eventTypes"], [{ eventTypeCode: "orders:sales:order:placed" }]);

    // Scheduled jobs uses `jobs` key, `crons` array, and resolved receiver targetUrl
    const jobsPayload = recorded[7]!.body["jobs"] as Array<Record<string, unknown>>;
    assert.deepEqual(jobsPayload[0]!["crons"], ["0 0 2 * * *"]);
    assert.equal(jobsPayload[0]!["targetUrl"], "https://orders.example.test/fc/scheduled-jobs");

    // Resources canonicalized RFC 8707 URI (lowercased host, dropped :443)
    const resourcesPayload = recorded[12]!.body["resources"] as Array<Record<string, unknown>>;
    assert.deepEqual(resourcesPayload, [
      { uri: "https://orders.example.test/mcp", name: "orders tools" },
    ]);

    // Flags report preserves orphaned count message
    if (applied.ok) {
      const flagsOutcome = applied.value.categories.find((c) => c.category === "flags")!;
      assert.equal(flagsOutcome.message, "2 orphaned");
    }
  });

  it("refuses client-managed roles granting operators-only permissions (direct, wildcard, or via permissionMapper) even when platform is disabled", async () => {
    recorded = [];
    const disabledPlatform = makePlatform({ enabled: false });

    // 1. Direct operators-only permission on clientManaged role
    const directRes = await disabledPlatform.sync(
      {
        application: "orders",
        roles: [
          {
            name: "tenant-admin",
            clientManaged: true,
            permissions: ["orders:admin:flags:manage"],
          },
        ],
      },
      { operatorsOnlyPermissions: ["orders:admin:flags:manage"] },
    );
    assert.equal(directRes.ok, false);
    if (!directRes.ok) {
      assert.equal(
        directRes.error.some(
          (m) => m.includes("orders:tenant-admin") && m.includes("orders:admin:flags:manage"),
        ),
        true,
      );
    }

    // 2. Wildcard permission granting operators-only permission
    const wildRes = await disabledPlatform.sync(
      {
        application: "orders",
        roles: [
          {
            name: "super-tenant",
            clientManaged: true,
            permissions: ["orders:admin:*:*"],
          },
        ],
      },
      { operatorsOnlyPermissions: ["orders:admin:flags:manage"] },
    );
    assert.equal(wildRes.ok, false);
    if (!wildRes.ok) {
      assert.equal(
        wildRes.error.some((m) => m.includes("orders:admin:*:*")),
        true,
      );
    }

    // 3. Granted indirectly via permissionMapper
    const mappedRes = await disabledPlatform.sync(
      {
        application: "orders",
        roles: [
          {
            name: "mapped-tenant",
            clientManaged: true,
            permissions: ["orders:sales:order:read"],
          },
        ],
      },
      {
        operatorsOnlyPermissions: ["orders:admin:flags:manage"],
        permissionMapper: (roles) =>
          roles.includes("orders:mapped-tenant") ? ["orders:admin:flags:*"] : [],
      },
    );
    assert.equal(mappedRes.ok, false);
    if (!mappedRes.ok) {
      assert.equal(
        mappedRes.error.some((m) => m.includes("permission mapping") && m.includes("orders:admin:flags:*")),
        true,
      );
    }
    assert.equal(recorded.length, 0);
  });

  it("refuses private key material ('d') in push JWKS, validates RFC 8707 resource URIs, and explains RESOURCE_TAKEN while continuing after a category failure", async () => {
    recorded = [];
    const platform = makePlatform();

    // Push JWKS with private key 'd' refused
    const badPush = await platform.sync({
      application: "orders",
      push: {
        rules: [{ pattern: "orders:inbox:{principal}" }],
        keys: { keys: [{ kty: "OKP", crv: "Ed25519", x: "pub", d: "PRIVATE-SECRET" }] },
      },
    });
    assert.equal(badPush.ok, false);
    if (!badPush.ok) {
      assert.equal(badPush.error.some((m) => m.includes("private key material")), true);
    }

    // RFC 8707 canonicalResourceUri checks
    assert.deepEqual(canonicalResourceUri("HTTPS://API.Example.COM:443/"), {
      ok: true,
      value: "https://api.example.com",
    });
    assert.deepEqual(canonicalResourceUri("http://localhost:8080/mcp"), {
      ok: true,
      value: "http://localhost:8080/mcp",
    });
    assert.equal(canonicalResourceUri("http://example.com/mcp").ok, false);
    assert.equal(canonicalResourceUri("https://user@example.com/mcp").ok, false);
    assert.equal(canonicalResourceUri("https://example.com/mcp?a=1").ok, false);
    assert.equal(canonicalResourceUri("https://example.com/mcp#frag").ok, false);

    // One category failure does not stop subsequent categories; RESOURCE_TAKEN gets detailed explanation
    failResource = "resources";
    failStatus = 409;
    failCode = "RESOURCE_TAKEN";
    failMessage = "held by billing";

    const partial = await platform.sync({
      application: "orders",
      roles: [{ name: "clerk", permissions: ["orders:sales:order:read"] }],
      resources: [{ uri: "https://orders.example.test/mcp", name: "orders tools" }],
    });
    assert.equal(partial.ok, true);
    if (partial.ok) {
      assert.equal(partial.value.ok, false);
      const rolesCat = partial.value.categories.find((c) => c.category === "roles")!;
      const resCat = partial.value.categories.find((c) => c.category === "resources")!;
      assert.equal(rolesCat.status, "SYNCED");
      assert.equal(resCat.status, "FAILED");
      assert.equal(resCat.error?.includes("RESOURCE_TAKEN"), true);
      assert.equal(resCat.error?.includes("another application holds it"), true);
    }
  });
});

describe("definitions the platform would refuse", () => {
  // go/logres/definitions.go: refused at start-up, all of them at once
  it("names every missing and impossible field", () => {
    const res = validateDefinitionsCatalog({
      application: "orders",
      scheduledJobs: [
        { code: "nightly" } as never,
        { code: "weekly", name: " ", cron: "0 0 2 * * 1", timeoutSeconds: -1, deliveryMaxAttempts: 1.5 },
      ],
      dispatchPools: [{ code: "fast", name: "Fast", rateLimit: -1, concurrency: -1 }],
      subscriptions: [
        { code: "s", name: "S", eventTypes: ["orders:a:b:c"], target: "https://x.example.test/", maxRetries: -1, timeoutSeconds: -1, mode: "LATER" as never },
      ],
      flags: [
        { key: "a", valueType: "BOOL", defaultValue: false, lifecycle: "SOON" as never, governance: "ANYONE" as never },
      ],
    });
    assert.ok(!res.ok);
    const found = res.error.join("\n");
    for (const want of [
      "scheduledJob 'nightly': name is blank",
      "scheduledJob 'nightly': a scheduled job needs at least one cron expression",
      "scheduledJob 'weekly': name is blank",
      "scheduledJob 'weekly': timeoutSeconds must be positive",
      "scheduledJob 'weekly': deliveryMaxAttempts must be positive",
      "dispatch pool 'fast': rateLimit must be positive",
      "dispatch pool 'fast': concurrency must be positive",
      "subscription 's': maxRetries must be positive",
      "subscription 's': timeoutSeconds must be positive",
      "subscription 's': mode must be IMMEDIATE or BLOCK_ON_ERROR",
      "flag 'a': invalid lifecycle 'SOON'",
      "flag 'a': invalid governance 'ANYONE'",
    ]) {
      assert.ok(found.includes(want), `${want}\nin\n${found}`);
    }
  });
});
