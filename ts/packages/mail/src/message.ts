import {
  ClientId,
  err,
  formatRfc3339,
  ok,
  parseRfc3339Precise,
  type Context,
  type Instant,
  type PreciseInstant,
  type Result,
} from "@seroni/core";

/** Default repeat window for a `MailType` when none is explicitly set (10 minutes; mail contract section 2). */
export const DEFAULT_REPEAT_WINDOW_MS = 10 * 60 * 1000;

/** Default repeat window in whole seconds (600s). */
export const DEFAULT_REPEAT_WINDOW_SECONDS = 600;

/** Maximum allowed repeat window for a `MailType` (24 hours; mail contract section 2). */
export const MAX_REPEAT_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Maximum allowed repeat window in whole seconds (86,400s). */
export const MAX_REPEAT_WINDOW_SECONDS = 24 * 60 * 60;

/** Maximum total recipients across `to`, `cc` and `bcc` (mail contract section 3). */
export const MAX_RECIPIENTS = 50;

/** Maximum ASCII length of an e-mail address (mail contract section 3). */
export const MAX_ADDRESS_LENGTH = 254;

/** Maximum ASCII length of the local part before `@` (mail contract section 3). */
export const MAX_LOCAL_PART = 64;

/** Maximum Unicode code point count of a display name (mail contract section 3). */
export const MAX_NAME_LENGTH = 100;

/** Maximum Unicode code point count of a subject (mail contract section 3). */
export const MAX_SUBJECT_LENGTH = 255;

/** Maximum combined UTF-8 byte length of `text` and `html` bodies (256 KiB; mail contract section 3). */
export const MAX_BODY_BYTES = 256 * 1024;

/** Maximum Unicode code point count of a reference (mail contract section 3). */
export const MAX_REFERENCE_CHARS = 255;

/** Maximum UTF-8 byte length of an idempotency key (mail contract section 3). */
export const MAX_IDEMPOTENCY_KEY_BYTES = 100;

/**
 * Seconds since Unix epoch of `0001-01-01T00:00:00Z` (Go's zero `time.Time`, refused as
 * `INVALID_EXPIRES_AT` in `conformance/mail/messages.json`).
 */
const ZERO_INSTANT_SECOND = -62_135_596_800n;

/** Lower-case query parameter markers of an S3 presigned URL (AWS SigV4 and SigV2). */
const PRESIGN_MARKS: readonly string[] = [
  "x-amz-signature=",
  "x-amz-credential=",
  "awsaccesskeyid=",
];

const FORBIDDEN_ADDRESS_CHARS = new Set([
  "<",
  ">",
  "(",
  ")",
  "[",
  "]",
  ",",
  ";",
  ":",
  "\\",
  '"',
]);

/** Machine-readable refusal reasons for invalid outbound mail messages (mail contract section 3). */
export const InvalidMessageReason = {
  TYPE_NOT_DECLARED: "TYPE_NOT_DECLARED",
  NO_RECIPIENT: "NO_RECIPIENT",
  TOO_MANY_RECIPIENTS: "TOO_MANY_RECIPIENTS",
  INVALID_ADDRESS: "INVALID_ADDRESS",
  INVALID_NAME: "INVALID_NAME",
  HEADER_INJECTION: "HEADER_INJECTION",
  INVALID_SENDER: "INVALID_SENDER",
  INVALID_SUBJECT: "INVALID_SUBJECT",
  NO_BODY: "NO_BODY",
  BODY_TOO_LARGE: "BODY_TOO_LARGE",
  INVALID_BODY: "INVALID_BODY",
  SIGNED_URL: "SIGNED_URL",
  INVALID_REFERENCE: "INVALID_REFERENCE",
  INVALID_IDEMPOTENCY_KEY: "INVALID_IDEMPOTENCY_KEY",
  INVALID_EXPIRES_AT: "INVALID_EXPIRES_AT",
} as const;

export type InvalidMessageReason =
  (typeof InvalidMessageReason)[keyof typeof InvalidMessageReason];

/**
 * A message validation error violating mail contract section 3.
 * `message` names the field and rule, never any recipient address, display name, subject or body value.
 */
export interface InvalidMessageError {
  readonly kind: "invalid-message";
  readonly reason: InvalidMessageReason;
  readonly message: string;
}

