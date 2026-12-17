import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { App, memoryEnvironment, memoryFileSystem, noopLogger } from "@seroni/core";
import { compileApp, type AppHandler } from "@seroni/http";
import { FakeClock } from "@seroni/testing";
import {
  ObjectStores,
  ObjectStoresModule,
  objectStoreRoutes,
  type ObjectStore,
  type StoreFactory,
} from "../src/index.ts";

const TEST_KEY = "k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

export interface ServedHarness {
  readonly store: ObjectStore;
  readonly stores: ObjectStores;
  readonly clock: FakeClock;
  readonly baseUrl: string;
  close(): Promise<void>;
}

async function startNodeServer(handler: AppHandler): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    try {
      const host = req.headers.host ?? "127.0.0.1";
      const rawTarget = req.url ?? "/";
      const fullUrl = `http://${host}${rawTarget}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else {
          headers.set(k, v);
        }
      }
      const method = (req.method ?? "GET").toUpperCase();
      let body: Uint8Array | null = null;
      if (method !== "GET" && method !== "HEAD") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        body = new Uint8Array(Buffer.concat(chunks));
      }
      const webReq = new Request(fullUrl, {
        method,
        headers,
        ...(body !== null ? { body } : {}),
      });
      const webRes = await handler(webReq, { rawTarget });
      res.statusCode = webRes.status;
      webRes.headers.forEach((v, k) => {
        res.setHeader(k, v);
      });
      if (webRes.body && method !== "HEAD") {
        const buf = new Uint8Array(await webRes.arrayBuffer());
        res.end(buf);
      } else {
        res.end();
      }
    } catch {
      res.statusCode = 500;
      res.end();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((e) => (e ? reject(e) : resolve()));
      }),
  };
}

export async function createServedHarness(factory: StoreFactory): Promise<ServedHarness> {
  const clock = FakeClock.atIso("2026-12-03T10:00:00Z");
  let activeHandler: AppHandler = async () => new Response("not ready", { status: 503 });
  const srv = await startNodeServer((req, info) => activeHandler(req, info));

  const app = App.declare({
    name: "objectstore-driver-test",
    fs: memoryFileSystem({}),
    env: memoryEnvironment({
      APP_ENV: "test",
      OBJECT_STORES_SIGNED_URLS_KEY: TEST_KEY,
      OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL: srv.url,
    }),
    clock,
    logger: noopLogger(),
  });
  const declared = app.module(ObjectStoresModule);
  const cfg = await app.configure();
  assert.equal(cfg.ok, true);
  if (!cfg.ok) throw new Error("configure failed");

  const storesRes = await ObjectStores.builder()
    .declared(declared)
    .store("t", factory)
    .build(cfg.value.boot);
  assert.equal(storesRes.ok, true);
  if (!storesRes.ok) throw new Error("build failed");

  const compiled = compileApp({
    routes: objectStoreRoutes(storesRes.value),
    clock,
  });
  assert.equal(compiled.ok, true);
  if (!compiled.ok) throw new Error("compileApp failed");
  activeHandler = compiled.value.handler;

  const store = storesRes.value.defaultStore()!;
  return {
    store,
    stores: storesRes.value,
    clock,
    baseUrl: srv.url,
    async close() {
      await srv.close();
      await storesRes.value.close();
    },
  };
}
