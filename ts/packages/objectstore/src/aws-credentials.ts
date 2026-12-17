import { lookup } from "node:dns/promises";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import {
  err,
  instantFromMillis,
  ok,
  type EnvironmentPort,
  type Logger,
  type Result,
} from "@seroni/core";
import { tlsFetch } from "@seroni/httpclient";
import { loadAwsProfiles, type AwsProfile, type AwsProfiles } from "./aws-profile.ts";
import { AwsRetryer, networkFailure, type AwsFailure, type AwsRetryOptions } from "./aws-retry.ts";
import { sha256Hex, signS3Request, type AwsCredentials, type AwsCredentialsProvider } from "./sigv4.ts";

const MINUTE_MS = 60_000;
/** Temporary credentials are replaced this long before they end. */
const REFRESH_BEFORE_MS = 5 * MINUTE_MS;
const ECS_ENDPOINT = "http://169.254.170.2";
const IMDS_IPV4 = "http://169.254.169.254";
const IMDS_IPV6 = "http://[fd00:ec2::254]";
/** The container agents of ECS and EKS; over plain http nothing else but this machine is asked. */
const CONTAINER_HOSTS: ReadonlySet<string> = new Set(["169.254.170.2", "169.254.170.23", "fd00:ec2::23"]);
const MAX_ANSWER_BYTES = 256 * 1024;

export interface AwsEnvironmentOptions {
  readonly env: EnvironmentPort;
  /** Epoch milliseconds of the application's clock. */
  readonly nowMs: () => number;
  readonly region?: string;
  /** Used in place of the credentials that the environment or a profile would give. */
  readonly credentials?: AwsCredentialsProvider;
  readonly logger?: Logger;
  readonly fetchFn?: typeof fetch;
  readonly retry?: AwsRetryOptions;
}

/** What the default configuration of the AWS SDK gives a store. */
export interface AwsEnvironment {
  readonly region: string;
  /** S3's endpoint where one is configured (`AWS_ENDPOINT_URL_S3`, `AWS_ENDPOINT_URL`, the profile). */
  readonly endpoint?: URL;
  readonly credentials: AwsCredentialsProvider;
  readonly retry: AwsRetryOptions;
  /** The caller's own, or one that trusts `AWS_CA_BUNDLE`; without either the global `fetch`. */
  readonly fetchFn?: typeof fetch;
}

interface Temporary {
  readonly credentials: AwsCredentials;
  /** Epoch ms; missing when the credentials do not end. */
  readonly expiresMs?: number;
}

type Load = () => Promise<Result<Temporary, string>>;

/** `amazonaws.com`, or the name of the China partition. */
export function awsDomain(region: string): string {
  return region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com";
}

/**
 * The region, credentials and retry settings found as the AWS SDK for Go finds them
 * (`config.LoadDefaultConfig`): the environment variables; a web identity token (EKS); the shared
 * profile; the container's credential endpoint (ECS, EKS Pod Identity); the EC2 instance's role.
 * The first source that is configured is the one used: a failure in it does not try the next.
 */