export function invalidMessageError(
  reason: InvalidMessageReason,
  message: string,
): InvalidMessageError {
  return {
    kind: "invalid-message",
    reason,
    message,
  };
}

export function formatInvalidMessageError(error: InvalidMessageError): string {
  return `mail: ${error.reason}: ${error.message}`;
}

const MARK_DECLARED_SYM: unique symbol = Symbol("seroni.mail.markDeclared");

export interface MailTypeOptions {
  /** Repeat protection window in milliseconds (`0` disables repeat protection; max 24h; default 10m). */
  readonly repeatWindowMs?: number;
}

/**
 * A declared message type (`{application}:{subdomain}:{aggregate}:{message}`, mail contract section 2).
 *
 * Identity matters: create once with `MailType.create(...)` (or `defineMailType(...)`) and pass it to
 * `mailModule(...)`. A separate `MailType` with the same code remains undeclared until itself given to
 * `mailModule(...)`.
 */
export class MailType {
  readonly code: string;
  readonly name: string;
  readonly description: string;
  readonly repeatWindowMs: number | undefined;
  #declared = false;

  constructor(code: string, name: string, description = "", opts?: MailTypeOptions) {
    this.code = code;
    this.name = name;
    this.description = description;
    this.repeatWindowMs = opts?.repeatWindowMs;
  }

  static create(code: string, name: string, description = "", opts?: MailTypeOptions): MailType {
    return new MailType(code, name, description, opts);
  }

  /**
   * Returns a new undeclared `MailType` with an explicit repeat window in milliseconds
   * (`0` turns repeat protection off; at most 24h). Call this before declaring the type.
   */
  withRepeatWindowMs(ms: number): MailType {
    return new MailType(this.code, this.name, this.description, { repeatWindowMs: ms });
  }

  /** Effective repeat window in milliseconds (explicit value if set, else 10 minutes). */
  get effectiveRepeatWindowMs(): number {
    return this.repeatWindowMs ?? DEFAULT_REPEAT_WINDOW_MS;
  }

  /** Whether this `MailType` instance has been given to `mailModule(...)`. */
  isDeclared(): boolean {
    return this.#declared;
  }

  /** @internal Called by `mailModule(...)` during module declaration. */
  [MARK_DECLARED_SYM](): void {
    this.#declared = true;
  }
}

/** Convenience factory matching `MailType.create(...)`. */
export function defineMailType(
  code: string,
  name: string,
  description = "",
  opts?: MailTypeOptions,
): MailType {
  return new MailType(code, name, description, opts);
}

/** @internal Marks a `MailType` instance as declared. */
export function _markMailTypeDeclared(mailType: MailType): void {
  mailType[MARK_DECLARED_SYM]();
}

/** Checks whether `s` matches `[a-z][a-z0-9-]*`. */
export function isLowerSegment(s: string): boolean {
  if (s.length === 0) return false;
  const first = s.charCodeAt(0);
  if (first < 0x61 || first > 0x7a) return false;
  for (let i = 1; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const isLower = c >= 0x61 && c <= 0x7a;
    const isDigit = c >= 0x30 && c <= 0x39;
    if (!isLower && !isDigit && c !== 0x2d) {
      return false;
    }
  }
  return true;
}

/** Checks whether `code` matches `{application}:{subdomain}:{aggregate}:{message}`, each segment `[a-z][a-z0-9-]*`. */
export function isValidMailTypeCode(code: string): boolean {
  const parts = code.split(":");
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!isLowerSegment(part)) return false;
  }
  return true;
}

/** A recipient address and optional display name (mail contract section 3). */
export interface Address {
  readonly address: string;
  readonly name?: string;
}

/** Creates a recipient address without a display name. */
export function addr(address: string): Address {
  return { address };
}

/** Creates a recipient address with a display name (an empty name is treated as absent). */
export function namedAddr(address: string, name: string): Address {
  return name.length > 0 ? { address, name } : { address };
}

/** Accepted input types for `expiresAt`. Passing `null` explicitly is refused as `INVALID_EXPIRES_AT`. */
export type ExpiresAtInput = Instant | PreciseInstant | Date | string | null;

/** Input fields for `createMail(...)`. */
export interface MailInput {
  readonly to?: readonly Address[];
  readonly cc?: readonly Address[];
  readonly bcc?: readonly Address[];
  readonly sender?: string;
  readonly replyTo?: string;
  readonly subject?: string;
  readonly text?: string;
  readonly html?: string;
  readonly reference?: string;
  readonly idempotencyKey?: string;
  readonly expiresAt?: ExpiresAtInput;
}

