import net from "node:net";
import tls from "node:tls";
import { err, ok, type Result, type Secret } from "@seroni/core";

const IO_TIMEOUT_MS = 30_000;
const BOUNDARY_PREFIX = "seroni-mail-part-";
const MAX_RESPONSE_LINES = 64;

/** Configured TLS mode for `mail.smtp.tls` (`docs/contracts/standalone.md` §4). */
export const SmtpTlsMode = {
  /** Mandatory STARTTLS upgrade on a plain connection (default, port 587). */
  STARTTLS: "starttls",
  /** Implicit TLS immediately upon TCP connect (port 465). */
  TLS: "tls",
  /** Plaintext SMTP without TLS; refused outside `APP_ENV=local|test`. */
  NONE: "none",
} as const;

export type SmtpTlsMode = (typeof SmtpTlsMode)[keyof typeof SmtpTlsMode];

export interface SmtpConfig {
  readonly host: string;
  readonly port: number;
  readonly from: string;
  readonly username?: string;
  readonly password?: Secret;
  readonly tls: SmtpTlsMode;
  readonly timeoutMs?: number;
}

interface OutboxAddress {
  readonly address: string;
  readonly name?: string;
}

interface OutboxMailPayload {
  readonly id: string;
  readonly type: string;
  readonly to: readonly OutboxAddress[];
  readonly cc: readonly OutboxAddress[];
  readonly bcc: readonly OutboxAddress[];
  readonly replyTo?: string;
  readonly subject: string;
  readonly text?: string;
  readonly html?: string;
}

export function containsCrlf(s: string): boolean {
  return s.includes("\r") || s.includes("\n");
}

function parseAddressList(raw: unknown): Result<readonly OutboxAddress[], string> {
  if (raw === undefined || raw === null) return ok([]);
  if (!Array.isArray(raw)) return err("malformed mail outbox recipient list");
  const out: OutboxAddress[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return err("malformed mail outbox recipient entry");
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj["address"] !== "string") {
      return err("mail recipient address is invalid");
    }
    const nameVal = obj["name"];
    if (nameVal !== undefined && nameVal !== null && typeof nameVal !== "string") {
      return err("mail recipient display name is invalid");
    }
    out.push(
      typeof nameVal === "string" && nameVal.length > 0
        ? { address: obj["address"], name: nameVal }
        : { address: obj["address"] },
    );
  }
  return ok(out);
}

function parseOutboxPayload(payloadJson: string): Result<OutboxMailPayload, string> {
  let raw: unknown;
  try {
    raw = JSON.parse(payloadJson);
  } catch {
    return err("malformed mail outbox payload");
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return err("malformed mail outbox payload");
  }
  const obj = raw as Record<string, unknown>;
  const to = parseAddressList(obj["to"]);
  if (!to.ok) return to;
  const cc = parseAddressList(obj["cc"]);
  if (!cc.ok) return cc;
  const bcc = parseAddressList(obj["bcc"]);
  if (!bcc.ok) return bcc;

  let replyTo: string | undefined;
  const rawReply = obj["replyTo"];
  if (typeof rawReply === "string" && rawReply.length > 0) {
    replyTo = rawReply;
  } else if (rawReply !== undefined && rawReply !== null) {
    if (typeof rawReply === "object" && !Array.isArray(rawReply)) {
      const rObj = rawReply as Record<string, unknown>;
      if (typeof rObj["address"] === "string" && rObj["address"].length > 0) {
        replyTo = rObj["address"];
      } else {
        return err("mail reply-to address is invalid");
      }
    } else {
      return err("mail reply-to address is invalid");
    }
  }

  return ok({
    id: typeof obj["id"] === "string" ? obj["id"] : "",
    type: typeof obj["type"] === "string" ? obj["type"] : "",
    to: to.value,
    cc: cc.value,
    bcc: bcc.value,
    ...(replyTo !== undefined ? { replyTo } : {}),
    subject: typeof obj["subject"] === "string" ? obj["subject"] : "",
    ...(typeof obj["text"] === "string" ? { text: obj["text"] } : {}),
    ...(typeof obj["html"] === "string" ? { html: obj["html"] } : {}),
  });
}