export async function loadAwsEnvironment(
  opts: AwsEnvironmentOptions,
): Promise<Result<AwsEnvironment, string>> {
  const { env } = opts;
  const loaded = await loadAwsProfiles(env);
  if (!loaded.ok) return loaded;
  const { selected } = loaded.value;

  for (const name of ["AWS_USE_FIPS_ENDPOINT", "AWS_USE_DUALSTACK_ENDPOINT"]) {
    const wanted = wantsEndpointVariant(env, selected, name);
    if (!wanted.ok) return wanted;
  }
  const fetchFn = await awsFetch(opts, selected);
  if (!fetchFn.ok) return fetchFn;

  const ignored = ignoresConfiguredEndpoints(env, selected);
  if (!ignored.ok) return ignored;
  const endpoint = (service: string): Result<URL | undefined, string> =>
    ignored.value ? ok(undefined) : configuredEndpoint(env, loaded.value, service);
  const s3Endpoint = endpoint("s3");
  if (!s3Endpoint.ok) return s3Endpoint;
  const stsEndpoint = endpoint("sts");
  if (!stsEndpoint.ok) return stsEndpoint;

  const mode = (env.get("AWS_RETRY_MODE") || selected.get("retry_mode") || "standard").toLowerCase();
  if (mode !== "standard") return err(`retry mode '${mode}' is not supported; only 'standard' is`);
  const attempts = env.get("AWS_MAX_ATTEMPTS") || selected.get("max_attempts") || "0";
  if (!/^[+-]?\d+$/.test(attempts)) return err(`AWS_MAX_ATTEMPTS must be a whole number, was '${attempts}'`);
  const retry: AwsRetryOptions = {
    ...(Number(attempts) !== 0 ? { maxAttempts: Number(attempts) } : {}),
    ...opts.retry,
  };
  const region =
    opts.region?.trim() ||
    env.get("AWS_REGION")?.trim() ||
    env.get("AWS_DEFAULT_REGION")?.trim() ||
    selected.get("region") ||
    "";
  // The SDK needs one for the signature, with a custom endpoint too.
  if (region === "") {
    return err("no region: set AWS_REGION, the region of the AWS profile or the store's region option");
  }
  if (!region.split(".").every((label) => /^[a-z0-9][a-z0-9-]{0,62}$/i.test(label))) {
    return err(`invalid region '${region}'`);
  }

  const credentials =
    opts.credentials !== undefined
      ? ok(opts.credentials)
      : await new Sources(
          { ...opts, ...(fetchFn.value !== undefined ? { fetchFn: fetchFn.value } : {}) },
          region,
          retry,
          stsEndpoint.value,
        ).resolve(loaded.value);
  if (!credentials.ok) return credentials;
  return ok({
    region,
    ...(s3Endpoint.value !== undefined ? { endpoint: s3Endpoint.value } : {}),
    credentials: credentials.value,
    retry,
    ...(fetchFn.value !== undefined ? { fetchFn: fetchFn.value } : {}),
  });
}

/** Refuses the FIPS and dual-stack endpoints, which the store does not have, rather than use the usual ones. */
function wantsEndpointVariant(env: EnvironmentPort, profile: AwsProfile, name: string): Result<void, string> {
  const unsupported = (from: string): Result<never, string> =>
    err(`${from} is true, which is not supported here: the store would use the usual endpoint`);
  const fromEnv = env.get(name)?.toLowerCase();
  if (fromEnv) {
    if (fromEnv === "true") return unsupported(name);
    return fromEnv === "false" ? ok(undefined) : err(`${name} must be true or false, was '${fromEnv}'`);
  }
  const key = name.slice("AWS_".length).toLowerCase();
  return profile.get(key)?.toLowerCase() === "true" ? unsupported(`${key} of the AWS profile`) : ok(undefined);
}

/** As in the SDK, the certificates of `AWS_CA_BUNDLE` are trusted in place of the runtime's roots. */
async function awsFetch(
  opts: AwsEnvironmentOptions,
  profile: AwsProfile,
): Promise<Result<typeof fetch | undefined, string>> {
  const fromEnv = opts.env.get("AWS_CA_BUNDLE");
  const file = fromEnv || profile.get("ca_bundle");
  if (!file) return ok(opts.fetchFn);
  const name = fromEnv ? "AWS_CA_BUNDLE" : "ca_bundle of the AWS profile";
  if (opts.fetchFn !== undefined) return err(`${name} cannot be used by a store that was given its own fetchFn`);
  let ca: string;
  try {
    ca = await readFile(file, "utf8");
  } catch (e: unknown) {
    return err(`cannot read ${name}, ${file}: ${errorCode(e)}`);
  }
  const made = tlsFetch({ ca });
  return made.ok ? made : err(`${name}, ${file}: ${made.error}`);
}

function ignoresConfiguredEndpoints(env: EnvironmentPort, profile: AwsProfile): Result<boolean, string> {
  const name = "AWS_IGNORE_CONFIGURED_ENDPOINT_URLS";
  const fromEnv = env.get(name)?.toLowerCase();
  if (!fromEnv) return ok(profile.get("ignore_configured_endpoint_urls")?.toLowerCase() === "true");
  if (fromEnv !== "true" && fromEnv !== "false") return err(`${name} must be true or false, was '${fromEnv}'`);
  return ok(fromEnv === "true");
}