const INSPECT_SYM = Symbol.for("nodejs.util.inspect.custom");

/**
 * A validated outbound mail message (mail contract section 3).
 *
 * Built via `createMail(...)` or `Mail.builder(...)`. Custom inspect redacts recipient addresses,
 * subject, and bodies so PII is not accidentally logged.
 */
export class Mail {
  readonly mailType: MailType;
  readonly to: readonly Address[];
  readonly cc: readonly Address[];
  readonly bcc: readonly Address[];
  readonly sender: string | undefined;
  readonly replyTo: string | undefined;
  readonly subject: string;
  readonly text: string | undefined;
  readonly html: string | undefined;
  readonly reference: string | undefined;
  readonly idempotencyKey: string | undefined;
  readonly expiresAt: PreciseInstant | undefined;

  /** @internal Use `createMail(...)` or `Mail.builder(...)`. */
  constructor(fields: {
    readonly mailType: MailType;
    readonly to: readonly Address[];
    readonly cc: readonly Address[];
    readonly bcc: readonly Address[];
    readonly sender: string | undefined;
    readonly replyTo: string | undefined;
    readonly subject: string;
    readonly text: string | undefined;
    readonly html: string | undefined;
    readonly reference: string | undefined;
    readonly idempotencyKey: string | undefined;
    readonly expiresAt: PreciseInstant | undefined;
  }) {
    this.mailType = fields.mailType;
    this.to = fields.to;
    this.cc = fields.cc;
    this.bcc = fields.bcc;
    this.sender = fields.sender;
    this.replyTo = fields.replyTo;
    this.subject = fields.subject;
    this.text = fields.text;
    this.html = fields.html;
    this.reference = fields.reference;
    this.idempotencyKey = fields.idempotencyKey;
    this.expiresAt = fields.expiresAt;
    Object.freeze(this);
  }

  /** Starts a fluent `MailBuilder` for `mailType`. */
  static builder(mailType: MailType): MailBuilder {
    return new MailBuilder(mailType);
  }

  /** Total number of recipients across `to`, `cc` and `bcc`. */
  get recipientCount(): number {
    return this.to.length + this.cc.length + this.bcc.length;
  }

  /**
   * Serializes this message as the `MAIL` outbox batch item JSON for `ctx` and `id`
   * (mail contract section 5), with exact contract field order and Jackson upper-case hex
   * control-character escaping.
   */
  itemJson(ctx: Context, id: string): string {
    return mailItemJson(ctx, id, this);
  }

  [INSPECT_SYM](): string {
    return `Mail { type: ${JSON.stringify(this.mailType.code)}, recipients: ${this.recipientCount}, sender: ${JSON.stringify(this.sender ?? null)}, hasText: ${this.text !== undefined}, hasHtml: ${this.html !== undefined}, reference: ${JSON.stringify(this.reference ?? null)} }`;
  }
}

/** Fluent builder for `Mail`; `build()` validates every rule of mail contract section 3. */
export class MailBuilder {
  readonly #mailType: MailType;
  readonly #to: Address[] = [];
  readonly #cc: Address[] = [];
  readonly #bcc: Address[] = [];
  #hasSender = false;
  #sender: string | undefined;
  #hasReplyTo = false;
  #replyTo: string | undefined;
  #subject: string | undefined;
  #text: string | undefined;
  #html: string | undefined;
  #hasReference = false;
  #reference: string | undefined;
  #hasIdempotencyKey = false;
  #idempotencyKey: string | undefined;
  #hasExpiresAt = false;
  #expiresAt: ExpiresAtInput | undefined;

  constructor(mailType: MailType) {
    this.#mailType = mailType;
  }

  to(address: Address): this {
    this.#to.push(address);
    return this;
  }

  toAll(addresses: Iterable<Address>): this {
    for (const a of addresses) this.#to.push(a);
    return this;
  }

  cc(address: Address): this {
    this.#cc.push(address);
    return this;
  }

  ccAll(addresses: Iterable<Address>): this {
    for (const a of addresses) this.#cc.push(a);
    return this;
  }

  bcc(address: Address): this {
    this.#bcc.push(address);
    return this;
  }

