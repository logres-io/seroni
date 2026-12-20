import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { instantToMillis, memoryEnvironment, memoryLogger } from "@seroni/core";
import { FakeClock } from "@seroni/testing";
import {
  S3ObjectStore,
  loadAwsEnvironment,
  sha256Hex,
  verifyHeaderSigV4Request,
  writeStream,
  type AwsEnvironment,
  type AwsRetryOptions,
  type S3StoreOptions,
} from "../src/index.ts";
import { fetchOf } from "./fetch-fake.ts";

/** Every address of AWS itself is out of bounds: a request that is not for this machine fails the test. */
const strayed: string[] = [];
const localFetch: typeof fetch = fetchOf(async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname !== "127.0.0.1") {
    strayed.push(url.href);
    throw new Error("a test may not leave this machine");
  }
  return fetch(url, init);
});

interface Seen {
  readonly method: string;
  readonly path: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

interface Reply {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}

interface Fake {
  readonly url: string;
  readonly seen: Seen[];
  close(): Promise<void>;
}

const servers: http.Server[] = [];

async function fake(answer: (req: Seen, n: number) => Reply): Promise<Fake> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const one: Seen = {
        method: req.method ?? "",
        path: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      seen.push(one);
      const r = answer(one, seen.length);
      res.writeHead(r.status ?? 200, r.headers ?? {});
      res.end(r.body ?? "");
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const at = server.address();
  assert.ok(at && typeof at === "object");
  return {
    url: `http://127.0.0.1:${at.port}`,
    seen,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function refusingUrl(): Promise<string> {
  const f = await fake(() => ({}));
  await f.close();
  return f.url;
}

const xmlError = (code: string): string => `<Error><Code>${code}</Code><Message>m</Message></Error>`;

let dir: string;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "seroni-aws-"));
});
after(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  await rm(dir, { recursive: true, force: true });
  assert.deepEqual(strayed, []);
});