function isAsciiPlain(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c >= 0x80 || c === 0x22 || c === 0x5c) return false;
  }
  return true;
}

function encodeHeaderValue(value: string): string {
  if (isAsciiPlain(value)) {
    return value;
  }
  const b64 = Buffer.from(value, "utf8").toString("base64");
  return `=?UTF-8?B?${b64}?=`;
}

function formatAddress(addr: OutboxAddress): string {
  if (addr.name !== undefined && addr.name.trim().length > 0) {
    return `${encodeHeaderValue(addr.name)} <${addr.address}>`;
  }
  return `<${addr.address}>`;
}

function formatAddresses(list: readonly OutboxAddress[]): string {
  return list.map(formatAddress).join(", ");
}

function wrapBase64(text: string): string {
  const encoded = Buffer.from(text, "utf8").toString("base64");
  if (encoded.length <= 76) return encoded;
  const chunks: string[] = [];
  for (let offset = 0; offset < encoded.length; offset += 76) {
    chunks.push(encoded.slice(offset, offset + 76));
  }
  return chunks.join("\r\n");
}

function sanitizeBoundary(id: string): string {
  const clean = id.replace(/[^A-Za-z0-9]/g, "").slice(0, 32);
  return clean.length > 0 ? clean : "default";
}

/** Builds an RFC 5322 / MIME 1.0 message body from an outbox payload (never includes `Bcc:`). */
export function buildMimeMessage(from: string, payload: OutboxMailPayload): string {
  const lines: string[] = [];
  lines.push(`From: <${from}>`);
  lines.push(`To: ${formatAddresses(payload.to)}`);
  if (payload.cc.length > 0) {
    lines.push(`Cc: ${formatAddresses(payload.cc)}`);
  }
  if (payload.replyTo !== undefined && payload.replyTo.length > 0) {
    lines.push(`Reply-To: <${payload.replyTo}>`);
  }
  lines.push(`Subject: ${encodeHeaderValue(payload.subject)}`);
  if (payload.id.length > 0 && !containsCrlf(payload.id)) {
    lines.push(`Message-ID: <${payload.id}@standalone.invalid>`);
  }
  lines.push("MIME-Version: 1.0");

  const hasText = payload.text !== undefined && payload.text.length > 0;
  const hasHtml = payload.html !== undefined && payload.html.length > 0;

  if (hasText && hasHtml) {
    const boundary = `${BOUNDARY_PREFIX}${sanitizeBoundary(payload.id)}`;
    lines.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    lines.push("");
    lines.push(`--${boundary}`);
    lines.push("Content-Type: text/plain; charset=UTF-8");
    lines.push("Content-Transfer-Encoding: base64");
    lines.push("");
    lines.push(wrapBase64(payload.text!));
    lines.push(`--${boundary}`);
    lines.push("Content-Type: text/html; charset=UTF-8");
    lines.push("Content-Transfer-Encoding: base64");
    lines.push("");
    lines.push(wrapBase64(payload.html!));
    lines.push(`--${boundary}--`);
  } else if (hasText) {
    lines.push("Content-Type: text/plain; charset=UTF-8");
    lines.push("Content-Transfer-Encoding: base64");
    lines.push("");
    lines.push(wrapBase64(payload.text!));
  } else if (hasHtml) {
    lines.push("Content-Type: text/html; charset=UTF-8");
    lines.push("Content-Transfer-Encoding: base64");
    lines.push("");
    lines.push(wrapBase64(payload.html!));
  } else {
    lines.push("Content-Type: text/plain; charset=UTF-8");
    lines.push("");
  }

  return lines.join("\r\n");
}

function dotStuff(mimeBody: string): string {
  const parts = mimeBody.split("\r\n");
  const out: string[] = [];
  for (const line of parts) {
    out.push(line.startsWith(".") ? `.${line}` : line);
  }
  return `${out.join("\r\n")}\r\n.\r\n`;
}

