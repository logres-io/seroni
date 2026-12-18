import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { memoryEnvironment } from "@seroni/core";
import { S3ObjectStore, loadAwsEnvironment, type S3StoreOptions } from "@seroni/objectstore";
import { createTestAuthority } from "@seroni/testing";

const authority = createTestAuthority();
const servers: https.Server[] = [];
let dir: string;

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "seroni-aws-tls-"));
});
after(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  await rm(dir, { recursive: true, force: true });
});

async function file(name: string, text: string): Promise<string> {
  const at = path.join(dir, name);
  await writeFile(at, text);
  return at;
}

/** An https server of the private authority; it gives what it was sent as `METHOD path`. */
async function serve(answer: (body: string) => string): Promise<{ readonly url: string; readonly seen: string[] }> {
  const own = authority.issue("localhost", "127.0.0.1");
  const seen: string[] = [];
  const server = https.createServer({ cert: own.certificate, key: own.privateKey }, (req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString("utf8")));
    req.on("end", () => {
      seen.push(`${req.method} ${req.url}`);
      res.end(answer(body));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `https://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

// The files of the developer's own machine are never read.
const noFiles = { AWS_CONFIG_FILE: "/nonexistent/config", AWS_SHARED_CREDENTIALS_FILE: "/nonexistent/credentials" };

function create(env: Record<string, string>, opts: Partial<S3StoreOptions> = {}) {
  return S3ObjectStore.create(
    "docs",
    "acme-bucket",
    { region: "eu-west-1", retry: { sleep: async () => {} }, ...opts },
    memoryEnvironment({ ...noFiles, ...env }),
  );
}

describe("AWS_CA_BUNDLE", () => {
  it("is trusted for the calls to S3 and to STS", async () => {
    const s3 = await serve(() => "content");
    const sts = await serve((body) => {
      assert.match(body, /Action=AssumeRoleWithWebIdentity/);
      return `<R><AccessKeyId>test-id</AccessKeyId><SecretAccessKey>test-secret</SecretAccessKey><SessionToken>t</SessionToken><Expiration>2090-01-01T00:00:00Z</Expiration></R>`;
    });
    const env = {
      AWS_ENDPOINT_URL_S3: s3.url,
      AWS_ENDPOINT_URL_STS: sts.url,
      AWS_WEB_IDENTITY_TOKEN_FILE: await file("token", "web-token"),
      AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/acme",
    };
    const made = await create({ ...env, AWS_CA_BUNDLE: await file("ca.pem", authority.ca) });
    assert.ok(made.ok, JSON.stringify(made));
    const got = await made.value.get("a.txt");
    assert.equal(got.ok && Buffer.from(got.value!).toString(), "content");
    assert.deepEqual(s3.seen, ["HEAD /acme-bucket", "GET /acme-bucket/a.txt"]);
    assert.deepEqual(sts.seen, ["POST /"]);

    const others: Record<string, string>[] = [{}, { AWS_CA_BUNDLE: await file("other.pem", createTestAuthority("other").ca) }];
    for (const other of others) {
      assert.equal((await create({ ...env, ...other })).ok, false);
    }
    assert.equal(s3.seen.length + sts.seen.length, 3);
  });

  it("is taken before the profile's ca_bundle, and start-up names a file that cannot be used", async () => {
    const good = await file("good.pem", authority.ca);
    const s3 = await serve(() => "");
    const config = await file("config", `[default]\nca_bundle = ${good}\n`);
    const opts: Partial<S3StoreOptions> = {
      endpoint: s3.url,
      credentials: { accessKeyId: "test-id", secretAccessKey: "test-secret" },
    };
    assert.ok((await create({ AWS_CONFIG_FILE: config }, opts)).ok);

    const empty = await file("empty.pem", "no certificate");
    for (const [env, message, more] of [
      [{ AWS_CONFIG_FILE: config, AWS_CA_BUNDLE: empty }, `AWS_CA_BUNDLE, ${empty}: the certificate authorities hold no PEM certificate`, {}],
      [{ AWS_CA_BUNDLE: "/nonexistent/ca.pem" }, "cannot read AWS_CA_BUNDLE, /nonexistent/ca.pem: ENOENT", {}],
      [{ AWS_CONFIG_FILE: await file("bad", "[default]\nca_bundle = /nonexistent/p.pem\n") }, "cannot read ca_bundle of the AWS profile, /nonexistent/p.pem: ENOENT", {}],
      [{ AWS_CA_BUNDLE: good }, "AWS_CA_BUNDLE cannot be used by a store that was given its own fetchFn", { fetchFn: fetch }],
    ] as const) {
      assert.deepEqual(await create(env, { ...opts, ...more }), { ok: false, error: `AWS configuration: ${message}` });
    }
  });
});

describe("the endpoints that the store does not have", () => {
  it("refuses FIPS and dual-stack by name, from the environment and from the profile", async () => {
    const load = (env: Record<string, string>) =>
      loadAwsEnvironment({ env: memoryEnvironment({ ...noFiles, AWS_REGION: "eu-west-1", ...env }), nowMs: () => 0, credentials: () => assert.fail() });
    const profile = await file("variants", "[default]\nuse_fips_endpoint = true\n[profile dual]\nuse_dualstack_endpoint = True\n");
    const refused = "is true, which is not supported here: the store would use the usual endpoint";
    const cases: readonly (readonly [Record<string, string>, string | undefined])[] = [
      [{ AWS_USE_FIPS_ENDPOINT: "true" }, `AWS_USE_FIPS_ENDPOINT ${refused}`],
      [{ AWS_USE_DUALSTACK_ENDPOINT: "TRUE" }, `AWS_USE_DUALSTACK_ENDPOINT ${refused}`],
      [{ AWS_USE_FIPS_ENDPOINT: "yes" }, "AWS_USE_FIPS_ENDPOINT must be true or false, was 'yes'"],
      [{ AWS_CONFIG_FILE: profile }, `use_fips_endpoint of the AWS profile ${refused}`],
      [{ AWS_CONFIG_FILE: profile, AWS_PROFILE: "dual" }, `use_dualstack_endpoint of the AWS profile ${refused}`],
      [{ AWS_CONFIG_FILE: profile, AWS_USE_FIPS_ENDPOINT: "false" }, undefined],
      [{ AWS_USE_FIPS_ENDPOINT: "False", AWS_USE_DUALSTACK_ENDPOINT: "" }, undefined],
    ];
    for (const [env, want] of cases) {
      const got = await load(env);
      assert.equal(got.ok ? undefined : got.error, want, JSON.stringify(env));
    }
    const store = await create({ AWS_USE_FIPS_ENDPOINT: "true" }, { credentials: { accessKeyId: "test-id", secretAccessKey: "test-secret" } });
    assert.deepEqual(store, { ok: false, error: `AWS configuration: AWS_USE_FIPS_ENDPOINT ${refused}` });
  });
});
