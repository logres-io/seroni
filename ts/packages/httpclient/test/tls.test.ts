import assert from "node:assert/strict";
import { createServer, type Server } from "node:https";
import type { IncomingMessage, RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import { gzipSync } from "node:zlib";
import { after, describe, it } from "node:test";
import { App, memoryEnvironment, memoryFileSystem, noopLogger } from "@seroni/core";
import { HttpClientModule, ServiceClient, fetchTransport, noRetry, tlsFetch, type TlsOptions } from "@seroni/httpclient";
import { createTestAuthority } from "@seroni/testing";

const authority = createTestAuthority();
const stranger = createTestAuthority("another authority");
const local = authority.issue("localhost", "127.0.0.1");
const clientCertificate = authority.issue("orders.example");

const servers: Server[] = [];
after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise<void>((done) => s.close(() => done()));
  }
});

async function serve(
  answer: RequestListener,
  opts: { readonly certificate?: { certificate: string; privateKey: string }; readonly mutual?: boolean } = {},
): Promise<string> {
  const own = opts.certificate ?? local;
  const server = createServer(
    {
      cert: own.certificate,
      key: own.privateKey,
      ca: authority.ca,
      requestCert: opts.mutual === true,
      rejectUnauthorized: opts.mutual === true,
    },
    answer,
  );
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const client = (baseUrl: string, tls?: TlsOptions): ServiceClient =>
  new ServiceClient({ name: "orders", baseUrl, retry: noRetry(), ...(tls !== undefined ? { tls } : {}) });

async function bodyOf(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

describe("the TLS configuration of outgoing calls", () => {
  it("trusts a private authority that it was given, and nobody else's", async () => {
    const url = await serve((_req, res) => res.end('{"id":"tls"}'));
    const trusting = await client(url, { ca: authority.ca }).get("/");
    assert.ok(trusting.ok, JSON.stringify(trusting));
    assert.deepEqual(trusting.value.json(), { ok: true, value: { id: "tls" } });

    for (const tls of [undefined, { ca: stranger.ca }]) {
      const refused = await client(url, tls).get("/");
      assert.equal(!refused.ok && refused.error.kind, "connect");
    }
    // Several authorities in one text, as in a CA bundle file; what is not a certificate is left out.
    const junk = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";
    const bundle = await client(url, { ca: `# ours\n${stranger.ca}${junk}${authority.ca}` }).get("/");
    assert.ok(bundle.ok, JSON.stringify(bundle));
  });

  it("still verifies the host name", async () => {
    const url = await serve((_req, res) => res.end("x"), { certificate: authority.issue("other.example") });
    const res = await client(url, { ca: authority.ca }).get("/");
    assert.equal(!res.ok && res.error.kind, "connect");
  });

  it("shows its client certificate to a service that asks for one", async () => {
    let authorized: boolean | undefined;
    const url = await serve(
      (req, res) => {
        authorized = (req.socket as TLSSocket).authorized;
        res.end("in");
      },
      { mutual: true },
    );
    assert.equal((await client(url, { ca: authority.ca }).get("/")).ok, false);
    assert.equal(authorized, undefined);
    const res = await client(url, { ca: authority.ca, clientCertificate }).get("/");
    assert.equal(res.ok && res.value.bodyText(), "in");
    assert.equal(authorized, true);
    // The certificate belongs to the client that has it, not to the process.
    assert.equal((await client(url, { ca: authority.ca }).get("/")).ok, false);
  });

  it("refuses certificates it cannot use at construction, and quotes none of them", () => {
    const other = authority.issue("x.example");
    const wrong: readonly TlsOptions[] = [
      { ca: "" },
      { ca: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----" },
      { clientCertificate: { certificate: clientCertificate.certificate, privateKey: other.privateKey } },
      { clientCertificate: { certificate: "nonsense", privateKey: clientCertificate.privateKey } },
      { clientCertificate: { certificate: clientCertificate.certificate, privateKey: "s3cret-nonsense" } },
    ];
    for (const tls of wrong) {
      assert.throws(
        () => fetchTransport({ tls }),
        (e) => e instanceof RangeError && /^tls: the (certificate authorities|client certificate)/.test(e.message) && !/AAAA|nonsense/.test(e.message),
      );
    }
    assert.throws(() => new ServiceClient({ name: "a", baseUrl: "https://h", tls: {}, transport: fetchTransport() }), RangeError);
  });

  it("does with a request and its answer what the calls without it do", async () => {
    const url = await serve(async (req, res) => {
      const body = await bodyOf(req);
      if (req.url === "/moved") return void res.writeHead(302, { location: "/elsewhere" }).end();
      if (req.url === "/none") return void res.writeHead(204).end();
      if (req.url === "/big") return void res.end(Buffer.alloc(5000));
      if (req.url === "/slow") return;
      res.setHeader("set-cookie", ["a=1", "b=2"]);
      res.setHeader("content-encoding", "gzip");
      res.writeHead(201).end(gzipSync(JSON.stringify({ body, method: req.method, length: req.headers["content-length"], key: req.headers["x-key"] })));
    });
    const c = new ServiceClient({
      name: "orders",
      baseUrl: url,
      retry: noRetry(),
      tls: { ca: authority.ca },
      maxResponseBytes: 1000,
    });
    const posted = await c.post("/", { json: { n: "é" }, headers: { "X-Key": "k" } });
    assert.ok(posted.ok, JSON.stringify(posted));
    assert.equal(posted.value.status, 201);
    assert.deepEqual(posted.value.json(), { ok: true, value: { body: '{"n":"é"}', method: "POST", length: "10", key: "k" } });
    assert.deepEqual(posted.value.headers.get("set-cookie"), ["a=1", "b=2"]);
    const moved = await c.get("/moved");
    assert.equal(moved.ok && moved.value.status, 302);
    const none = await c.get("/none");
    assert.ok(none.ok && none.value.status === 204 && none.value.bodyBytes.length === 0);
    const head = await c.head("/");
    assert.ok(head.ok && head.value.status === 201 && head.value.bodyBytes.length === 0);
    const big = await c.get("/big");
    assert.equal(!big.ok && big.error.kind, "response_too_large");
    const slow = await c.get("/slow", { timeoutMs: 60 });
    assert.equal(!slow.ok && slow.error.kind, "timeout");
    const stop = new AbortController();
    const stopped = c.get("/slow", { signal: stop.signal });
    setTimeout(() => stop.abort(), 30);
    const canceled = await stopped;
    assert.equal(!canceled.ok && canceled.error.kind, "canceled");
    const refused = await client("https://127.0.0.1:1", { ca: authority.ca }).get("/");
    assert.equal(!refused.ok && refused.error.kind, "connect");

    const made = tlsFetch({ ca: authority.ca });
    assert.ok(made.ok);
    await assert.rejects(made.value(`${url}/moved`, { redirect: "error" }));
  });

  it("reuses its connections", async () => {
    const sockets = new Set<unknown>();
    const url = await serve((req, res) => {
      sockets.add(req.socket.remotePort);
      res.end("x");
    });
    const c = client(url, { ca: authority.ca });
    for (let i = 0; i < 4; i++) assert.ok((await c.get("/")).ok);
    assert.equal(sockets.size, 1);
  });

  it("is given to a registered client, which keeps to the limit that all clients share", async () => {
    let open = 0;
    let peak = 0;
    const url = await serve((_req, res) => {
      peak = Math.max(peak, ++open);
      setTimeout(() => {
        open--;
        res.end("x");
      }, 40);
    });
    const app = App.declare({
      name: "tls",
      fs: memoryFileSystem({ "config/application.yaml": "http-client:\n  max-connections-per-host: 2\n" }),
      env: memoryEnvironment({ APP_ENV: "test" }),
      logger: noopLogger(),
    });
    const mod = app.module(HttpClientModule);
    const configured = await app.configure();
    assert.ok(configured.ok);
    const built = mod.build(configured.value.boot);
    assert.ok(built.ok);
    const tls = { ca: authority.ca };
    const a = built.value.register({ name: "a", baseUrl: url, tls });
    const b = built.value.register({ name: "b", baseUrl: url, tls });
    const all = await Promise.all([a, b, a, b, a, b].map((c) => c.get("/")));
    assert.ok(all.every((r) => r.ok), JSON.stringify(all));
    assert.equal(peak, 2);
    assert.throws(() => built.value.register({ name: "c", baseUrl: url, tls: { ca: "x" } }), /tls: the certificate authorities/);
  });
});