describe("S3 retries (the standard mode of the AWS SDK for Go v2)", () => {
  async function store(
    endpoint: string,
    waits: number[],
    opts: Partial<S3StoreOptions> = {},
    retry: AwsRetryOptions = {},
  ): Promise<S3ObjectStore> {
    const made = await S3ObjectStore.create("docs", "acme-bucket", {
      endpoint,
      region: "eu-west-1",
      credentials: { accessKeyId: "test-id", secretAccessKey: "test-secret" },
      verifyAtStartup: false,
      fetchFn: localFetch,
      retry: {
        random: () => 1,
        sleep: async (ms) => {
          waits.push(ms);
        },
        ...retry,
      },
      ...opts,
    }, memoryEnvironment({}));
    assert.ok(made.ok, JSON.stringify(made));
    return made.value;
  }

  const cases: readonly {
    readonly name: string;
    readonly reply: Reply;
    readonly attempts: number;
    readonly waits: readonly number[];
  }[] = [
    { name: "500", reply: { status: 500 }, attempts: 3, waits: [50, 100] },
    { name: "502", reply: { status: 502 }, attempts: 3, waits: [50, 100] },
    { name: "504", reply: { status: 504 }, attempts: 3, waits: [50, 100] },
    { name: "503 SlowDown", reply: { status: 503, body: xmlError("SlowDown") }, attempts: 3, waits: [1000, 2000] },
    { name: "429", reply: { status: 429 }, attempts: 3, waits: [1000, 2000] },
    { name: "400 RequestTimeout", reply: { status: 400, body: xmlError("RequestTimeout") }, attempts: 3, waits: [50, 100] },
    { name: "400 ThrottlingException", reply: { status: 400, body: xmlError("ThrottlingException") }, attempts: 3, waits: [1000, 2000] },
    { name: "400 InvalidArgument", reply: { status: 400, body: xmlError("InvalidArgument") }, attempts: 1, waits: [] },
    { name: "403 AccessDenied", reply: { status: 403, body: xmlError("AccessDenied") }, attempts: 1, waits: [] },
    { name: "501", reply: { status: 501 }, attempts: 1, waits: [] },
    { name: "x-amz-retry-after below the backoff", reply: { status: 503, headers: { "x-amz-retry-after": "10" } }, attempts: 3, waits: [50, 100] },
    { name: "x-amz-retry-after within 5 s", reply: { status: 503, headers: { "x-amz-retry-after": "700" } }, attempts: 3, waits: [700, 700] },
    { name: "x-amz-retry-after of an hour", reply: { status: 503, headers: { "x-amz-retry-after": "3600000" } }, attempts: 3, waits: [5050, 5100] },
  ];
  for (const c of cases) {
    it(`${c.name}: ${c.attempts} attempt(s)`, async () => {
      const s3 = await fake(() => c.reply);
      const waits: number[] = [];
      const res = await (await store(s3.url, waits)).put("a.txt", Buffer.from("hello"));
      assert.equal(res.ok, false);
      assert.equal(s3.seen.length, c.attempts);
      assert.ok(s3.seen.every((r) => r.body === "hello"));
      assert.deepEqual(waits, c.waits);
      await s3.close();
    });
  }

  it("succeeds when a later attempt does, and gives the last error when none does", async () => {
    const waits: number[] = [];
    const flaky = await fake((_r, n) => (n < 3 ? { status: 500 } : { body: "content" }));
    const got = await (await store(flaky.url, waits)).get("a.txt");
    assert.equal(got.ok && Buffer.from(got.value!).toString(), "content");
    await flaky.close();

    const broken = await fake(() => ({ status: 503, body: xmlError("ServiceUnavailable") }));
    const failed = await (await store(broken.url, waits)).get("a.txt");
    assert.ok(!failed.ok);
    assert.match(failed.error.message, /ServiceUnavailable: m/);
    await broken.close();
  });

  it("retries a refused connection, and an error inside a 200 answer to a completion", async () => {
    const waits: number[] = [];
    const refused = await (await store(await refusingUrl(), waits)).get("a.txt");
    assert.equal(refused.ok, false);
    assert.deepEqual(waits, [50, 100]);

    let completions = 0;
    const s3 = await fake((r) => {
      if (r.path.includes("uploads")) return { body: "<UploadId>u1</UploadId>" };
      if (r.method === "PUT") return { headers: { etag: '"p"' } };
      if (r.method === "POST") {
        return { body: ++completions < 3 ? xmlError("InternalError") : "<ETag>x</ETag>" };
      }
      return {};
    });
    const done = await writeStream(await store(s3.url, []), "big.bin", Buffer.alloc(9 * 1024 * 1024));
    assert.ok(done.ok, JSON.stringify(done));
    assert.equal(completions, 3);
    await s3.close();
  });

  it("takes the attempts from AWS_MAX_ATTEMPTS and refuses a retry mode it does not have", async () => {
    const s3 = await fake(() => ({ status: 500 }));
    const keys = { AWS_ACCESS_KEY_ID: "test-id", AWS_SECRET_ACCESS_KEY: "test-secret" };
    const make = (env: Record<string, string>) =>
      S3ObjectStore.create(
        "docs",
        "acme-bucket",
        { endpoint: s3.url, region: "eu-west-1", verifyAtStartup: false, fetchFn: localFetch, retry: { sleep: async () => {} } },
        memoryEnvironment({ ...keys, ...env }),
      );
    const five = await make({ AWS_MAX_ATTEMPTS: "5" });
    assert.ok(five.ok);
    await five.value.get("a.txt");
    assert.equal(s3.seen.length, 5);
    for (const [env, text] of [
      [{ AWS_RETRY_MODE: "adaptive" }, /retry mode 'adaptive' is not supported/],
      [{ AWS_MAX_ATTEMPTS: "many" }, /AWS_MAX_ATTEMPTS must be a whole number/],
    ] as const) {
      const refused = await make(env);
      assert.ok(!refused.ok);
      assert.match(refused.error, text);
    }
    await s3.close();
  });

  it("stops retrying when the 500 tokens are spent, and earns them back with successes", async () => {
    let up = false;
    const s3 = await fake(() => (up ? {} : { status: 500 }));
    const docs = await store(s3.url, []);
    for (let i = 0; i < 20; i++) await docs.get("a.txt");
    // 500 tokens at 14 a retry: 35 retries beside the 20 first attempts.
    assert.equal(s3.seen.length, 55);
    up = true;
    for (let i = 0; i < 14; i++) assert.ok((await docs.get("a.txt")).ok);
    up = false;
    const sofar = s3.seen.length;
    await docs.get("a.txt");
    assert.equal(s3.seen.length - sofar, 2);
    await s3.close();
  });

  it("signs again with AWS's time when its own clock is wrong", async () => {
    const real = Date.parse("2026-12-17T10:00:00Z");
    const clock = new FakeClock(real - 30 * 60_000);
    const dates: string[] = [];
    const s3 = await fake((r) => {
      const date = String(r.headers["x-amz-date"]);
      dates.push(date);
      const good = date.startsWith("20261217T10");
      return { status: good ? 200 : 403, headers: { date: new Date(real).toUTCString() }, body: good ? "" : xmlError("RequestTimeTooSkewed") };
    });
    const docs = await store(s3.url, [], { clock });
    assert.ok((await docs.get("a.txt")).ok);
    assert.ok((await docs.get("b.txt")).ok);
    assert.deepEqual(dates, ["20261217T093000Z", "20261217T100000Z", "20261217T100000Z"]);
    await s3.close();
  });
});