  bccAll(addresses: Iterable<Address>): this {
    for (const a of addresses) this.#bcc.push(a);
    return this;
  }

  sender(code: string): this {
    this.#hasSender = true;
    this.#sender = code;
    return this;
  }

  replyTo(address: string): this {
    this.#hasReplyTo = true;
    this.#replyTo = address;
    return this;
  }

  subject(subject: string): this {
    this.#subject = subject;
    return this;
  }

  text(text: string): this {
    this.#text = text;
    return this;
  }

  html(html: string): this {
    this.#html = html;
    return this;
  }

  reference(reference: string): this {
    this.#hasReference = true;
    this.#reference = reference;
    return this;
  }

  idempotencyKey(key: string): this {
    this.#hasIdempotencyKey = true;
    this.#idempotencyKey = key;
    return this;
  }

  expiresAt(instant: ExpiresAtInput): this {
    this.#hasExpiresAt = true;
    this.#expiresAt = instant;
    return this;
  }

  build(): Result<Mail, InvalidMessageError> {
    return validateAndCreateMail({
      mailType: this.#mailType,
      to: this.#to,
      cc: this.#cc,
      bcc: this.#bcc,
      hasSender: this.#hasSender,
      sender: this.#sender,
      hasReplyTo: this.#hasReplyTo,
      replyTo: this.#replyTo,
      subject: this.#subject,
      text: this.#text,
      html: this.#html,
      hasReference: this.#hasReference,
      reference: this.#reference,
      hasIdempotencyKey: this.#hasIdempotencyKey,
      idempotencyKey: this.#idempotencyKey,
      hasExpiresAt: this.#hasExpiresAt,
      expiresAt: this.#expiresAt,
    });
  }
}

/** Validates all fields per mail contract section 3 and builds a `Mail` message. */
export function createMail(
  mailType: MailType,
  input: MailInput,
): Result<Mail, InvalidMessageError> {
  return validateAndCreateMail({
    mailType,
    to: input.to ?? [],
    cc: input.cc ?? [],
    bcc: input.bcc ?? [],
    hasSender: input.sender !== undefined,
    sender: input.sender,
    hasReplyTo: input.replyTo !== undefined,
    replyTo: input.replyTo,
    subject: input.subject,
    text: input.text,
    html: input.html,
    hasReference: input.reference !== undefined,
    reference: input.reference,
    hasIdempotencyKey: input.idempotencyKey !== undefined,
    idempotencyKey: input.idempotencyKey,
    hasExpiresAt: input.expiresAt !== undefined,
    expiresAt: input.expiresAt,
  });
}

interface RawMailFields {
  readonly mailType: MailType;
  readonly to: readonly Address[];
  readonly cc: readonly Address[];
  readonly bcc: readonly Address[];
  readonly hasSender: boolean;
  readonly sender: string | undefined;
  readonly hasReplyTo: boolean;
  readonly replyTo: string | undefined;
  readonly subject: string | undefined;
  readonly text: string | undefined;
  readonly html: string | undefined;
  readonly hasReference: boolean;
  readonly reference: string | undefined;
  readonly hasIdempotencyKey: boolean;
  readonly idempotencyKey: string | undefined;
  readonly hasExpiresAt: boolean;
  readonly expiresAt: ExpiresAtInput | undefined;
}

function hasLineBreak(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x0d || c === 0x0a) return true;
  }
  return false;
}

/** Checks whether `s` contains any unpaired UTF-16 surrogate (invalid UTF-8). */
function hasUnpairedSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= s.length) return true;
      const next = s.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** Counts Unicode scalar values (code points), matching Go's `utf8.RuneCountInString` and Rust's `chars().count()`. */
function unicodeCodePointCount(s: string): number {
  let count = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    count++;
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
      }
    }
  }
  return count;
}

/** Checks whether `s` contains any Unicode control character (category Cc: U+0000..U+001F or U+007F..U+009F). */
function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function normalizeAddresses(list: readonly Address[]): readonly Address[] {
  return Object.freeze(
    list.map((a) =>
      a.name !== undefined && a.name.length > 0
        ? Object.freeze({ address: a.address, name: a.name })
        : Object.freeze({ address: a.address }),
    ),
  );
}