interface PendingRead {
  readonly resolve: (line: string | null) => void;
  readonly reject: (error: Error) => void;
}

class SmtpConn {
  #socket: net.Socket | tls.TLSSocket;
  #buffer = "";
  readonly #lines: string[] = [];
  #pending: PendingRead | undefined;
  #closed = false;
  #error: Error | undefined;
  readonly #timeoutMs: number;

  readonly #onData = (chunk: Buffer): void => {
    this.#buffer += chunk.toString("utf8");
    let nl = this.#buffer.indexOf("\n");
    while (nl !== -1) {
      const line = this.#buffer.slice(0, nl + 1);
      this.#buffer = this.#buffer.slice(nl + 1);
      if (this.#pending) {
        const p = this.#pending;
        this.#pending = undefined;
        p.resolve(line);
      } else {
        this.#lines.push(line);
      }
      nl = this.#buffer.indexOf("\n");
    }
  };

  readonly #onError = (e: Error): void => {
    this.#error = e;
    if (this.#pending) {
      const p = this.#pending;
      this.#pending = undefined;
      p.reject(e);
    }
  };

  readonly #onClose = (): void => {
    this.#closed = true;
    if (this.#pending) {
      const p = this.#pending;
      this.#pending = undefined;
      if (this.#error) {
        p.reject(this.#error);
      } else {
        p.resolve(null);
      }
    }
  };

  constructor(socket: net.Socket | tls.TLSSocket, timeoutMs: number) {
    this.#socket = socket;
    this.#timeoutMs = timeoutMs;
    this.#attach(socket);
  }

  #attach(socket: net.Socket | tls.TLSSocket): void {
    socket.on("data", this.#onData);
    socket.on("error", this.#onError);
    socket.on("close", this.#onClose);
  }

  #detach(socket: net.Socket | tls.TLSSocket): void {
    socket.off("data", this.#onData);
    socket.off("error", this.#onError);
    socket.off("close", this.#onClose);
  }

  async upgradeStartTls(servername: string): Promise<Result<void, string>> {
    const plain = this.#socket;
    this.#detach(plain);
    this.#buffer = "";
    this.#lines.length = 0;
    this.#error = undefined;

    return new Promise<Result<void, string>>((resolve) => {
      let settled = false;
      const done = (res: Result<void, string>): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };

      const tlsSock = tls.connect({
        socket: plain,
        servername,
        minVersion: "TLSv1.2",
      });

      const timer = setTimeout(() => {
        tlsSock.destroy();
        done(err("smtp TLS handshake timed out"));
      }, this.#timeoutMs);

      tlsSock.once("secureConnect", () => {
        this.#socket = tlsSock;
        this.#attach(tlsSock);
        done(ok(undefined));
      });

      tlsSock.once("error", (e: Error) => {
        done(err(`smtp TLS handshake failed: ${e.message}`));
      });
    });
  }

  async writeRaw(data: string, stage: string): Promise<Result<void, string>> {
    if (this.#error) return err(`smtp ${stage} write failed: ${this.#error.message}`);
    if (this.#closed || this.#socket.destroyed) {
      return err(`smtp ${stage} connection closed`);
    }
    return new Promise<Result<void, string>>((resolve) => {
      let settled = false;
      const done = (res: Result<void, string>): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };
      const timer = setTimeout(() => {
        this.#socket.destroy();
        done(err(`smtp ${stage} write timed out`));
      }, this.#timeoutMs);

      this.#socket.write(data, "utf8", (e?: Error | null) => {
        if (e) {
          done(err(`smtp ${stage} write failed: ${e.message}`));
        } else {
          done(ok(undefined));
        }
      });
    });
  }

  async readLine(stage: string): Promise<Result<string, string>> {
    if (this.#lines.length > 0) {
      return ok(this.#lines.shift()!);
    }
    if (this.#error) {
      return err(`smtp ${stage} read failed: ${this.#error.message}`);
    }
    if (this.#closed) {
      return err(`smtp ${stage} connection closed unexpectedly`);
    }
    return new Promise<Result<string, string>>((resolve) => {
      let settled = false;
      const done = (res: Result<string, string>): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };
      const timer = setTimeout(() => {
        this.#pending = undefined;
        this.#socket.destroy();
        done(err(`smtp ${stage} read timed out`));
      }, this.#timeoutMs);

      this.#pending = {
        resolve: (line) => {
          if (line === null) {
            done(err(`smtp ${stage} connection closed unexpectedly`));
          } else {
            done(ok(line));
          }
        },
        reject: (e) => {
          done(err(`smtp ${stage} read failed: ${e.message}`));
        },
      };
    });
  }

  async readResponseCode(stage: string): Promise<Result<number, string>> {
    let linesRead = 0;
    while (true) {
      const lineRes = await this.readLine(stage);
      if (!lineRes.ok) return lineRes;
      const line = lineRes.value;
      linesRead++;
      if (linesRead > MAX_RESPONSE_LINES) {
        return err(`smtp ${stage} response exceeded ${MAX_RESPONSE_LINES} lines`);
      }
      if (line.length < 3) {
        return err(`smtp ${stage} malformed short response`);
      }
      const codeStr = line.slice(0, 3);
      if (!/^\d{3}$/.test(codeStr)) {
        return err(`smtp ${stage} non-numeric status code`);
      }
      const code = Number(codeStr);
      const sep = line[3];
      if (sep === undefined || sep === " " || sep === "\r" || sep === "\n") {
        return ok(code);
      }
      if (sep !== "-") {
        return err(`smtp ${stage} malformed continuation line`);
      }
    }
  }

  async expectCode(expected: number, stage: string): Promise<Result<void, string>> {
    const codeRes = await this.readResponseCode(stage);
    if (!codeRes.ok) return codeRes;
    if (codeRes.value !== expected) {
      return err(`smtp ${stage} rejected with status ${codeRes.value} (expected ${expected})`);
    }
    return ok(undefined);
  }

  async sendCmd(cmd: string, stage: string): Promise<Result<void, string>> {
    return this.writeRaw(`${cmd}\r\n`, stage);
  }

  destroy(): void {
    this.#detach(this.#socket);
    this.#socket.destroy();
  }
}

function connectSocket(cfg: SmtpConfig, timeoutMs: number): Promise<Result<net.Socket | tls.TLSSocket, string>> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (res: Result<net.Socket | tls.TLSSocket, string>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    const socket =
      cfg.tls === SmtpTlsMode.TLS
        ? tls.connect({
            host: cfg.host,
            port: cfg.port,
            servername: cfg.host,
            minVersion: "TLSv1.2",
          })
        : net.createConnection({ host: cfg.host, port: cfg.port });

    const timer = setTimeout(() => {
      socket.destroy();
      done(err("smtp connect timed out"));
    }, timeoutMs);

    const readyEvent = cfg.tls === SmtpTlsMode.TLS ? "secureConnect" : "connect";
    socket.once(readyEvent, () => {
      done(ok(socket));
    });
    socket.once("error", (e: Error) => {
      socket.destroy();
      done(err(`smtp connect failed: ${e.message}`));
    });
  });
}

