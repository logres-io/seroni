/**
 * The text of an SMTP message, byte for byte what Go's `go/mail/smtp.go` writes
 * (`conformance/mail/smtp.json`): quoted-printable bodies, RFC 2047 words of at most 75 characters.
 */

import { randomBytes } from "node:crypto";

export interface MimeAddress {
  readonly address: string;
  readonly name?: string;
}

/** The members of a `MAIL` payload that reach the message. Bcc is absent on purpose. */
export interface MimeMail {
  readonly to: readonly MimeAddress[];
  readonly cc: readonly MimeAddress[];
  readonly replyTo?: string;
  readonly subject: string;
  readonly text?: string;
  readonly html?: string;
}

const UPPER_HEX = "0123456789ABCDEF";
const LINE_MAX = 76;
const WORD_CONTENT_MAX = 75 - "=?UTF-8?q?".length - "?=".length;
const WORD_BASE64_MAX = Math.floor(WORD_CONTENT_MAX / 4) * 3;

function hexByte(b: number): string {
  return `=${UPPER_HEX[b >> 4]}${UPPER_HEX[b & 0x0f]}`;
}

/** Quoted-printable text: every line break becomes CRLF, a trailing blank is encoded. */
export function quotedPrintable(text: string): string {
  let out = "";
  let line = "";
  let afterCr = false;
  const encode = (b: number): void => {
    if (LINE_MAX - 1 - line.length < 3) {
      out += `${line}=\r\n`;
      line = "";
    }
    line += hexByte(b);
  };
  const closeLine = (): void => {
    const last = line.at(-1);
    if (last === " " || last === "\t") {
      line = line.slice(0, -1);
      encode(last.charCodeAt(0));
    }
  };
  for (const b of Buffer.from(text, "utf8")) {
    if (b === 0x0a || b === 0x0d) {
      if (afterCr && b === 0x0a) {
        afterCr = false;
        continue;
      }
      if (b === 0x0d) afterCr = true;
      closeLine();
      out += `${line}\r\n`;
      line = "";
      continue;
    }
    if ((b >= 0x21 && b <= 0x7e && b !== 0x3d) || b === 0x20 || b === 0x09) {
      if (line.length === LINE_MAX - 1) {
        out += `${line}=\r\n`;
        line = "";
      }
      line += String.fromCharCode(b);
      afterCr = false;
    } else {
      encode(b);
    }
  }
  closeLine();
  return out + line;
}

function needsWord(s: string): boolean {
  return /[^\t\x20-\x7e]/.test(s);
}

function qWord(s: string): string {
  if (!needsWord(s)) return s;
  let out = "=?utf-8?q?";
  let length = 0;
  for (const ch of s) {
    const plain = /^[\x20-\x7e]$/.test(ch) && ch !== "=" && ch !== "?" && ch !== "_";
    const encoded = ch === " " ? "_" : plain ? ch : [...Buffer.from(ch, "utf8")].map(hexByte).join("");
    if (length + encoded.length > WORD_CONTENT_MAX) {
      out += "?= =?utf-8?q?";
      length = 0;
    }
    out += encoded;
    length += encoded.length;
  }
  return `${out}?=`;
}

function bWord(s: string): string {
  const parts: string[] = [];
  let part = "";
  let bytes = 0;
  for (const ch of s) {
    const size = Buffer.byteLength(ch, "utf8");
    if (bytes + size > WORD_BASE64_MAX) {
      parts.push(part);
      part = "";
      bytes = 0;
    }
    part += ch;
    bytes += size;
  }
  parts.push(part);
  return parts.map((p) => `=?utf-8?b?${Buffer.from(p, "utf8").toString("base64")}?=`).join(" ");
}

function quoted(s: string): string {
  return `"${s.replace(/[\\"]/g, "\\$&")}"`;
}

function formatAddress(a: MimeAddress): string {
  const at = a.address.lastIndexOf("@");
  const local = a.address.slice(0, at);
  const atom = /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+(\.[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+)*$/;
  const angle = `<${atom.test(local) ? local : quoted(local)}@${a.address.slice(at + 1)}>`;
  const name = a.name ?? "";
  if (name === "") return angle;
  if (!needsWord(name)) return `${quoted(name)} ${angle}`;
  return `${/["#$%&'(),.:;<>@[\]^`{|}~]/.test(name) ? bWord(name) : qWord(name)} ${angle}`;
}

/** The bare address of `mail.smtp.from`, which may carry a display name; `undefined` when it has none. */
export function envelopeAddress(raw: string): string | undefined {
  const m = /^(?:(?:"(?:[^"\\]|\\.)*"|[^"<>@,;:]*)\s*<([^<>\s]+)>|([^<>\s]+))$/.exec(raw.trim());
  const address = m?.[1] ?? m?.[2];
  if (address === undefined) return undefined;
  const at = address.lastIndexOf("@");
  if (at < 1 || at === address.length - 1 || /[(),:;<>[\]\\"]/.test(address) || address.indexOf("@") !== at) {
    return undefined;
  }
  return address;
}

function part(contentType: string, body: string): string {
  return `Content-Transfer-Encoding: quoted-printable\r\nContent-Type: ${contentType}\r\n\r\n${quotedPrintable(body)}`;
}

export function buildMimeMessage(
  from: string,
  mail: MimeMail,
  boundary: string = randomBytes(30).toString("hex"),
): string {
  const text = mail.text ?? "";
  const html = mail.html ?? "";
  let out = `From: ${from}\r\nTo: ${mail.to.map(formatAddress).join(", ")}\r\n`;
  if (mail.cc.length > 0) out += `Cc: ${mail.cc.map(formatAddress).join(", ")}\r\n`;
  if (mail.replyTo !== undefined && mail.replyTo !== "") out += `Reply-To: ${mail.replyTo}\r\n`;
  out += `Subject: ${qWord(mail.subject)}\r\nMIME-Version: 1.0\r\n`;
  if (text !== "" && html !== "") {
    return (
      `${out}Content-Type: multipart/alternative; boundary="${boundary}"\r\n\r\n` +
      `--${boundary}\r\n${part("text/plain; charset=utf-8", text)}` +
      `\r\n--${boundary}\r\n${part("text/html; charset=utf-8", html)}` +
      `\r\n--${boundary}--\r\n`
    );
  }
  const type = html !== "" ? "text/html" : "text/plain";
  return (
    `${out}Content-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n` +
    quotedPrintable(html !== "" ? html : text)
  );
}