function checkAddress(field: string, address: string): Result<void, InvalidMessageError> {
  if (hasLineBreak(address)) {
    return err(
      invalidMessageError(
        InvalidMessageReason.HEADER_INJECTION,
        `a line break in the address of ${field}`,
      ),
    );
  }
  const bad = (why: string): Result<void, InvalidMessageError> =>
    err(
      invalidMessageError(
        InvalidMessageReason.INVALID_ADDRESS,
        `the address of ${field} ${why}`,
      ),
    );
  if (address.length === 0) {
    return bad("is empty");
  }
  if (address.length > MAX_ADDRESS_LENGTH) {
    return bad(`is longer than ${MAX_ADDRESS_LENGTH} characters`);
  }
  let atIndex = -1;
  for (let i = 0; i < address.length; i++) {
    const c = address.charCodeAt(i);
    if (c >= 0x80) {
      return bad("is not ASCII");
    }
    if (c <= 0x20 || c === 0x7f) {
      return bad("has white space or a control character");
    }
    const ch = address[i]!;
    if (FORBIDDEN_ADDRESS_CHARS.has(ch)) {
      return bad('has one of <>()[],;:\\"');
    }
    if (c === 0x40) {
      if (atIndex !== -1) {
        return bad("must have exactly one @");
      }
      atIndex = i;
    }
  }
  if (atIndex === -1) {
    return bad("must have exactly one @");
  }
  const local = address.slice(0, atIndex);
  const domain = address.slice(atIndex + 1);
  if (local.length === 0 || local.length > MAX_LOCAL_PART) {
    return bad(`must have a local part of 1 to ${MAX_LOCAL_PART} characters`);
  }
  if (!domain.includes(".")) {
    return bad("must have a domain with at least one dot");
  }
  for (const label of domain.split(".")) {
    if (label.length === 0) {
      return bad("has an empty domain label");
    }
  }
  return ok(undefined);
}

function checkRecipient(field: string, recipient: Address): Result<void, InvalidMessageError> {
  const addrRes = checkAddress(field, recipient.address);
  if (!addrRes.ok) return addrRes;
  if (recipient.name !== undefined && recipient.name.length > 0) {
    if (hasLineBreak(recipient.name)) {
      return err(
        invalidMessageError(
          InvalidMessageReason.HEADER_INJECTION,
          `a line break in the display name of ${field}`,
        ),
      );
    }
    if (
      hasUnpairedSurrogate(recipient.name) ||
      unicodeCodePointCount(recipient.name) > MAX_NAME_LENGTH ||
      hasControlChar(recipient.name)
    ) {
      return err(
        invalidMessageError(
          InvalidMessageReason.INVALID_NAME,
          `the display name of ${field} is at most ${MAX_NAME_LENGTH} characters of UTF-8 with no control character`,
        ),
      );
    }
  }
  return ok(undefined);
}

function checkSubject(subject: string): Result<void, InvalidMessageError> {
  if (hasLineBreak(subject)) {
    return err(
      invalidMessageError(
        InvalidMessageReason.HEADER_INJECTION,
        "a line break in the subject",
      ),
    );
  }
  if (
    subject.length === 0 ||
    hasUnpairedSurrogate(subject) ||
    unicodeCodePointCount(subject) > MAX_SUBJECT_LENGTH ||
    hasControlChar(subject)
  ) {
    return err(
      invalidMessageError(
        InvalidMessageReason.INVALID_SUBJECT,
        `the subject is 1 to ${MAX_SUBJECT_LENGTH} characters of UTF-8 with no control character`,
      ),
    );
  }
  return ok(undefined);
}

function checkBodies(
  text: string | undefined,
  html: string | undefined,
): Result<void, InvalidMessageError> {
  const t = text ?? "";
  const h = html ?? "";
  if (t.length === 0 && h.length === 0) {
    return err(
      invalidMessageError(
        InvalidMessageReason.NO_BODY,
        "a message needs a text or an HTML body",
      ),
    );
  }
  if (hasUnpairedSurrogate(t) || hasUnpairedSurrogate(h)) {
    return err(
      invalidMessageError(
        InvalidMessageReason.INVALID_BODY,
        "a body is not valid UTF-8",
      ),
    );
  }
  const totalBytes = Buffer.byteLength(t, "utf8") + Buffer.byteLength(h, "utf8");
  if (totalBytes > MAX_BODY_BYTES) {
    return err(
      invalidMessageError(
        InvalidMessageReason.BODY_TOO_LARGE,
        `the bodies are ${totalBytes} bytes, more than ${MAX_BODY_BYTES}`,
      ),
    );
  }
  for (const body of [t, h]) {
    if (body.length === 0) continue;
    const lower = body.toLowerCase();
    for (const mark of PRESIGN_MARKS) {
      if (lower.includes(mark)) {
        return err(
          invalidMessageError(
            InvalidMessageReason.SIGNED_URL,
            "a body carries a presigned object-store URL: link to a route of the application that redirects to a fresh one",
          ),
        );
      }
    }
  }
  return ok(undefined);
}