/**
 * The service's own variable, then the profile's setting for the service, then those for every
 * service. As in the SDK, `AWS_ENDPOINT_URL` (even empty) hides the profile's setting for the
 * service, unless the service's variable is there as well.
 */
function configuredEndpoint(
  env: EnvironmentPort,
  profiles: AwsProfiles,
  service: string,
): Result<URL | undefined, string> {
  const everyService = "AWS_ENDPOINT_URL";
  const ownName = `${everyService}_${service.toUpperCase()}`;
  const own = env.get(ownName);
  const hidden = env.get(everyService) !== undefined && own === undefined;
  const candidates: readonly (readonly [string, string | undefined])[] = [
    [ownName, own],
    [`endpoint_url of ${service} in the AWS profile`, hidden ? undefined : profiles.serviceEndpoint(service)],
    [everyService, env.get(everyService)],
    ["endpoint_url of the AWS profile", profiles.selected.get("endpoint_url")],
  ];
  for (const [name, value] of candidates) {
    if (!value) continue;
    const url = parseEndpoint(value);
    return url !== undefined ? ok(url) : err(`${name} is not an http or https URL without a query`);
  }
  return ok(undefined);
}

/** An endpoint as the SDK takes it, or undefined. */
export function parseEndpoint(text: string): URL | undefined {
  if (!/^https?:\/\//i.test(text) || /[?#]/.test(text)) return undefined;
  try {
    return new URL(text);
  } catch {
    return undefined;
  }
}

/** Keeps temporary credentials, and replaces them before they end with one call for all callers. */
function cached(
  load: Load,
  opts: { readonly nowMs: () => number; readonly logger?: Logger; readonly outliveFailures?: boolean },
): AwsCredentialsProvider {
  let current: { value: Temporary; refreshAtMs: number } | undefined;
  let loading: Promise<Result<AwsCredentials, string>> | undefined;

  const refresh = async (): Promise<Result<AwsCredentials, string>> => {
    const res = await load();
    const now = opts.nowMs();
    if (res.ok) {
      const expires = res.value.expiresMs ?? Number.POSITIVE_INFINITY;
      // Credentials shorter than the margin are used for half of their life, not fetched every time.
      const refreshAtMs = Math.max(expires - REFRESH_BEFORE_MS, now + (expires - now) / 2);
      current = { value: res.value, refreshAtMs };
      return ok(res.value.credentials);
    }
    const left = (current?.value.expiresMs ?? 0) - now;
    if (current === undefined || (left <= 0 && opts.outliveFailures !== true)) return res;
    opts.logger?.warn("AWS credentials could not be refreshed; the current ones stay in use", {
      module: "object-stores",
      error: res.error,
    });
    current.refreshAtMs = now + (left > MINUTE_MS || left <= 0 ? MINUTE_MS : left);
    return ok(current.value.credentials);
  };

  return async () => {
    if (current !== undefined && opts.nowMs() < current.refreshAtMs) return ok(current.value.credentials);
    loading ??= refresh().finally(() => {
      loading = undefined;
    });
    return loading;
  };
}

class Sources {
  readonly #opts: AwsEnvironmentOptions;
  readonly #region: string;
  readonly #retry: AwsRetryOptions;
  readonly #stsEndpoint: URL | undefined;

  constructor(
    opts: AwsEnvironmentOptions,
    region: string,
    retry: AwsRetryOptions,
    stsEndpoint: URL | undefined,
  ) {
    this.#stsEndpoint = stsEndpoint;
    this.#opts = opts;
    this.#region = region;
    this.#retry = retry;
  }

  async resolve(profiles: AwsProfiles): Promise<Result<AwsCredentialsProvider, string>> {
    const { env } = this.#opts;
    const fixed = this.#environmentKeys();
    if (fixed !== undefined) return ok(() => ok(fixed));
    const tokenFile = env.get("AWS_WEB_IDENTITY_TOKEN_FILE");
    if (tokenFile) {
      return this.#webIdentity(tokenFile, env.get("AWS_ROLE_ARN"), env.get("AWS_ROLE_SESSION_NAME"));
    }
    return this.#fromProfile(profiles, profiles.name, profiles.selected, new Set());
  }

  #environmentKeys(): AwsCredentials | undefined {
    const { env } = this.#opts;
    const accessKeyId = (env.get("AWS_ACCESS_KEY_ID") || env.get("AWS_ACCESS_KEY"))?.trim();
    const secretAccessKey = (env.get("AWS_SECRET_ACCESS_KEY") || env.get("AWS_SECRET_KEY"))?.trim();
    if (!accessKeyId || !secretAccessKey) return undefined;
    const sessionToken = env.get("AWS_SESSION_TOKEN")?.trim();
    return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
  }

  async #fromProfile(
    profiles: AwsProfiles,
    name: string,
    profile: AwsProfile,
    seen: Set<string>,
  ): Promise<Result<AwsCredentialsProvider, string>> {
    const roleArn = profile.get("role_arn");
    const sourceName = profile.get("source_profile");
    const credentialSource = profile.get("credential_source");
    const tokenFile = profile.get("web_identity_token_file");
    if ([sourceName, credentialSource, tokenFile].filter((v) => v).length > 1) {
      return err(`profile ${name} may give only one of source_profile, credential_source and web_identity_token_file`);
    }
    for (const [key, value] of Object.entries({ source_profile: sourceName, credential_source: credentialSource, web_identity_token_file: tokenFile })) {
      if (value && !roleArn) return err(`credential type ${key} requires role_arn, profile ${name}`);
    }

    const keys = profileKeys(profile);
    // A profile may name itself as its source: then its own keys are meant.
    if (seen.has(name)) {
      return keys !== undefined ? ok(() => ok(keys)) : err(`profile ${name} is its own source_profile`);
    }
    const isSource = seen.size > 0;
    seen.add(name);
    if (sourceName && !(isSource && keys !== undefined)) {
      const source = profiles.get(sourceName);
      if (!source.ok) return err(`failed to load assume role ${roleArn}, of profile ${sourceName}, ${source.error}`);
      const base = await this.#fromProfile(profiles, sourceName, source.value, seen);
      return base.ok ? this.#assumeRole(base.value, name, profile) : base;
    }
    if (keys !== undefined) {
      const base: AwsCredentialsProvider = () => ok(keys);
      return roleArn ? this.#assumeRole(base, name, profile) : ok(base);
    }
    if (credentialSource) {
      const base = await this.#named(credentialSource);
      return base.ok ? this.#assumeRole(base.value, name, profile) : base;
    }
    if (tokenFile) return this.#webIdentity(tokenFile, roleArn, profile.get("role_session_name"));
    // What this port does not have is refused: the next source could be another account's role.
    for (const key of ["sso_session", "sso_start_url", "sso_account_id", "login_session", "credential_process"]) {
      if (profile.get(key)) return err(`profile ${name} uses '${key}', which is not supported here`);
    }
    const base = (await this.#container()) ?? this.#instance();
    return base.ok && roleArn ? this.#assumeRole(base.value, name, profile) : base;
  }

  async #named(source: string): Promise<Result<AwsCredentialsProvider, string>> {
    switch (source) {
      case "Ec2InstanceMetadata":
        return this.#instance();
      case "Environment": {
        const keys = this.#environmentKeys();
        return keys !== undefined ? ok(() => ok(keys)) : err("credential_source is Environment, but no keys are set there");
      }
      case "EcsContainer":
        return (
          (await this.#container()) ??
          err("credential_source is EcsContainer, but neither AWS_CONTAINER_CREDENTIALS_RELATIVE_URI nor AWS_CONTAINER_CREDENTIALS_FULL_URI is set")
        );
      default:
        return err("credential_source must be EcsContainer, Ec2InstanceMetadata or Environment");
    }
  }

  #cache(load: Load, outliveFailures = false): AwsCredentialsProvider {
    const { nowMs, logger } = this.#opts;
    return cached(load, { nowMs, outliveFailures, ...(logger !== undefined ? { logger } : {}) });
  }

  // ---- STS ----

  #webIdentity(
    tokenFile: string,
    roleArn: string | undefined,
    sessionName: string | undefined,
  ): Result<AwsCredentialsProvider, string> {
    if (!roleArn) return err("role ARN is not set");
    return ok(
      this.#cache(async () => {
        let token: string;
        try {
          token = await readFile(tokenFile, "utf8"); // read each time: the platform replaces it
        } catch (e: unknown) {
          return err(`cannot read the web identity token file ${tokenFile}: ${errorCode(e)}`);
        }
        return this.#sts(
          {
            Action: "AssumeRoleWithWebIdentity",
            RoleArn: roleArn,
            RoleSessionName: sessionName || `seroni-${this.#opts.nowMs()}`,
            WebIdentityToken: token,
          },
          undefined,
        );
      }),
    );
  }

  #assumeRole(
    base: AwsCredentialsProvider,
    name: string,
    profile: AwsProfile,
  ): Result<AwsCredentialsProvider, string> {
    if (profile.get("mfa_serial")) return err(`profile ${name} uses 'mfa_serial', which a service cannot answer`);
    const duration = Number(profile.get("duration_seconds") ?? 0);
    const externalId = profile.get("external_id");
    return ok(
      this.#cache(async () => {
        const credentials = await base();
        if (!credentials.ok) return credentials;
        return this.#sts(
          {
            Action: "AssumeRole",
            RoleArn: profile.get("role_arn")!,
            RoleSessionName: profile.get("role_session_name") || `seroni-${this.#opts.nowMs()}`,
            DurationSeconds: String(duration > 900 ? Math.trunc(duration) : 900),
            ...(externalId ? { ExternalId: externalId } : {}),
          },
          credentials.value,
        );
      }),
    );
  }

  async #sts(
    form: Readonly<Record<string, string>>,
    signWith: AwsCredentials | undefined,
  ): Promise<Result<Temporary, string>> {
    const url = this.#stsEndpoint ?? new URL(`https://sts.${this.#region}.${awsDomain(this.#region)}/`);
    const body = new URLSearchParams({ ...form, Version: "2011-06-15" }).toString();
    const answer = await new AwsRetryer(this.#retry).run(async () => {
      const headers = { "content-type": "application/x-www-form-urlencoded; charset=utf-8" };
      const signed =
        signWith === undefined
          ? { url: url.toString(), headers }
          : signS3Request({
              method: "POST",
              url,
              headers,
              payloadHash: sha256Hex(body),
              region: this.#region,
              credentials: signWith,
              now: instantFromMillis(this.#opts.nowMs()),
              service: "sts",
            });
      const res = await this.#ask(signed.url, { method: "POST", headers: signed.headers, body }, 10_000);
      if (!res.ok || res.value.ok) return res;
      const code = xmlText(res.value.text, "Code");
      return err(answerFailure(res.value, code, xmlText(res.value.text, "Message"), code === "InvalidIdentityToken"));
    });
    if (!answer.ok) return err(`${form["Action"]} for ${form["RoleArn"]} failed: ${answer.error.message}`);
    const { text } = answer.value;
    return temporary(form["Action"]!, {
      AccessKeyId: xmlText(text, "AccessKeyId"),
      SecretAccessKey: xmlText(text, "SecretAccessKey"),
      Token: xmlText(text, "SessionToken"),
      Expiration: xmlText(text, "Expiration"),
    });
  }

  // ---- the container's endpoint (ECS task role, EKS Pod Identity) ----

  async #container(): Promise<Result<AwsCredentialsProvider, string> | undefined> {
    const { env } = this.#opts;
    const relative = env.get("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI");
    const full = env.get("AWS_CONTAINER_CREDENTIALS_FULL_URI");
    if (!relative && !full) return undefined;
    let url: URL;
    try {
      url = new URL(relative ? `${ECS_ENDPOINT}${relative}` : full!);
    } catch {
      return err("AWS_CONTAINER_CREDENTIALS_FULL_URI is not a valid URL");
    }
    if (relative ? url.origin !== ECS_ENDPOINT : !(await isContainerEndpoint(url))) {
      return err(`invalid container credentials host '${url.hostname}': over http only loopback, ECS and EKS hosts are allowed`);
    }
    return ok(
      this.#cache(async () => {
        const token = await this.#containerToken();
        if (!token.ok) return token;
        const headers: Record<string, string> = token.value !== "" ? { authorization: token.value } : {};
        const answer = await new AwsRetryer(this.#retry).run(async () => {
          const res = await this.#ask(url.toString(), { method: "GET", headers }, 5_000);
          if (!res.ok || res.value.ok) return res;
          const body = jsonObject(res.value.text);
          return err(answerFailure(res.value, textOf(body?.["code"]), textOf(body?.["message"])));
        });
        if (!answer.ok) return err(`the container's credential endpoint failed: ${answer.error.message}`);
        return temporary("the container's credential endpoint", jsonObject(answer.value.text));
      }),
    );
  }

  async #containerToken(): Promise<Result<string, string>> {
    const { env } = this.#opts;
    let token = env.get("AWS_CONTAINER_AUTHORIZATION_TOKEN") ?? "";
    const file = env.get("AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE");
    if (file) {
      try {
        token = await readFile(file, "utf8");
      } catch (e: unknown) {
        return err(`cannot read the container authorization token file ${file}: ${errorCode(e)}`);
      }
    }
    return /[\r\n]/.test(token) ? err("the container authorization token contains a line break") : ok(token);
  }

  // ---- the EC2 instance's role (instance metadata service version 2) ----

  #instance(): Result<AwsCredentialsProvider, string> {
    const { env, nowMs } = this.#opts;
    if (env.get("AWS_EC2_METADATA_DISABLED")?.toLowerCase() === "true") {
      return ok(() =>
        err("no AWS credentials found: not in the environment, a profile or a container, and AWS_EC2_METADATA_DISABLED is true"),
      );
    }
    const ipv6 = env.get("AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE")?.toLowerCase() === "ipv6";
    const endpoint = (env.get("AWS_EC2_METADATA_SERVICE_ENDPOINT") || (ipv6 ? IMDS_IPV6 : IMDS_IPV4)).replace(/\/+$/, "");
    let token: { value: string; endsMs: number } | undefined;

    const retryer = new AwsRetryer({ ...this.#retry, maxBackoffMs: 1000 });
    const read = (path: string): Promise<Result<string, AwsFailure>> =>
      retryer.run(async () => {
        if (token === undefined || nowMs() >= token.endsMs) {
          const asked = nowMs();
          const res = await this.#ask(
            `${endpoint}/latest/api/token`,
            { method: "PUT", headers: { "x-aws-ec2-metadata-token-ttl-seconds": "21600" } },
            1_000,
          );
          if (!res.ok) return res;
          if (!res.value.ok) return err(answerFailure(res.value, undefined, "no session token"));
          const ttl = Number(res.value.header("x-aws-ec2-metadata-token-ttl-seconds") ?? 0);
          token = { value: res.value.text, endsMs: asked + ttl * 1000 };
        }
        const res = await this.#ask(
          `${endpoint}/latest/meta-data/iam/security-credentials/${path}`,
          { method: "GET", headers: { "x-aws-ec2-metadata-token": token.value } },
          1_000,
        );
        if (!res.ok) return res;
        if (res.value.ok) return ok(res.value.text);
        const expired = res.value.status === 401;
        if (expired) token = undefined;
        return err(answerFailure(res.value, undefined, undefined, expired));
      });

    const load: Load = async () => {
      const roles = await read("");
      if (!roles.ok) return err(`no AWS credentials found; the last source, the EC2 instance role, failed: ${roles.error.message}`);
      const role = roles.value.split("\n")[0]!.trim();
      if (role === "") return err("the EC2 instance has no role");
      const answer = await read(encodeURIComponent(role));
      if (!answer.ok) return err(`the credentials of the EC2 instance role failed: ${answer.error.message}`);
      const body = jsonObject(answer.value);
      const code = textOf(body?.["Code"]) ?? "";
      if (code.toLowerCase() !== "success") return err(`the credentials of the EC2 instance role failed: ${code || "no valid answer"}`);
      const got = temporary("the EC2 instance role", body);
      if (!got.ok) return got;
      // As in the SDK: an hour at most, so that a changed role is seen.
      const anHour = nowMs() + 60 * MINUTE_MS;
      return ok({ ...got.value, expiresMs: Math.min(got.value.expiresMs ?? anHour, anHour) });
    };
    // The service repeats credentials that have ended while it cannot get new ones, and S3 may
    // still take them, so a failure there is survived past their end (as in the SDK).
    return ok(this.#cache(load, true));
  }

  async #ask(url: string, init: RequestInit, timeoutMs: number): Promise<Result<Answer, AwsFailure>> {
    const fetchFn = this.#opts.fetchFn ?? fetch;
    try {
      const res = await fetchFn(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
      const text = await limitedText(res);
      if (text === undefined) return err({ message: "the answer is too large", retry: false });
      return ok({ ok: res.ok, status: res.status, text, header: (name) => res.headers.get(name) ?? undefined });
    } catch (e: unknown) {
      return err(networkFailure(e));
    }
  }
}