describe("the S3 endpoint and region (as s3.NewFromConfig of the AWS SDK for Go v2 resolves them)", () => {
  // The URLs are those that the Go SDK (service/s3 v1.114.10, config v1.33.18) requests.
  const region = { AWS_REGION: "eu-west-1" };
  const every = { AWS_ENDPOINT_URL: "http://all.test" };
  const own = { AWS_ENDPOINT_URL_S3: "http://s3.test" };
  const ignore = { AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: "true" };
  const aws = "https://acme.s3.eu-west-1.amazonaws.com/a/b.txt";
  const profile = "[default]\nregion = eu-west-1\nendpoint_url = http://profile.test\n";
  const services = "services = mine\n[services mine]\ns3 =\n  endpoint_url = http://profile-s3.test\n";

  interface Case {
    readonly name: string;
    readonly env: Record<string, string>;
    readonly config?: string;
    readonly option?: string;
    readonly bucket?: string;
    readonly want: string | RegExp;
  }
  const cases: readonly Case[] = [
    { name: "no endpoint", env: region, want: aws },
    { name: "China", env: { AWS_REGION: "cn-north-1" }, want: "https://acme.s3.cn-north-1.amazonaws.com.cn/a/b.txt" },
    { name: "AWS_DEFAULT_REGION", env: { AWS_DEFAULT_REGION: "eu-west-1" }, want: aws },
    { name: "AWS_ENDPOINT_URL", env: { ...region, ...every }, want: "http://acme.all.test/a/b.txt" },
    { name: "AWS_ENDPOINT_URL_S3 before AWS_ENDPOINT_URL", env: { ...region, ...every, ...own }, want: "http://acme.s3.test/a/b.txt" },
    { name: "the store's endpoint before both, by path", env: { ...region, ...every, ...own }, option: "http://opt.test:9000", want: "http://opt.test:9000/acme/a/b.txt" },
    { name: "ignored", env: { ...region, ...every, ...own, ...ignore }, want: aws },
    { name: "the store's endpoint is not ignored", env: { ...region, ...ignore }, option: "http://opt.test:9000", want: "http://opt.test:9000/acme/a/b.txt" },
    { name: "ignore is false", env: { ...region, ...every, AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: "FALSE" }, want: "http://acme.all.test/a/b.txt" },
    { name: "a port and a path", env: { ...region, AWS_ENDPOINT_URL: "http://all.test:9000/base/" }, want: "http://acme.all.test:9000/base/a/b.txt" },
    { name: "an IP address", env: { ...region, AWS_ENDPOINT_URL: "http://127.0.0.1:9000/x" }, want: "http://127.0.0.1:9000/x/acme/a/b.txt" },
    { name: "an IPv6 address", env: { ...region, AWS_ENDPOINT_URL: "http://[::1]:9000" }, want: "http://[::1]:9000/acme/a/b.txt" },
    { name: "a bucket with a dot, http", env: { ...region, ...every }, bucket: "acme.files", want: "http://acme.files.all.test/a/b.txt" },
    { name: "a bucket with a dot, https", env: { ...region, AWS_ENDPOINT_URL: "https://all.test:9000" }, bucket: "acme.files", want: "https://all.test:9000/acme.files/a/b.txt" },
    { name: "the profile", env: {}, config: profile, want: "http://acme.profile.test/a/b.txt" },
    { name: "the profile's service before the profile", env: {}, config: profile + services, want: "http://acme.profile-s3.test/a/b.txt" },
    { name: "AWS_ENDPOINT_URL hides the profile's service", env: every, config: profile + services, want: "http://acme.all.test/a/b.txt" },
    { name: "an empty AWS_ENDPOINT_URL hides it too", env: { AWS_ENDPOINT_URL: "" }, config: profile + services, want: "http://acme.profile.test/a/b.txt" },
    { name: "an empty AWS_ENDPOINT_URL_S3 shows it again", env: { ...every, AWS_ENDPOINT_URL_S3: "" }, config: profile + services, want: "http://acme.profile-s3.test/a/b.txt" },
    { name: "the profile ignores", env: own, config: `${profile}ignore_configured_endpoint_urls = true\n`, want: aws },
    { name: "the environment before the profile on ignoring", env: { ...own, AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: "false" }, config: `${profile}ignore_configured_endpoint_urls = true\n`, want: "http://acme.s3.test/a/b.txt" },

    { name: "no region", env: {}, want: /^AWS configuration: no region: set AWS_REGION/ },
    { name: "no region with the store's endpoint", env: {}, option: "http://opt.test", want: /^AWS configuration: no region/ },
    { name: "no region with AWS_ENDPOINT_URL_S3", env: own, want: /^AWS configuration: no region/ },
    { name: "a region that is none", env: { AWS_REGION: "eu west" }, want: /^AWS configuration: invalid region 'eu west'/ },
    { name: "ignore is yes", env: { ...region, ...every, AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: "yes" }, want: /AWS_IGNORE_CONFIGURED_ENDPOINT_URLS must be true or false/ },
    { name: "not a URL", env: { ...region, AWS_ENDPOINT_URL_S3: "nonsense" }, want: /^AWS configuration: AWS_ENDPOINT_URL_S3 is not an http or https URL/ },
    { name: "another scheme", env: { ...region, AWS_ENDPOINT_URL: "ftp://all.test" }, want: /AWS_ENDPOINT_URL is not an http or https URL/ },
    { name: "a query", env: { ...region, AWS_ENDPOINT_URL: "http://all.test/?a=b" }, want: /without a query/ },
  ];
  const keys = { accessKeyId: "test-id", secretAccessKey: "test-secret" };
  for (const c of cases) {
    it(c.name, async () => {
      const env = { ...c.env };
      if (c.config !== undefined) {
        env.AWS_CONFIG_FILE = path.join(dir, crypto.randomUUID());
        await writeFile(env.AWS_CONFIG_FILE, c.config);
      }
      // The same with credentials of the store's own and with those of the environment.
      for (const credentials of [keys, undefined]) {
        const urls: string[] = [];
        const made = await S3ObjectStore.create(
          "docs",
          c.bucket ?? "acme",
          {
            verifyAtStartup: false,
            fetchFn: fetchOf(async (input) => {
              urls.push(String(input));
              return new Response("x");
            }),
            ...(credentials !== undefined ? { credentials } : {}),
            ...(c.option !== undefined ? { endpoint: c.option } : {}),
          },
          memoryEnvironment({ AWS_ACCESS_KEY_ID: "test-id", AWS_SECRET_ACCESS_KEY: "test-secret", ...env }),
        );
        if (c.want instanceof RegExp) {
          assert.ok(!made.ok);
          assert.match(made.error, c.want);
          continue;
        }
        assert.ok(made.ok, JSON.stringify(made));
        assert.ok((await made.value.get("a/b.txt")).ok);
        const signed = await made.value.presignRead("a/b.txt", { expiresMs: 60_000, downloadAs: "" });
        assert.ok(signed.ok, JSON.stringify(signed));
        assert.deepEqual([...urls, signed.value.url.split("?")[0]], [c.want, c.want]);
      }
    });
  }
});

