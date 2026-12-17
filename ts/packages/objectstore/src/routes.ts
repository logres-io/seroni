import { err, ok, serviceError, type Result, type ServiceError } from "@seroni/core";
import { route, type Route } from "@seroni/http";
import { openStream, writePart, writeStream } from "./capabilities.ts";
import type { ObjectStoreError } from "./errors.ts";
import type { SignedRequest } from "./signed-url.ts";
import type { ObjectStores } from "./stores.ts";
import { MODULE_ID } from "./validation.ts";

/** Error code returned (403) when a request is not a valid signed URL of this application. */
export const CODE_SIGNED_URL_INVALID = "SIGNED_URL_INVALID";

/** Error code returned (403) when a valid signed URL has expired. */
export const CODE_SIGNED_URL_EXPIRED = "SIGNED_URL_EXPIRED";

/** Error code returned (411) when a signed PUT omits a valid Content-Length header. */
export const CODE_LENGTH_REQUIRED = "LENGTH_REQUIRED";

function extractRawQuery(req: Request): string {
  const idx = req.url.indexOf("?");
  return idx >= 0 ? req.url.slice(idx + 1) : "";
}

function verifyRequest(
  stores: ObjectStores,
  method: string,
  storeName: string,
  rawQuery: string,
): Result<SignedRequest, ServiceError> {
  const res = stores.verifySignedRequest(method, storeName, rawQuery);
  if (res.ok) return res;
  if (res.error.kind === "expired") {
    return err(
      serviceError(
        403,
        CODE_SIGNED_URL_EXPIRED,
        "the signed URL has expired; ask for a new one",
        {},
        { kind: "AUTHORIZATION" },
      ),
    );
  }
  // Never reveal which part of a forged URL failed (contract section 13.3)
  return err(
    serviceError(
      403,
      CODE_SIGNED_URL_INVALID,
      "the URL is not a valid signed URL of this application",
      {},
      { kind: "AUTHORIZATION" },
    ),
  );
}

function mapWriteError(error: ObjectStoreError): ServiceError {
  switch (error.kind) {
    case "upload-not-found":
      return serviceError(404, "NOT_FOUND", "there is no such unfinished upload", {}, { kind: "NOT_FOUND" });
    case "invalid-argument":
      return serviceError(
        400,
        "VALIDATION",
        "the body does not match what the URL was signed for",
        {},
        { kind: "VALIDATION" },
      );
    case "unsupported":
    case "store-failure":
      return serviceError(500, "INTERNAL", "internal error", {}, { kind: "INTERNAL" });
  }
}

/**
 * Builds the signed HTTP routes (`GET` / `HEAD` and `PUT` at `{signedPath}/:store`) serving the
 * `memory` and `folder` stores in `stores` (contract section 13.4).
 *
 * The routes take no session and no bearer token (`auth: "public"`): the HMAC signature in the
 * query string is the only credential. `s3` stores are never served here.
 */
export function objectStoreRoutes(stores: ObjectStores): readonly Route[] {
  const base = stores.signedPath;
  const pattern = `${base}/:store`;
  const maxBodyBytes = Math.max(stores.maxSignedBody(), 1);

  const readRoute = route({
    method: "GET",
    path: pattern,
    module: MODULE_ID,
    auth: "public",
    handler: async (req, c) => {
      const storeName = c.params["store"] ?? "";
      const rawQuery = extractRawQuery(req);
      const verified = verifyRequest(stores, req.method, storeName, rawQuery);
      if (!verified.ok) return verified;

      const signed = verified.value;
      const streamRes = await openStream(signed.store, signed.key);
      if (!streamRes.ok) {
        return err(serviceError(500, "INTERNAL", "internal error", {}, { kind: "INTERNAL" }));
      }
      const stream = streamRes.value;
      if (!stream) {
        return err(
          serviceError(404, "NOT_FOUND", "there is no value under this key", {}, { kind: "NOT_FOUND" }),
        );
      }

      const headers = new Headers();
      headers.set("Content-Type", stream.contentType);
      if (stream.size >= 0) {
        headers.set("Content-Length", String(stream.size));
      }
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("Content-Security-Policy", "sandbox; default-src 'none'");
      headers.set("Cache-Control", "private, no-store");
      if (signed.downloadAs.length > 0) {
        headers.set("Content-Disposition", `attachment; filename="${signed.downloadAs}"`);
      }

      if (req.method.toUpperCase() === "HEAD") {
        await stream.close();
        return ok(new Response(null, { status: 200, headers }));
      }

      return ok(new Response(stream.body, { status: 200, headers }));
    },
  });

  const writeRoute = route({
    method: "PUT",
    path: pattern,
    module: MODULE_ID,
    auth: "public",
    maxBodyBytes,
    handler: async (req, c) => {
      const storeName = c.params["store"] ?? "";
      const rawQuery = extractRawQuery(req);
      const verified = verifyRequest(stores, req.method, storeName, rawQuery);
      if (!verified.ok) return verified;

      const signed = verified.value;
      if (signed.method !== "PUT") {
        return err(
          serviceError(
            403,
            CODE_SIGNED_URL_INVALID,
            "the URL is not a valid signed URL of this application",
            {},
            { kind: "AUTHORIZATION" },
          ),
        );
      }

      const rawCl = req.headers.get("Content-Length");
      if (rawCl === null || !/^\d+$/.test(rawCl.trim())) {
        return err(
          serviceError(411, CODE_LENGTH_REQUIRED, "a signed write needs a Content-Length"),
        );
      }
      const contentLength = Number(rawCl.trim());
      if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
        return err(
          serviceError(411, CODE_LENGTH_REQUIRED, "a signed write needs a Content-Length"),
        );
      }
      if (contentLength > maxBodyBytes) {
        return err(
          serviceError(413, "PAYLOAD_TOO_LARGE", "request body exceeds maximum size"),
        );
      }
      if (contentLength !== signed.size) {
        return err(
          serviceError(
            400,
            "VALIDATION",
            `the body must be exactly the ${signed.size} bytes the URL was signed for`,
            {},
            { kind: "VALIDATION" },
          ),
        );
      }

      const bodyStream = req.body ?? new Uint8Array(0);

      if (signed.isPart) {
        if (!signed.upload || signed.part === undefined) {
          return err(serviceError(500, "INTERNAL", "internal error", {}, { kind: "INTERNAL" }));
        }
        const partRes = await writePart(
          signed.store,
          signed.upload,
          signed.part,
          bodyStream,
          signed.size,
        );
        if (!partRes.ok) {
          return err(mapWriteError(partRes.error));
        }
        return ok(new Response(null, { status: 200, headers: { ETag: partRes.value.etag } }));
      }

      const sentCt = (req.headers.get("Content-Type") ?? "").trim();
      if (sentCt !== signed.contentType) {
        return err(
          serviceError(
            400,
            "VALIDATION",
            `the Content-Type must be exactly the one the URL was signed for: ${signed.contentType}`,
            {},
            { kind: "VALIDATION" },
          ),
        );
      }

      const writeRes = await writeStream(signed.store, signed.key, bodyStream, {
        contentType: signed.contentType,
        size: signed.size,
      });
      if (!writeRes.ok) {
        return err(mapWriteError(writeRes.error));
      }
      return ok(new Response(null, { status: 200 }));
    },
  });

  return [readRoute, writeRoute];
}