function checkReference(reference: string): Result<void, InvalidMessageError> {
  if (hasLineBreak(reference)) {
    return err(
      invalidMessageError(
        InvalidMessageReason.HEADER_INJECTION,
        "a line break in the reference",
      ),
    );
  }
  if (
    reference.length === 0 ||
    hasUnpairedSurrogate(reference) ||
    unicodeCodePointCount(reference) > MAX_REFERENCE_CHARS
  ) {
    return err(
      invalidMessageError(
        InvalidMessageReason.INVALID_REFERENCE,
        `the reference is 1 to ${MAX_REFERENCE_CHARS} characters of UTF-8`,
      ),
    );
  }
  return ok(undefined);
}

function isZeroInstant(ts: PreciseInstant): boolean {
  return ts.epochSeconds === ZERO_INSTANT_SECOND && ts.nanos === 0;
}

function resolveExpiresAt(
  input: ExpiresAtInput | undefined,
): Result<PreciseInstant, InvalidMessageError> {
  if (input === null || input === undefined) {
    return err(
      invalidMessageError(
        InvalidMessageReason.INVALID_EXPIRES_AT,
        "expiresAt must be an instant, not null",
      ),
    );
  }
  if (typeof input === "string") {
    const parsed = parseRfc3339Precise(input);
    if (!parsed.ok || isZeroInstant(parsed.value)) {
      return err(
        invalidMessageError(
          InvalidMessageReason.INVALID_EXPIRES_AT,
          "expiresAt must be a valid non-zero RFC 3339 instant",
        ),
      );
    }
    return ok(parsed.value);
  }
  if (input instanceof Date) {
    const ms = input.getTime();
    if (!Number.isFinite(ms)) {
      return err(
        invalidMessageError(
          InvalidMessageReason.INVALID_EXPIRES_AT,
          "expiresAt must be a valid Date",
        ),
      );
    }
    const secs = Math.floor(ms / 1000);
    const remMs = ms - secs * 1000;
    const precise: PreciseInstant = { epochSeconds: BigInt(secs), nanos: remMs * 1_000_000 };
    if (isZeroInstant(precise)) {
      return err(
        invalidMessageError(
          InvalidMessageReason.INVALID_EXPIRES_AT,
          "expiresAt must be an instant, not the zero time",
        ),
      );
    }
    return ok(precise);
  }
  if (typeof input === "number") {
    if (!Number.isFinite(input)) {
      return err(
        invalidMessageError(
          InvalidMessageReason.INVALID_EXPIRES_AT,
          "expiresAt must be a finite instant",
        ),
      );
    }
    const ms = Math.trunc(input);
    const secs = Math.floor(ms / 1000);
    const remMs = ms - secs * 1000;
    const precise: PreciseInstant = { epochSeconds: BigInt(secs), nanos: remMs * 1_000_000 };
    if (isZeroInstant(precise)) {
      return err(
        invalidMessageError(
          InvalidMessageReason.INVALID_EXPIRES_AT,
          "expiresAt must be an instant, not the zero time",
        ),
      );
    }
    return ok(precise);
  }
  // PreciseInstant
  if (
    typeof input.epochSeconds !== "bigint" ||
    !Number.isInteger(input.nanos) ||
    input.nanos < 0 ||
    input.nanos > 999_999_999 ||
    isZeroInstant(input)
  ) {
    return err(
      invalidMessageError(
        InvalidMessageReason.INVALID_EXPIRES_AT,
        "expiresAt must be a valid non-zero instant",
      ),
    );
  }
  return ok(input);
}