/**
 * Delivers one serialized `MAIL` outbox JSON payload over SMTP (`docs/contracts/standalone.md` §4).
 *
 * Errors intentionally omit recipient addresses and SMTP credentials.
 */
export async function deliverOutboxJsonSmtp(
  cfg: SmtpConfig,
  payloadJson: string,
): Promise<Result<void, string>> {
  const payloadRes = parseOutboxPayload(payloadJson);
  if (!payloadRes.ok) return payloadRes;
  const payload = payloadRes.value;

  if (payload.to.length === 0) {
    return err("mail outbox payload has no 'to' recipients");
  }
  if (containsCrlf(cfg.from)) {
    return err("mail.smtp.from contains CR or LF");
  }
  if (containsCrlf(payload.subject)) {
    return err("mail subject contains CR or LF");
  }
  if (payload.replyTo !== undefined) {
    if (payload.replyTo.trim().length === 0 || containsCrlf(payload.replyTo)) {
      return err("mail reply-to address is invalid");
    }
  }

  const recipients: string[] = [];
  for (const list of [payload.to, payload.cc, payload.bcc]) {
    for (const a of list) {
      if (a.address.trim().length === 0 || containsCrlf(a.address)) {
        return err("mail recipient address is invalid");
      }
      if (a.name !== undefined && containsCrlf(a.name)) {
        return err("mail recipient display name contains CR or LF");
      }
      recipients.push(a.address);
    }
  }

  const mimeBody = buildMimeMessage(cfg.from, payload);
  const timeoutMs = cfg.timeoutMs ?? IO_TIMEOUT_MS;

  const sockRes = await connectSocket(cfg, timeoutMs);
  if (!sockRes.ok) return sockRes;

  const conn = new SmtpConn(sockRes.value, timeoutMs);
  try {
    const greet = await conn.expectCode(220, "greeting");
    if (!greet.ok) return greet;

    const ehlo1 = await conn.sendCmd("EHLO localhost", "EHLO");
    if (!ehlo1.ok) return ehlo1;
    const ehlo1Resp = await conn.expectCode(250, "EHLO");
    if (!ehlo1Resp.ok) return ehlo1Resp;

    if (cfg.tls === SmtpTlsMode.STARTTLS) {
      const st = await conn.sendCmd("STARTTLS", "STARTTLS");
      if (!st.ok) return st;
      const stResp = await conn.expectCode(220, "STARTTLS");
      if (!stResp.ok) return stResp;

      const upgraded = await conn.upgradeStartTls(cfg.host);
      if (!upgraded.ok) return upgraded;

      const ehlo2 = await conn.sendCmd("EHLO localhost", "EHLO after STARTTLS");
      if (!ehlo2.ok) return ehlo2;
      const ehlo2Resp = await conn.expectCode(250, "EHLO after STARTTLS");
      if (!ehlo2Resp.ok) return ehlo2Resp;
    }

    if (cfg.username !== undefined && cfg.username.length > 0) {
      const password = cfg.password !== undefined ? cfg.password.reveal() : "";
      const rawAuth = Buffer.concat([
        Buffer.from([0]),
        Buffer.from(cfg.username, "utf8"),
        Buffer.from([0]),
        Buffer.from(password, "utf8"),
      ]);
      const encoded = rawAuth.toString("base64");
      const authSend = await conn.sendCmd(`AUTH PLAIN ${encoded}`, "AUTH PLAIN");
      if (!authSend.ok) return authSend;
      const authResp = await conn.expectCode(235, "AUTH PLAIN");
      if (!authResp.ok) return authResp;
    }

    const mf = await conn.sendCmd(`MAIL FROM:<${cfg.from}>`, "MAIL FROM");
    if (!mf.ok) return mf;
    const mfResp = await conn.expectCode(250, "MAIL FROM");
    if (!mfResp.ok) return mfResp;

    for (const rcpt of recipients) {
      const rt = await conn.sendCmd(`RCPT TO:<${rcpt}>`, "RCPT TO");
      if (!rt.ok) return rt;
      const rtCode = await conn.readResponseCode("RCPT TO");
      if (!rtCode.ok) return rtCode;
      if (rtCode.value !== 250 && rtCode.value !== 251) {
        return err(`smtp RCPT TO rejected with status ${rtCode.value}`);
      }
    }

    const dataCmd = await conn.sendCmd("DATA", "DATA");
    if (!dataCmd.ok) return dataCmd;
    const dataResp = await conn.expectCode(354, "DATA");
    if (!dataResp.ok) return dataResp;

    const bodySend = await conn.writeRaw(dotStuff(mimeBody), "DATA body");
    if (!bodySend.ok) return bodySend;
    const bodyResp = await conn.expectCode(250, "DATA body");
    if (!bodyResp.ok) return bodyResp;

    const quitSend = await conn.sendCmd("QUIT", "QUIT");
    if (quitSend.ok) {
      await conn.readResponseCode("QUIT");
    }

    return ok(undefined);
  } finally {
    conn.destroy();
  }
}