describe("AWS credentials (the default chain of the AWS SDK for Go v2)", () => {
  const start = Date.parse("2026-12-17T10:00:00Z");
  const iso = (ms: number): string => new Date(ms).toISOString();

  async function load(
    env: Record<string, string>,
    clock: FakeClock = new FakeClock(start),
    logger = memoryLogger(),
  ): Promise<AwsEnvironment> {
    const res = await tryLoad(env, clock, logger);
    assert.ok(res.ok, JSON.stringify(res));
    return res.value;
  }

  function tryLoad(env: Record<string, string>, clock = new FakeClock(start), logger = memoryLogger()) {
    return loadAwsEnvironment({
      env: memoryEnvironment(env.AWS_CONFIG_FILE === undefined ? { AWS_REGION: "eu-west-1", ...env } : env),
      nowMs: () => instantToMillis(clock.now()),
      logger,
      fetchFn: localFetch,
      retry: { sleep: async () => {} },
    });
  }

  async function file(name: string, content: string): Promise<string> {
    const at = path.join(dir, `${crypto.randomUUID()}-${name}`);
    await writeFile(at, content);
    return at;
  }

  const idOf = async (aws: AwsEnvironment): Promise<string> => {
    const res = await aws.credentials();
    return res.ok ? res.value.accessKeyId : `error: ${res.error}`;
  };

  const json = (id: string, expiresMs: number): string =>
    JSON.stringify({ Code: "Success", AccessKeyId: id, SecretAccessKey: `${id}-secret`, Token: `${id}-token`, Expiration: iso(expiresMs) });

  const stsAnswer = (id: string, expiresMs: number): string =>
    `<R><Credentials><AccessKeyId>${id}</AccessKeyId><SecretAccessKey>${id}-secret</SecretAccessKey>` +
    `<SessionToken>${id}-token</SessionToken><Expiration>${iso(expiresMs)}</Expiration></Credentials></R>`;

  it("reads the container endpoint with its token, keeps the answer and replaces it 5 minutes before its end", async () => {
    const clock = new FakeClock(start);
    const agent = await fake((_r, n) => ({ body: json(`id-${n}`, instantToMillis(clock.now()) + 60 * 60_000) }));
    const tokenFile = await file("token", "first-token");
    const aws = await load(
      {
        AWS_CONTAINER_CREDENTIALS_FULL_URI: `${agent.url}/v1/credentials`,
        AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: tokenFile,
        AWS_REGION: "eu-west-1",
      },
      clock,
    );
    assert.equal(aws.region, "eu-west-1");
    assert.deepEqual(await Promise.all([aws.credentials(), aws.credentials(), aws.credentials()]), Array(3).fill({
      ok: true,
      value: { accessKeyId: "id-1", secretAccessKey: "id-1-secret", sessionToken: "id-1-token" },
    }));
    clock.advanceMs(54 * 60_000);
    assert.equal(await idOf(aws), "id-1");
    await writeFile(tokenFile, "second-token");
    clock.advanceMs(2 * 60_000);
    assert.equal(await idOf(aws), "id-2");
    assert.deepEqual(agent.seen.map((r) => [r.path, r.headers.authorization]), [
      ["/v1/credentials", "first-token"],
      ["/v1/credentials", "second-token"],
    ]);
    await agent.close();
  });

  it("keeps credentials that are still good when they cannot be refreshed, and fails once they ended", async () => {
    const clock = new FakeClock(start);
    const logger = memoryLogger();
    let up = true;
    const agent = await fake(() =>
      up ? { body: json("id-1", start + 60 * 60_000) } : { status: 500, body: '{"code":"Down","message":"away"}' },
    );
    const aws = await load({ AWS_CONTAINER_CREDENTIALS_FULL_URI: agent.url }, clock, logger);
    assert.equal(await idOf(aws), "id-1");
    up = false;
    clock.advanceMs(57 * 60_000);
    assert.equal(await idOf(aws), "id-1");
    assert.equal(agent.seen.length, 4, "one call, then three attempts");
    assert.equal(await idOf(aws), "id-1");
    assert.equal(agent.seen.length, 4, "not asked again for a minute");
    assert.equal(logger.records.filter((r) => r.level === "warn").length, 1);
    assert.equal(JSON.stringify(logger.records).includes("id-1"), false);
    clock.advanceMs(4 * 60_000);
    assert.match(await idOf(aws), /the container's credential endpoint failed: status 500, Down, away/);
    await agent.close();
  });

  it("asks only this machine, ECS and EKS for container credentials over http", async () => {
    for (const [uri, good] of [
      ["http://169.254.170.23/v1/credentials", true],
      ["http://[fd00:ec2::23]/v1/credentials", true],
      ["https://agent.example/credentials", true],
      ["http://192.0.2.10/credentials", false],
      ["http://169.254.169.254/latest", false],
      ["ftp://127.0.0.1/x", false],
      ["nonsense", false],
    ] as const) {
      const res = await tryLoad({ AWS_CONTAINER_CREDENTIALS_FULL_URI: uri });
      assert.equal(res.ok, good, uri);
    }
    const token = await load({
      AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://127.0.0.1:1/",
      AWS_CONTAINER_AUTHORIZATION_TOKEN: "bad\r\nx-injected: 1",
    });
    assert.match(await idOf(token), /contains a line break/);
    const elsewhere = await tryLoad({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "@192.0.2.10/credentials" });
    assert.equal(elsewhere.ok, false);
  });

  it("exchanges a web identity token, read again each time, for the role's credentials", async () => {
    const clock = new FakeClock(start);
    const sts = await fake((_r, n) =>
      n === 1
        ? { status: 400, body: `<ErrorResponse>${xmlError("InvalidIdentityToken")}</ErrorResponse>` }
        : { body: stsAnswer(`role-${n}`, instantToMillis(clock.now()) + 60 * 60_000) },
    );
    const tokenFile = await file("jwt", "jwt-one");
    const aws = await load(
      {
        AWS_WEB_IDENTITY_TOKEN_FILE: tokenFile,
        AWS_ROLE_ARN: "arn:aws:iam::111122223333:role/acme",
        AWS_ROLE_SESSION_NAME: "orders",
        AWS_ENDPOINT_URL_STS: sts.url,
      },
      clock,
    );
    assert.equal(await idOf(aws), "role-2");
    await writeFile(tokenFile, "jwt-two");
    clock.advanceMs(56 * 60_000);
    assert.equal(await idOf(aws), "role-3");
    assert.deepEqual(
      sts.seen.map((r) => Object.fromEntries(new URLSearchParams(r.body))).at(-1),
      {
        Action: "AssumeRoleWithWebIdentity",
        RoleArn: "arn:aws:iam::111122223333:role/acme",
        RoleSessionName: "orders",
        WebIdentityToken: "jwt-two",
        Version: "2011-06-15",
      },
    );
    assert.equal(sts.seen.every((r) => r.headers.authorization === undefined), true);
    await sts.close();

    const refusing = await fake(() => ({ status: 403, body: `<ErrorResponse>${xmlError("AccessDenied")}</ErrorResponse>` }));
    const denied = await idOf(
      await load({ AWS_WEB_IDENTITY_TOKEN_FILE: tokenFile, AWS_ROLE_ARN: "arn:aws:iam::111122223333:role/acme", AWS_ENDPOINT_URL: refusing.url }),
    );
    assert.match(denied, /AssumeRoleWithWebIdentity for arn:.* failed: status 403, AccessDenied, m$/);
    assert.equal(denied.includes("jwt-two"), false);
    assert.equal(refusing.seen.length, 1);
    await refusing.close();
    assert.equal((await tryLoad({ AWS_WEB_IDENTITY_TOKEN_FILE: tokenFile })).ok, false);
  });

  it("reads the instance role through a version 2 session, and survives an outage of the service", async () => {
    const clock = new FakeClock(start);
    let up = true;
    let sessions = 0;
    const imds = await fake((r) => {
      if (!up) return { status: 500 };
      if (r.path === "/latest/api/token") {
        assert.equal(r.method, "PUT");
        assert.equal(r.headers["x-aws-ec2-metadata-token-ttl-seconds"], "21600");
        return { headers: { "x-aws-ec2-metadata-token-ttl-seconds": "21600" }, body: `session-${++sessions}` };
      }
      // The first session is refused once, as after a restart of the service.
      if (r.headers["x-aws-ec2-metadata-token"] !== "session-2") return { status: 401 };
      if (r.path === "/latest/meta-data/iam/security-credentials/") return { body: "acme-role" };
      assert.equal(r.path, "/latest/meta-data/iam/security-credentials/acme-role");
      return { body: json(`ec2-${imds.seen.length}`, instantToMillis(clock.now()) + 6 * 60 * 60_000) };
    });
    const aws = await load({ AWS_EC2_METADATA_SERVICE_ENDPOINT: imds.url }, clock);
    assert.equal(await idOf(aws), "ec2-5");
    clock.advanceMs(54 * 60_000);
    assert.equal(await idOf(aws), "ec2-5");
    clock.advanceMs(2 * 60_000);
    assert.equal(await idOf(aws), "ec2-7", "an hour at most, though they last six");
    up = false;
    clock.advanceMs(3 * 60 * 60_000);
    assert.equal(await idOf(aws), "ec2-7");
    up = true;
    clock.advanceMs(2 * 60_000);
    assert.notEqual(await idOf(aws), "ec2-7");
    await imds.close();

    const none = await idOf(await load({ AWS_EC2_METADATA_SERVICE_ENDPOINT: await refusingUrl() }));
    assert.match(none, /no AWS credentials found; the last source, the EC2 instance role, failed/);
    assert.match(await idOf(await load({ AWS_EC2_METADATA_DISABLED: "true" })), /no AWS credentials found/);
  });

  it("takes the sources in the SDK's order", async () => {
    const credentials = await file(
      "credentials",
      "[default]\naws_access_key_id = from-profile\naws_secret_access_key = s\n[other]\naws_access_key_id = from-other\naws_secret_access_key = s\n",
    );
    const agent = await fake(() => ({ body: json("from-container", start + 60 * 60_000) }));
    const sts = await fake(() => ({ body: stsAnswer("from-web-identity", start + 60 * 60_000) }));
    const everything = {
      AWS_ACCESS_KEY_ID: "from-env",
      AWS_SECRET_ACCESS_KEY: "s",
      AWS_WEB_IDENTITY_TOKEN_FILE: await file("jwt", "jwt"),
      AWS_ROLE_ARN: "arn:aws:iam::111122223333:role/acme",
      AWS_ENDPOINT_URL_STS: sts.url,
      AWS_SHARED_CREDENTIALS_FILE: credentials,
      AWS_PROFILE: "other",
      AWS_CONTAINER_CREDENTIALS_FULL_URI: agent.url,
    };
    const env: Record<string, string> = { ...everything };
    const got: string[] = [await idOf(await load(env))];
    for (const gone of ["AWS_SECRET_ACCESS_KEY", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_PROFILE", "AWS_SHARED_CREDENTIALS_FILE"]) {
      env[gone] = "";
      got.push(await idOf(await load(env)));
    }
    assert.deepEqual(got, ["from-env", "from-web-identity", "from-other", "from-profile", "from-container"]);
    await agent.close();
    await sts.close();
  });

  it("reads the shared profile: region, a role of another profile's keys, and what it cannot do is refused", async () => {
    const sts = await fake(() => ({ body: stsAnswer("assumed", start + 60 * 60_000) }));
    const config = await file(
      "config",
      [
        "# a comment",
        "[default]",
        "region = eu-central-1",
        "[ignored]",
        "region = xx",
        "[profile keys]",
        "region = eu-north-1 ; a comment",
        "s3 =",
        "  max_concurrent_requests = 20",
        "max_attempts = 4",
        "[profile role]",
        "role_arn = arn:aws:iam::111122223333:role/acme",
        "source_profile = keys",
        "role_session_name = orders",
        "external_id = ext-1",
        "duration_seconds = 1800",
        "[profile sso]",
        "sso_session = acme",
        "[profile process]",
        "credential_process = /bin/false",
        "[profile mfa]",
        "role_arn = arn:aws:iam::111122223333:role/acme",
        "source_profile = keys",
        "mfa_serial = arn:aws:iam::111122223333:mfa/ann",
        "[profile loop]",
        "role_arn = arn:aws:iam::111122223333:role/acme",
        "source_profile = loop",
        "[profile half]",
        "aws_access_key_id = only-the-id",
      ].join("\n"),
    );
    const credentials = await file("credentials", "[keys]\naws_access_key_id = base-id\naws_secret_access_key = \"base-secret\"\n");
    const files = { AWS_CONFIG_FILE: config, AWS_SHARED_CREDENTIALS_FILE: credentials, AWS_ENDPOINT_URL_STS: sts.url };

    const keys = await load({ ...files, AWS_PROFILE: "keys" });
    assert.deepEqual(await keys.credentials(), { ok: true, value: { accessKeyId: "base-id", secretAccessKey: "base-secret" } });
    assert.deepEqual([keys.region, keys.retry.maxAttempts], ["eu-north-1", 4]);

    const role = await load({ ...files, AWS_PROFILE: "role", AWS_REGION: "eu-west-1" });
    assert.equal(await idOf(role), "assumed");
    const [asked] = sts.seen;
    assert.ok(asked);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(asked.body)), {
      Action: "AssumeRole",
      RoleArn: "arn:aws:iam::111122223333:role/acme",
      RoleSessionName: "orders",
      DurationSeconds: "1800",
      ExternalId: "ext-1",
      Version: "2011-06-15",
    });
    assert.match(String(asked.headers.authorization), /Credential=base-id\/20261217\/eu-west-1\/sts\/aws4_request/);
    await sts.close();

    for (const [profile, text] of [
      ["sso", /profile sso uses 'sso_session', which is not supported here/],
      ["process", /profile process uses 'credential_process', which is not supported here/],
      ["mfa", /profile mfa uses 'mfa_serial'/],
      ["loop", /profile loop is its own source_profile/],
      ["half", /partial credentials found for profile half/],
      ["ignored", /failed to get shared config profile, ignored/],
    ] as const) {
      const res = await tryLoad({ ...files, AWS_PROFILE: profile, AWS_REGION: "eu-west-1" });
      assert.ok(!res.ok, profile);
      assert.match(res.error, text);
    }
  });

  it("gives a store the role's credentials, and start-up names a configuration that cannot work", async () => {
    const region = "eu-west-1";
    const seen: (string | undefined)[] = [];
    const s3 = await fake((r) => {
      const url = new URL(r.path, s3.url);
      const headers = Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k, String(v)]));
      seen.push(
        verifyHeaderSigV4Request({
          method: r.method,
          url,
          headers,
          payloadHash: sha256Hex(r.body),
          region,
          credentials: { accessKeyId: "task", secretAccessKey: "task-secret" },
        }) ?? headers["x-amz-security-token"],
      );
      return {};
    });
    const agent = await fake(() => ({ body: json("task", start + 60 * 60_000) }));
    const opts = { endpoint: s3.url, fetchFn: localFetch, clock: new FakeClock(start) };
    const made = await S3ObjectStore.create(
      "docs",
      "acme-bucket",
      opts,
      memoryEnvironment({ AWS_REGION: region, AWS_CONTAINER_CREDENTIALS_FULL_URI: agent.url }),
    );
    assert.ok(made.ok, JSON.stringify(made));
    assert.ok((await made.value.put("a.txt", Buffer.from("x"))).ok);
    assert.deepEqual(seen, ["task-token", "task-token"]);
    assert.equal(agent.seen.length, 1);
    await s3.close();
    await agent.close();

    const bad = await S3ObjectStore.create("docs", "acme-bucket", opts, memoryEnvironment({ AWS_PROFILE: "absent" }));
    assert.deepEqual(bad, { ok: false, error: "AWS configuration: failed to get shared config profile, absent" });
  });
});