function validateAndCreateMail(raw: RawMailFields): Result<Mail, InvalidMessageError> {
  if (!raw.mailType || !raw.mailType.isDeclared()) {
    return err(
      invalidMessageError(
        InvalidMessageReason.TYPE_NOT_DECLARED,
        `the message type ${JSON.stringify(raw.mailType?.code ?? "")} was not declared: give it to mailModule`,
      ),
    );
  }

  if (raw.to.length === 0) {
    return err(
      invalidMessageError(
        InvalidMessageReason.NO_RECIPIENT,
        "a message needs at least one To recipient",
      ),
    );
  }

  const totalRecipients = raw.to.length + raw.cc.length + raw.bcc.length;
  if (totalRecipients > MAX_RECIPIENTS) {
    return err(
      invalidMessageError(
        InvalidMessageReason.TOO_MANY_RECIPIENTS,
        `${totalRecipients} recipients, more than ${MAX_RECIPIENTS}`,
      ),
    );
  }

  const groups: readonly (readonly [string, readonly Address[]])[] = [
    ["to", raw.to],
    ["cc", raw.cc],
    ["bcc", raw.bcc],
  ];
  for (const [field, list] of groups) {
    for (let i = 0; i < list.length; i++) {
      const checkRes = checkRecipient(`${field}[${i}]`, list[i]!);
      if (!checkRes.ok) return checkRes;
    }
  }

  if (raw.hasSender) {
    if (raw.sender === undefined || !isLowerSegment(raw.sender)) {
      return err(
        invalidMessageError(
          InvalidMessageReason.INVALID_SENDER,
          "the sender code must match [a-z][a-z0-9-]*",
        ),
      );
    }
  }

  if (raw.hasReplyTo) {
    const replyRes = checkAddress("replyTo", raw.replyTo ?? "");
    if (!replyRes.ok) return replyRes;
  }

  const subject = raw.subject ?? "";
  const subjectRes = checkSubject(subject);
  if (!subjectRes.ok) return subjectRes;

  const text = raw.text !== undefined && raw.text.length > 0 ? raw.text : undefined;
  const html = raw.html !== undefined && raw.html.length > 0 ? raw.html : undefined;
  const bodiesRes = checkBodies(text, html);
  if (!bodiesRes.ok) return bodiesRes;

  if (raw.hasReference) {
    const refRes = checkReference(raw.reference ?? "");
    if (!refRes.ok) return refRes;
  }

  if (raw.hasIdempotencyKey) {
    const key = raw.idempotencyKey ?? "";
    if (
      key.trim().length === 0 ||
      hasUnpairedSurrogate(key) ||
      Buffer.byteLength(key, "utf8") > MAX_IDEMPOTENCY_KEY_BYTES
    ) {
      return err(
        invalidMessageError(
          InvalidMessageReason.INVALID_IDEMPOTENCY_KEY,
          `the idempotency key must not be blank and is at most ${MAX_IDEMPOTENCY_KEY_BYTES} bytes of UTF-8`,
        ),
      );
    }
  }

  let expiresAt: PreciseInstant | undefined;
  if (raw.hasExpiresAt) {
    const expRes = resolveExpiresAt(raw.expiresAt);
    if (!expRes.ok) return expRes;
    expiresAt = expRes.value;
  }

  return ok(
    new Mail({
      mailType: raw.mailType,
      to: normalizeAddresses(raw.to),
      cc: normalizeAddresses(raw.cc),
      bcc: normalizeAddresses(raw.bcc),
      sender: raw.hasSender ? raw.sender : undefined,
      replyTo: raw.hasReplyTo ? raw.replyTo : undefined,
      subject,
      text,
      html,
      reference: raw.hasReference ? raw.reference : undefined,
      idempotencyKey: raw.hasIdempotencyKey ? raw.idempotencyKey : undefined,
      expiresAt,
    }),
  );
}

const UPPER_HEX = "0123456789ABCDEF";

/**
 * Escapes a JSON string matching Jackson: only what JSON requires, with control characters
 * other than `\b`, `\t`, `\n`, `\f`, `\r` escaped as `\u00XX` with UPPER-CASE hex digits.
 */
export function escapeJacksonJsonString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code === 0x22) {
      out += '\\"';
    } else if (code === 0x5c) {
      out += "\\\\";
    } else if (code === 0x08) {
      out += "\\b";
    } else if (code === 0x09) {
      out += "\\t";
    } else if (code === 0x0a) {
      out += "\\n";
    } else if (code === 0x0c) {
      out += "\\f";
    } else if (code === 0x0d) {
      out += "\\r";
    } else if (code < 0x20) {
      out += `\\u00${UPPER_HEX[(code >> 4) & 0x0f]}${UPPER_HEX[code & 0x0f]}`;
    } else {
      out += s[i]!;
    }
  }
  out += '"';
  return out;
}

