import { X509Certificate } from "node:crypto";
import { Agent, request } from "node:https";
import { Readable, pipeline } from "node:stream";
import { createSecureContext } from "node:tls";
import { constants, createGunzip, createInflate } from "node:zlib";
import { err, ok, type Result } from "@seroni/core";

/**
 * The TLS configuration of outgoing calls. Without one the runtime's own roots are trusted. The
 * host name is always verified.
 */
export interface TlsOptions {
  /** PEM certificates of the authorities to trust, **in place of** the runtime's roots. */
  readonly ca?: string;
  /** Shown to a service that asks for one (mutual TLS). */
  readonly clientCertificate?: {
    /** PEM, followed by its intermediate certificates when there are any. */
    readonly certificate: string;
    /** PEM, not encrypted. */
    readonly privateKey: string;
  };
}

interface Pem {
  readonly ca?: readonly string[];
  readonly cert?: string;
  readonly key?: string;
}

/** Idle connections are closed after this, before most servers close theirs (as Node's fetch does). */
const IDLE_MS = 4_000;
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Checked here because Node trusts nothing, and says nothing, for a `ca` that it cannot read. */
function checked(tls: TlsOptions): Result<Pem, string> {
  let ca: readonly string[] | undefined;
  if (tls.ca !== undefined) {
    ca = (tls.ca.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? []).filter(isCertificate);
    if (ca.length === 0) return err("the certificate authorities hold no PEM certificate");
  }
  const client = tls.clientCertificate;
  if (client !== undefined) {
    try {
      new X509Certificate(client.certificate);
      createSecureContext({ cert: client.certificate, key: client.privateKey });
    } catch {
      return err("the client certificate and its private key must be PEM, belong together, and the key be unencrypted");
    }
  }
  return ok({
    ...(ca !== undefined ? { ca } : {}),
    ...(client !== undefined ? { cert: client.certificate, key: client.privateKey } : {}),
  });
}

function isCertificate(pem: string): boolean {
  try {
    new X509Certificate(pem);
    return true;
  } catch {
    return false;
  }
}

/**
 * A `fetch` with this TLS configuration, on Bun and on Node. It takes a URL and a body of text or
 * bytes, and never follows a redirect. Fails for certificates that cannot be used; the message
 * quotes none of them.
 */
export function tlsFetch(tls: TlsOptions): Result<typeof fetch, string> {
  const pem = checked(tls);
  if (!pem.ok) return pem;
  if (process.versions["bun"] !== undefined) {
    return ok(((input: string | URL, init: RequestInit = {}) =>
      fetch(input, {
        ...init,
        redirect: init.redirect === "error" ? "error" : "manual",
        tls: pem.value,
      } as RequestInit)) as typeof fetch);
  }
  // Node's fetch has no such option without the undici package.
  const { ca, ...client } = pem.value;
  const agent = new Agent({
    keepAlive: true,
    timeout: IDLE_MS,
    ...client,
    ...(ca !== undefined ? { ca: [...ca] } : {}),
  });
  return ok(((input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input);
    return url.protocol === "https:"
      ? httpsFetch(agent, url, init)
      : fetch(url, { ...init, redirect: init.redirect === "error" ? "error" : "manual" });
  }) as typeof fetch);
}

async function httpsFetch(agent: Agent, url: URL, init: RequestInit): Promise<Response> {
  const { body, signal } = init;
  if (body !== undefined && body !== null && typeof body !== "string" && !(body instanceof Uint8Array)) {
    throw new TypeError("tlsFetch sends a body of text or bytes");
  }
  signal?.throwIfAborted();
  const headers = new Headers(init.headers);
  if (!headers.has("accept-encoding")) {
    // Not deflate, which servers send in two forms; and a range is one of the bytes as they are stored.
    headers.set("accept-encoding", headers.has("range") ? "identity" : "gzip");
  }
  const method = init.method ?? "GET";
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      { agent, method, headers: Object.fromEntries(headers), ...(signal ? { signal } : {}) },
      (res) => {
        const status = res.statusCode ?? 0;
        if (init.redirect === "error" && REDIRECTS.has(status)) {
          res.destroy();
          reject(new TypeError("unexpected redirect"));
          return;
        }
        const received = new Headers();
        for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
          received.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
        }
        const empty = method === "HEAD" || status === 204 || status === 205 || status === 304;
        if (empty) res.resume();
        resolve(
          new Response(
            empty ? null : (Readable.toWeb(decoded(res, received.get("content-encoding"))) as ReadableStream<Uint8Array>),
            { status, headers: received },
          ),
        );
      },
    );
    req.on("error", (e) => reject(signal?.aborted ? signal.reason : e));
    req.end(body ?? undefined);
  });
}

function decoded(res: Readable, encoding: string | null): Readable {
  const flush = { finishFlush: constants.Z_SYNC_FLUSH };
  const name = encoding?.trim().toLowerCase();
  const decoder = name === "gzip" ? createGunzip(flush) : name === "deflate" ? createInflate(flush) : undefined;
  // The decoder carries a failure of either to the reader.
  return decoder === undefined ? res : pipeline(res, decoder, () => {});
}
