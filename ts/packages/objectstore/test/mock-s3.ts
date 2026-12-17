import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { instantToMillis } from "@seroni/core";
import type { FakeClock } from "@seroni/testing";
import {
  DEFAULT_CONTENT_TYPE,
  MIN_PART_BYTES,
  sha256Hex,
  verifyHeaderSigV4Request,
  verifyPresignedS3Request,
  type AwsCredentials,
} from "../src/index.ts";

export const TEST_CREDS: AwsCredentials = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
};
export const TEST_REGION = "us-east-1";
export const TEST_BUCKET = "acme-archive";

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function md5Etag(data: Uint8Array): string {
  return `"${createHash("md5").update(data).digest("hex")}"`;
}

interface MockUpload {
  readonly key: string;
  readonly contentType: string;
  readonly initiatedIso: string;
  readonly parts: Map<number, Uint8Array>;
}

export interface MockS3Server {
  readonly endpoint: string;
  readonly objects: Map<string, { data: Uint8Array; contentType: string; etag: string }>;
  readonly uploads: Map<string, MockUpload>;
  readonly clock: FakeClock;
  verifiedRequests: number;
  verifiedPresigned: number;
  close(): Promise<void>;
}

export async function startMockS3(clock: FakeClock, bucket = TEST_BUCKET): Promise<MockS3Server> {
  const objects = new Map<string, { data: Uint8Array; contentType: string; etag: string }>();
  const uploads = new Map<string, MockUpload>();
  let nextUploadSeq = 0;

  const state = {
    verifiedRequests: 0,
    verifiedPresigned: 0,
  };

  const sendXmlError = (res: http.ServerResponse, status: number, code: string, msg: string) => {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/xml");
    res.end(`<Error><Code>${xmlEscape(code)}</Code><Message>${xmlEscape(msg)}</Message></Error>`);
  };

  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const host = req.headers.host ?? "127.0.0.1";
    const fullUrl = new URL(`http://${host}${req.url ?? "/"}`);

    const chunks: Buffer[] = [];
    if (method !== "GET" && method !== "HEAD") {
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
    }
    const body = new Uint8Array(Buffer.concat(chunks));

    const headerMap: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      headerMap[k.toLowerCase()] = Array.isArray(v) ? v.join(",") : v;
    }

    // Verify SigV4 (presigned or Authorization header)
    if (fullUrl.searchParams.has("X-Amz-Signature")) {
      // Ensure content-length is available for presigned PUT verification
      if (method === "PUT" && headerMap["content-length"] === undefined) {
        headerMap["content-length"] = String(body.byteLength);
      }
      const errCode = verifyPresignedS3Request({
        method,
        url: fullUrl,
        headers: headerMap,
        region: TEST_REGION,
        credentials: TEST_CREDS,
        clock,
      });
      if (errCode) {
        sendXmlError(res, 403, errCode, "presigned request rejected");
        return;
      }
      state.verifiedPresigned++;
    } else {
      const payloadHash = sha256Hex(body);
      const errCode = verifyHeaderSigV4Request({
        method,
        url: fullUrl,
        headers: headerMap,
        payloadHash,
        region: TEST_REGION,
        credentials: TEST_CREDS,
      });
      if (errCode) {
        sendXmlError(res, 403, errCode, "signature mismatch");
        return;
      }
      state.verifiedRequests++;
    }

    // Path-style parsing: /<bucket> or /<bucket>/<key>
    const decodedPath = decodeURIComponent(fullUrl.pathname).replace(/^\/+/, "");
    const slash = decodedPath.indexOf("/");
    const reqBucket = slash < 0 ? decodedPath : decodedPath.slice(0, slash);
    const key = slash < 0 ? "" : decodedPath.slice(slash + 1);

    if (reqBucket !== bucket) {
      sendXmlError(res, 404, "NoSuchBucket", "bucket does not exist");
      return;
    }

    // Bucket-level operations
    if (key === "") {
      if (method === "HEAD") {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (method === "GET" && fullUrl.searchParams.has("uploads")) {
        const prefix = fullUrl.searchParams.get("prefix") ?? "";
        let xml = "<ListMultipartUploadsResult><IsTruncated>false</IsTruncated>";
        for (const [id, u] of uploads.entries()) {
          if (u.key.startsWith(prefix)) {
            xml += `<Upload><Key>${xmlEscape(u.key)}</Key><UploadId>${xmlEscape(id)}</UploadId><Initiated>${u.initiatedIso}</Initiated></Upload>`;
          }
        }
        xml += "</ListMultipartUploadsResult>";
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/xml");
        res.end(xml);
        return;
      }
      if (method === "GET") {
        const prefix = fullUrl.searchParams.get("prefix") ?? "";
        const startAfter = fullUrl.searchParams.get("start-after") ?? "";
        const maxKeys = Number(fullUrl.searchParams.get("max-keys") ?? "1000") || 1000;
        const keys = [...objects.keys()]
          .filter((k) => k.startsWith(prefix) && k > startAfter)
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const truncated = keys.length > maxKeys;
        const page = truncated ? keys.slice(0, maxKeys) : keys;
        let xml = `<ListBucketResult><IsTruncated>${truncated ? "true" : "false"}</IsTruncated>`;
        for (const k of page) {
          const obj = objects.get(k)!;
          xml += `<Contents><Key>${xmlEscape(k)}</Key><Size>${obj.data.byteLength}</Size></Contents>`;
        }
        xml += "</ListBucketResult>";
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/xml");
        res.end(xml);
        return;
      }
    }

    // Multipart operations
    if (fullUrl.searchParams.has("uploads") && method === "POST") {
      const id = `upload-${++nextUploadSeq}`;
      uploads.set(id, {
        key,
        contentType: headerMap["content-type"] ?? DEFAULT_CONTENT_TYPE,
        initiatedIso: new Date(instantToMillis(clock.now())).toISOString(),
        parts: new Map(),
      });
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/xml");
      res.end(
        `<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${xmlEscape(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
      );
      return;
    }

    if (fullUrl.searchParams.has("uploadId")) {
      const id = fullUrl.searchParams.get("uploadId")!;
      const up = uploads.get(id);
      if (!up || up.key !== key) {
        sendXmlError(res, 404, "NoSuchUpload", "no such upload");
        return;
      }
      if (method === "PUT") {
        const pn = Number(fullUrl.searchParams.get("partNumber") ?? "0");
        if (!Number.isInteger(pn) || pn < 1 || pn > 10_000) {
          sendXmlError(res, 400, "InvalidArgument", "bad partNumber");
          return;
        }
        up.parts.set(pn, body);
        res.statusCode = 200;
        res.setHeader("ETag", md5Etag(body));
        res.end();
        return;
      }
      if (method === "GET") {
        const sorted = [...up.parts.entries()].sort((a, b) => a[0] - b[0]);
        let xml = "<ListPartsResult><IsTruncated>false</IsTruncated>";
        for (const [pn, data] of sorted) {
          xml += `<Part><PartNumber>${pn}</PartNumber><ETag>${xmlEscape(md5Etag(data))}</ETag><Size>${data.byteLength}</Size></Part>`;
        }
        xml += "</ListPartsResult>";
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/xml");
        res.end(xml);
        return;
      }
      if (method === "DELETE") {
        uploads.delete(id);
        res.statusCode = 204;
        res.end();
        return;
      }
      if (method === "POST") {
        const xmlBody = new TextDecoder().decode(body);
        const partMatches = [...xmlBody.matchAll(/<Part><PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag><\/Part>/g)];
        if (partMatches.length === 0) {
          sendXmlError(res, 400, "MalformedXML", "empty parts");
          return;
        }
        const combinedParts: Uint8Array[] = [];
        let total = 0;
        for (let i = 0; i < partMatches.length; i++) {
          const pn = Number(partMatches[i]![1]);
          const tag = partMatches[i]![2]!.replace(/&quot;/g, '"').replace(/^"|"$/g, "");
          const stored = up.parts.get(pn);
          if (!stored || md5Etag(stored).replace(/^"|"$/g, "") !== tag) {
            sendXmlError(res, 400, "InvalidPart", "tag mismatch");
            return;
          }
          if (i < partMatches.length - 1 && stored.byteLength < MIN_PART_BYTES) {
            sendXmlError(res, 400, "EntityTooSmall", "part too small");
            return;
          }
          combinedParts.push(stored);
          total += stored.byteLength;
        }
        const combined = new Uint8Array(total);
        let off = 0;
        for (const p of combinedParts) {
          combined.set(p, off);
          off += p.byteLength;
        }
        objects.set(key, {
          data: combined,
          contentType: up.contentType,
          etag: md5Etag(combined),
        });
        uploads.delete(id);
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/xml");
        res.end(
          `<CompleteMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${xmlEscape(key)}</Key><ETag>"completed"</ETag></CompleteMultipartUploadResult>`,
        );
        return;
      }
    }

    // Object operations
    if (method === "PUT") {
      const ct = headerMap["content-type"] ?? DEFAULT_CONTENT_TYPE;
      const etag = md5Etag(body);
      objects.set(key, { data: body, contentType: ct, etag });
      res.statusCode = 200;
      res.setHeader("ETag", etag);
      res.end();
      return;
    }

    if (method === "GET" || method === "HEAD") {
      const obj = objects.get(key);
      if (!obj) {
        sendXmlError(res, 404, "NoSuchKey", "key not found");
        return;
      }
      let outBytes = obj.data;
      let status = 200;
      const rangeHeader = headerMap["range"];
      if (rangeHeader) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
        if (!m) {
          sendXmlError(res, 416, "InvalidRange", "bad range");
          return;
        }
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), obj.data.byteLength - 1) : obj.data.byteLength - 1;
        if (start >= obj.data.byteLength || end < start) {
          sendXmlError(res, 416, "InvalidRange", "range out of bounds");
          return;
        }
        outBytes = obj.data.subarray(start, end + 1);
        status = 206;
      }
      res.statusCode = status;
      res.setHeader("Content-Type", obj.contentType);
      res.setHeader("Content-Length", String(outBytes.byteLength));
      res.setHeader("ETag", obj.etag);
      const disp = fullUrl.searchParams.get("response-content-disposition");
      if (disp) {
        res.setHeader("Content-Disposition", disp);
      }
      if (method === "HEAD") {
        res.end();
      } else {
        res.end(Buffer.from(outBytes));
      }
      return;
    }

    if (method === "DELETE") {
      objects.delete(key);
      res.statusCode = 204;
      res.end();
      return;
    }

    res.statusCode = 405;
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${addr.port}`,
    objects,
    uploads,
    clock,
    get verifiedRequests() {
      return state.verifiedRequests;
    },
    set verifiedRequests(v: number) {
      state.verifiedRequests = v;
    },
    get verifiedPresigned() {
      return state.verifiedPresigned;
    },
    set verifiedPresigned(v: number) {
      state.verifiedPresigned = v;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((e) => (e ? reject(e) : resolve()));
      }),
  };
}