class JsonObjectWriter {
  #buf = "{";
  #first = true;

  #key(k: string): void {
    if (this.#first) {
      this.#first = false;
    } else {
      this.#buf += ",";
    }
    this.#buf += escapeJacksonJsonString(k);
    this.#buf += ":";
  }

  strField(k: string, v: string): void {
    this.#key(k);
    this.#buf += escapeJacksonJsonString(v);
  }

  addressesField(k: string, list: readonly Address[]): void {
    this.#key(k);
    this.#buf += "[";
    for (let i = 0; i < list.length; i++) {
      if (i > 0) this.#buf += ",";
      const a = list[i]!;
      this.#buf += `{"address":${escapeJacksonJsonString(a.address)}`;
      if (a.name !== undefined && a.name.length > 0) {
        this.#buf += `,"name":${escapeJacksonJsonString(a.name)}`;
      }
      this.#buf += "}";
    }
    this.#buf += "]";
  }

  finish(): string {
    return `${this.#buf}}`;
  }
}

/**
 * Returns the batch item JSON that a `MAIL` outbox row carries for `mail` with id `id` under `ctx`
 * (mail contract section 5).
 *
 * Members are written in exact contract order, omitting absent optional fields:
 * `id`, `type`, `to`, `cc`, `bcc`, `sender`, `replyTo`, `subject`, `text`, `html`, `reference`,
 * `correlationId`, `clientCode` (omitted for `_platform`), `idempotencyKey`, `expiresAt`.
 * Control characters other than `\b`, `\t`, `\n`, `\f`, `\r` are escaped as `\u00XX` with
 * upper-case hex digits, matching Jackson.
 */
export function mailItemJson(ctx: Context, id: string, mail: Mail): string {
  const w = new JsonObjectWriter();
  w.strField("id", id);
  w.strField("type", mail.mailType.code);
  w.addressesField("to", mail.to);
  if (mail.cc.length > 0) {
    w.addressesField("cc", mail.cc);
  }
  if (mail.bcc.length > 0) {
    w.addressesField("bcc", mail.bcc);
  }
  if (mail.sender !== undefined) {
    w.strField("sender", mail.sender);
  }
  if (mail.replyTo !== undefined) {
    w.strField("replyTo", mail.replyTo);
  }
  w.strField("subject", mail.subject);
  if (mail.text !== undefined) {
    w.strField("text", mail.text);
  }
  if (mail.html !== undefined) {
    w.strField("html", mail.html);
  }
  if (mail.reference !== undefined) {
    w.strField("reference", mail.reference);
  }
  w.strField("correlationId", ctx.correlation);
  if (!ClientId.isPlatform(ctx.client)) {
    w.strField("clientCode", ctx.client);
  }
  if (mail.idempotencyKey !== undefined) {
    w.strField("idempotencyKey", mail.idempotencyKey);
  }
  if (mail.expiresAt !== undefined) {
    w.strField("expiresAt", formatRfc3339(mail.expiresAt));
  }
  return w.finish();
}

/** A recipient in a `MailItem`. */
export interface MailItemAddress {
  readonly address: string;
  readonly name?: string;
}

/**
 * The mail item document (mail contract section 5): what a `MAIL` outbox row carries, what the
 * platform is sent, and what a `MailSender` is given. Members absent from the JSON are absent here.
 */
export interface MailItem {
  readonly id: string;
  readonly type: string;
  readonly to: readonly MailItemAddress[];
  readonly cc?: readonly MailItemAddress[];
  readonly bcc?: readonly MailItemAddress[];
  readonly sender?: string;
  readonly replyTo?: string;
  readonly subject: string;
  readonly text?: string;
  readonly html?: string;
  readonly reference?: string;
  readonly correlationId: string;
  readonly clientCode?: string;
  readonly idempotencyKey?: string;
  readonly expiresAt?: string;
}

/** The mail item document for `mail` with id `id` under `ctx`: `mailItemJson`, decoded. */
export function mailItem(ctx: Context, id: string, mail: Mail): MailItem {
  return JSON.parse(mailItemJson(ctx, id, mail)) as MailItem;
}