interface Answer {
  readonly ok: boolean;
  readonly status: number;
  readonly text: string;
  header(name: string): string | undefined;
}

function answerFailure(answer: Answer, code?: string, message?: string, retry = false): AwsFailure {
  const retryAfter = answer.header("x-amz-retry-after");
  return {
    status: answer.status,
    message: [`status ${answer.status}`, code, message].filter((part) => part !== undefined && part !== "").join(", "),
    ...(code !== undefined ? { code } : {}),
    ...(retryAfter !== undefined ? { retryAfter } : {}),
    ...(retry ? { retry } : {}),
  };
}

/** The credentials of an answer. A problem names the missing field and never quotes the answer. */
function temporary(from: string, body: Readonly<Record<string, unknown>> | undefined): Result<Temporary, string> {
  const accessKeyId = textOf(body?.["AccessKeyId"]);
  const secretAccessKey = textOf(body?.["SecretAccessKey"]);
  if (!accessKeyId || !secretAccessKey) return err(`${from} answered without credentials`);
  const sessionToken = textOf(body?.["Token"]);
  const expiration = textOf(body?.["Expiration"]);
  const expiresMs = expiration === undefined ? undefined : Date.parse(expiration);
  if (Number.isNaN(expiresMs)) return err(`${from} answered with an unreadable expiry time`);
  return ok({
    credentials: { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) },
    ...(expiresMs !== undefined ? { expiresMs } : {}),
  });
}

function profileKeys(profile: AwsProfile): AwsCredentials | undefined {
  const accessKeyId = profile.get("aws_access_key_id");
  const secretAccessKey = profile.get("aws_secret_access_key");
  if (!accessKeyId || !secretAccessKey) return undefined;
  const sessionToken = profile.get("aws_session_token");
  return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
}

async function isContainerEndpoint(url: URL): Promise<boolean> {
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  if (isIP(host) !== 0) return isAllowedAddress(host);
  try {
    const addresses = await lookup(host, { all: true });
    return addresses.length > 0 && addresses.every((a) => isAllowedAddress(a.address));
  } catch {
    return false;
  }
}

function isAllowedAddress(ip: string): boolean {
  return CONTAINER_HOSTS.has(ip) || ip === "::1" || (isIP(ip) === 4 && ip.startsWith("127."));
}

async function limitedText(res: Response): Promise<string | undefined> {
  if (res.body === null) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    total += value.byteLength;
    if (total > MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
}

function jsonObject(text: string): Readonly<Record<string, unknown>> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function xmlText(xml: string, tag: string): string | undefined {
  const found = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1];
  return found
    ?.trim()
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function errorCode(e: unknown): string {
  return (e as { code?: string })?.code ?? "unreadable";
}
