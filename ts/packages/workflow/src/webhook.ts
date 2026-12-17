import { createHmac, timingSafeEqual } from "node:crypto";
import {
  ClientId,
  CorrelationId,
  PrincipalId,
  createContext,
  err,
  instantToMillis,
  ok,
  type Context,
  type Result,
} from "@seroni/core";
import { route, type HttpMiddleware, type Route } from "@seroni/http";
import { validationUseCaseError, type UseCaseError } from "@seroni/usecase";
import { MODULE_ID, WEBHOOK_PRINCIPAL } from "./constants.ts";
import type { EngineCore } from "./core.ts";
import { DbFailure, inTxn } from "./db.ts";
import { deliverSignalInTx } from "./plan.ts";

const MAX_EXPIRY_MS = 90 * 24 * 3_600_000;

/**
 * A signed POST callback URL for an external third-party system to resume a token. It is a
 * credential: `toString` redacts it, `toJSON` refuses, and only `url()` gives the address. Never
 * log it or write it into an event or a span.
 */
export class SignedWebhookURL {
  readonly #raw: string;

  /** @internal */
  constructor(raw: string) {
    this.#raw = raw;
    Object.freeze(this);
  }

  url(): string {
    return this.#raw;
  }

  toString(): string {
    return "[signed workflow webhook url]";
  }

  valueOf(): string {
    return this.toString();
  }

  [Symbol.toPrimitive](): string {
    return this.toString();
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.toString();
  }

  toJSON(): never {
    throw new Error("workflow: SignedWebhookURL must not be marshalled to JSON");
  }
}

interface Claims {
  readonly c: string;
  readonly t: string;
  readonly e: number;
}

const b64 = (b: Uint8Array | Buffer): string => Buffer.from(b).toString("base64url");

export interface WebhookConfig {
  readonly baseUrl: string;
  readonly prefix: string;
  readonly key: Uint8Array;
  readonly limit: HttpMiddleware;
}

function sign(key: Uint8Array, payload: string): Buffer {
  return createHmac("sha256", key).update(payload, "utf8").digest();
}

/** Mints the signed URL that resumes `token` of `ctx`'s client until `expiresMs` from now. */
export function mintWebhookUrl(
  core: EngineCore,
  cfg: WebhookConfig,
  ctx: Context,
  token: string,
  expiresMs: number,
): Result<SignedWebhookURL, UseCaseError> {
  const t = token.trim();
  if (t === "" || t.length > 255) {
    return err(validationUseCaseError("WORKFLOW_OPTION_INVALID", "workflow: the webhook token must be 1 to 255 characters"));
  }
  if (!(expiresMs >= 1000) || expiresMs > MAX_EXPIRY_MS) {
    return err(validationUseCaseError("WORKFLOW_OPTION_INVALID", "workflow: the webhook expiry must be between 1s and 90 days"));
  }
  const claims: Claims = {
    c: ctx.client,
    t,
    e: Math.floor((instantToMillis(core.clock.now()) + expiresMs) / 1000),
  };
  const payload = b64(Buffer.from(JSON.stringify(claims), "utf8"));
  const sig = b64(sign(cfg.key, payload));
  return ok(new SignedWebhookURL(`${cfg.baseUrl.replace(/\/+$/, "")}${cfg.prefix}/${payload}.${sig}`));
}

function verify(core: EngineCore, cfg: WebhookConfig, signed: string): Claims | undefined {
  const dot = signed.indexOf(".");
  if (dot <= 0 || dot === signed.length - 1) return undefined;
  const payload = signed.slice(0, dot);
  const sigText = signed.slice(dot + 1);
  const sig = Buffer.from(sigText, "base64url");
  const expected = sign(cfg.key, payload);
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return undefined;
  let claims: Claims;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    if (typeof parsed["c"] !== "string" || typeof parsed["t"] !== "string" || typeof parsed["e"] !== "number") {
      return undefined;
    }
    claims = { c: parsed["c"], t: parsed["t"], e: parsed["e"] };
  } catch {
    return undefined;
  }
  if (Math.floor(instantToMillis(core.clock.now()) / 1000) > claims.e) return undefined;
  return claims;
}

async function readLimited(req: Request, limit: number): Promise<Uint8Array | "too-large" | "failed"> {
  if (req.body === null) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      total += r.value.byteLength;
      if (total > limit) {
        await reader.cancel();
        return "too-large";
      }
      chunks.push(r.value);
    }
  } catch {
    return "failed";
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

const reply = (status: number): Response =>
  new Response(null, { status, headers: { "Cache-Control": "no-store" } });

/** The signed POST webhook route: `POST {prefix}/:signed`. */
export function buildWebhookRoutes(core: EngineCore, cfg: WebhookConfig): readonly Route[] {
  return [
    route({
      method: "POST",
      path: `${cfg.prefix}/:signed`,
      module: MODULE_ID,
      auth: "public",
      middleware: [cfg.limit],
      maxBodyBytes: core.maxPayload,
      handler: async (req, c) => {
        const claims = verify(core, cfg, c.params["signed"] ?? "");
        if (claims === undefined) return reply(403);
        const client = ClientId.parse(claims.c);
        if (!client.ok) return reply(403);
        const body = await readLimited(req, core.maxPayload);
        if (body === "failed") return reply(400);
        if (body === "too-large") return reply(413);
        let text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(body);
        if (text === "") text = "{}";
        try {
          JSON.parse(text);
        } catch {
          return reply(400);
        }
        const ctx = createContext({
          client: client.value,
          correlation: CorrelationId.of(core.ids.generate()),
          principal: { id: PrincipalId.of(WEBHOOK_PRINCIPAL), kind: "service", permissions: [] },
        });
        try {
          const delivered = await inTxn(core.db, async (t) => {
            const d = await deliverSignalInTx(core, t.tx, ctx, client.value, claims.t, text);
            if (d) await t.commit();
            return d;
          });
          return reply(delivered ? 202 : 404);
        } catch (e: unknown) {
          if (e instanceof DbFailure) {
            core.logger.error("workflow: a webhook signal could not be recorded", { kind: e.dbError.kind });
            return reply(503);
          }
          throw e;
        }
      },
    }),
  ];
}
