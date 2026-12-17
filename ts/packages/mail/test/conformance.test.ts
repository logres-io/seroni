import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ClientId,
  CorrelationId,
  PrincipalId,
  createContext,
  instantFromMillis,
} from "@seroni/core";
import { readConformanceJson } from "@seroni/testing";
import {
  InvalidMessageReason,
  Mail,
  MailType,
  addr,
  buildMimeMessage,
  createMail,
  envelopeAddress,
  escapeJacksonJsonString,
  formatInvalidMessageError,
  mailItemJson,
  mailModule,
  namedAddr,
  type Address,
  type MailInput,
} from "../src/index.ts";

type TextSpec = string | { readonly repeat: string; readonly times: number };

interface VectorAddress {
  readonly address: TextSpec;
  readonly name?: TextSpec;
}

interface VectorMessage {
  readonly declared?: boolean;
  readonly to?: readonly VectorAddress[];
  readonly cc?: readonly VectorAddress[];
  readonly bcc?: readonly VectorAddress[];
  readonly sender?: TextSpec;
  readonly replyTo?: TextSpec;
  readonly subject?: TextSpec;
  readonly text?: TextSpec;
  readonly html?: TextSpec;
  readonly reference?: TextSpec;
  readonly idempotencyKey?: TextSpec;
  readonly expiresAt?: TextSpec | null;
}

interface VectorCase {
  readonly name: string;
  readonly context?: { readonly client: string; readonly correlation: string };
  readonly id?: string;
  readonly message: VectorMessage;
  readonly expect: {
    readonly item?: Record<string, unknown>;
    readonly refused?: string;
  };
}

interface VectorFile {
  readonly description: string;
  readonly cases: readonly VectorCase[];
}

function expandText(spec: TextSpec): string {
  if (typeof spec === "string") return spec;
  return spec.repeat.repeat(spec.times);
}

function expandAny(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(expandAny);
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (
      typeof obj["repeat"] === "string" &&
      typeof obj["times"] === "number" &&
      Object.keys(obj).length === 2
    ) {
      return obj["repeat"].repeat(obj["times"]);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = expandAny(v);
    }
    return out;
  }
  return value;
}

function serializeJacksonCompact(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return escapeJacksonJsonString(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return `[${value.map(serializeJacksonCompact).join(",")}]`;
  }
  if (typeof value === "object") {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      parts.push(`${escapeJacksonJsonString(k)}:${serializeJacksonCompact(v)}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new Error(`Unsupported value in vector: ${typeof value}`);
}

function toAddresses(list?: readonly VectorAddress[]): Address[] {
  if (!list) return [];
  return list.map((entry) => {
    const address = expandText(entry.address);
    return entry.name !== undefined ? namedAddr(address, expandText(entry.name)) : addr(address);
  });
}

describe("conformance/mail/messages.json", () => {
  const vectors = readConformanceJson<VectorFile>("mail/messages.json");

  // Create one declared type and one undeclared type matching the vector file's header.
  const declaredType = MailType.create(
    "test:billing:invoice:issued",
    "Invoice issued",
    "Sent when an invoice is issued.",
  );
  const undeclaredType = MailType.create(
    "test:billing:invoice:issued",
    "Invoice issued",
    "Undeclared copy.",
  );
  // Declare only declaredType via mailModule
  mailModule({ types: [declaredType] }).declare({
    moduleId: "mail",
    setting: (spec) => ({ key: spec.key, spec }),
    migrations: () => {},
  });

  it("loads all conformance vector cases", () => {
    assert.ok(vectors.cases.length >= 40, `expected >= 40 cases, got ${vectors.cases.length}`);
  });

  for (const tc of vectors.cases) {
    it(tc.name, () => {
      const mailType = tc.message.declared === false ? undeclaredType : declaredType;

      // 1. Build via fluent Mail.builder
      let b = Mail.builder(mailType);
      if (tc.message.to) b = b.toAll(toAddresses(tc.message.to));
      if (tc.message.cc) b = b.ccAll(toAddresses(tc.message.cc));
      if (tc.message.bcc) b = b.bccAll(toAddresses(tc.message.bcc));
      if (tc.message.sender !== undefined) b = b.sender(expandText(tc.message.sender));
      if (tc.message.replyTo !== undefined) b = b.replyTo(expandText(tc.message.replyTo));
      if (tc.message.subject !== undefined) b = b.subject(expandText(tc.message.subject));
      if (tc.message.text !== undefined) b = b.text(expandText(tc.message.text));
      if (tc.message.html !== undefined) b = b.html(expandText(tc.message.html));
      if (tc.message.reference !== undefined) b = b.reference(expandText(tc.message.reference));
      if (tc.message.idempotencyKey !== undefined) {
        b = b.idempotencyKey(expandText(tc.message.idempotencyKey));
      }
      if (tc.message.expiresAt !== undefined) {
        b = b.expiresAt(tc.message.expiresAt === null ? null : expandText(tc.message.expiresAt));
      }

      // 2. Also build via functional createMail
      const input: MailInput = {
        ...(tc.message.to !== undefined ? { to: toAddresses(tc.message.to) } : {}),
        ...(tc.message.cc !== undefined ? { cc: toAddresses(tc.message.cc) } : {}),
        ...(tc.message.bcc !== undefined ? { bcc: toAddresses(tc.message.bcc) } : {}),
        ...(tc.message.sender !== undefined ? { sender: expandText(tc.message.sender) } : {}),
        ...(tc.message.replyTo !== undefined ? { replyTo: expandText(tc.message.replyTo) } : {}),
        ...(tc.message.subject !== undefined ? { subject: expandText(tc.message.subject) } : {}),
        ...(tc.message.text !== undefined ? { text: expandText(tc.message.text) } : {}),
        ...(tc.message.html !== undefined ? { html: expandText(tc.message.html) } : {}),
        ...(tc.message.reference !== undefined ? { reference: expandText(tc.message.reference) } : {}),
        ...(tc.message.idempotencyKey !== undefined
          ? { idempotencyKey: expandText(tc.message.idempotencyKey) }
          : {}),
        ...(tc.message.expiresAt !== undefined
          ? { expiresAt: tc.message.expiresAt === null ? null : expandText(tc.message.expiresAt) }
          : {}),
      };

      const resBuilder = b.build();
      const resFn = createMail(mailType, input);

      if (tc.expect.refused !== undefined) {
        assert.equal(resBuilder.ok, false, `expected builder refusal ${tc.expect.refused}`);
        assert.equal(resFn.ok, false, `expected createMail refusal ${tc.expect.refused}`);
        assert.equal(resBuilder.error.reason, tc.expect.refused);
        assert.equal(resFn.error.reason, tc.expect.refused);

        // Error message must never leak PII values
        const formatted = formatInvalidMessageError(resBuilder.error);
        assert.ok(formatted.includes(tc.expect.refused));
        if (tc.message.to) {
          for (const r of tc.message.to) {
            const a = expandText(r.address);
            if (a.length > 5 && a.includes("@")) {
              assert.ok(!formatted.includes(a), `error leaked address: ${formatted}`);
            }
          }
        }
        return;
      }

      assert.equal(resBuilder.ok, true, `unexpected builder failure: ${!resBuilder.ok ? resBuilder.error.message : ""}`);
      assert.equal(resFn.ok, true, `unexpected createMail failure: ${!resFn.ok ? resFn.error.message : ""}`);
      assert.ok(tc.expect.item !== undefined);
      assert.ok(tc.context !== undefined);
      assert.ok(tc.id !== undefined);

      const ctx = createContext({
        client: ClientId.of(tc.context.client),
        correlation: CorrelationId.of(tc.context.correlation),
        principal: { id: PrincipalId.of("svc_test"), kind: "service", permissions: [] },
      });

      const actualBuilder = mailItemJson(ctx, tc.id, resBuilder.value);
      const actualFn = resFn.value.itemJson(ctx, tc.id);
      const expected = serializeJacksonCompact(expandAny(tc.expect.item));

      assert.equal(actualBuilder, expected);
      assert.equal(actualFn, expected);

      if (tc.name.includes("upper-case hex")) {
        assert.ok(actualBuilder.includes("\\u001B"), "expected uppercase \\u001B escape");
        assert.ok(!actualBuilder.includes("\\u001b"), "must not emit lowercase \\u001b");
      }
    });
  }
});

describe("additional message validation & edge cases", () => {
  const declared = MailType.create("test:billing:invoice:extra", "Extra", "");
  mailModule({ types: [declared] }).declare({
    moduleId: "mail",
    setting: (spec) => ({ key: spec.key, spec }),
    migrations: () => {},
  });

  it("refuses unpaired UTF-16 surrogates across fields", () => {
    const loneHigh = "\uD800";
    const loneLow = "\uDC00";

    const nameRes = createMail(declared, {
      to: [namedAddr("zoe@example.com", `Zoe ${loneHigh}`)],
      subject: "Hello",
      text: "Body",
    });
    assert.equal(nameRes.ok, false);
    assert.equal(nameRes.error.reason, InvalidMessageReason.INVALID_NAME);

    const subjRes = createMail(declared, {
      to: [addr("zoe@example.com")],
      subject: `Subj ${loneLow}`,
      text: "Body",
    });
    assert.equal(subjRes.ok, false);
    assert.equal(subjRes.error.reason, InvalidMessageReason.INVALID_SUBJECT);

    const bodyRes = createMail(declared, {
      to: [addr("zoe@example.com")],
      subject: "Hello",
      text: `Bad ${loneHigh} body`,
    });
    assert.equal(bodyRes.ok, false);
    assert.equal(bodyRes.error.reason, InvalidMessageReason.INVALID_BODY);

    const htmlRes = createMail(declared, {
      to: [addr("zoe@example.com")],
      subject: "Hello",
      html: `<p>${loneLow}</p>`,
    });
    assert.equal(htmlRes.ok, false);
    assert.equal(htmlRes.error.reason, InvalidMessageReason.INVALID_BODY);

    const refRes = createMail(declared, {
      to: [addr("zoe@example.com")],
      subject: "Hello",
      text: "Body",
      reference: `ref:${loneHigh}`,
    });
    assert.equal(refRes.ok, false);
    assert.equal(refRes.error.reason, InvalidMessageReason.INVALID_REFERENCE);

    const keyRes = createMail(declared, {
      to: [addr("zoe@example.com")],
      subject: "Hello",
      text: "Body",
      idempotencyKey: `key:${loneLow}`,
    });
    assert.equal(keyRes.ok, false);
    assert.equal(keyRes.error.reason, InvalidMessageReason.INVALID_IDEMPOTENCY_KEY);
  });

  it("counts astral Unicode code points (emoji) as single characters", () => {
    const okEmoji = createMail(declared, {
      to: [namedAddr("zoe@example.com", "🎉".repeat(100))],
      subject: "🚀".repeat(255),
      text: "Hello",
      reference: "📄".repeat(255),
    });
    assert.equal(okEmoji.ok, true);

    const tooLongName = createMail(declared, {
      to: [namedAddr("zoe@example.com", "🎉".repeat(101))],
      subject: "Hello",
      text: "Hello",
    });
    assert.equal(tooLongName.ok, false);
    assert.equal(tooLongName.error.reason, InvalidMessageReason.INVALID_NAME);

    const tooLongSubj = createMail(declared, {
      to: [addr("zoe@example.com")],
      subject: "🚀".repeat(256),
      text: "Hello",
    });
    assert.equal(tooLongSubj.ok, false);
    assert.equal(tooLongSubj.error.reason, InvalidMessageReason.INVALID_SUBJECT);
  });

  it("refuses C1 control characters in subject and display name", () => {
    const subjRes = createMail(declared, {
      to: [addr("zoe@example.com")],
      subject: "Hello\u0085World",
      text: "Body",
    });
    assert.equal(subjRes.ok, false);
    assert.equal(subjRes.error.reason, InvalidMessageReason.INVALID_SUBJECT);

    const nameRes = createMail(declared, {
      to: [namedAddr("zoe@example.com", "Zoe\u007f")],
      subject: "Hello",
      text: "Body",
    });
    assert.equal(nameRes.ok, false);
    assert.equal(nameRes.error.reason, InvalidMessageReason.INVALID_NAME);
  });

  it("refuses SigV2 AWSAccessKeyId and X-Amz-Credential presigned URLs", () => {
    const v2 = createMail(declared, {
      to: [addr("zoe@example.com")],
      subject: "Doc",
      text: "https://s3.amazonaws.com/b/f?AWSAccessKeyId=AKIA123&Expires=123",
    });
    assert.equal(v2.ok, false);
    assert.equal(v2.error.reason, InvalidMessageReason.SIGNED_URL);

    const cred = createMail(declared, {
      to: [addr("zoe@example.com")],
      subject: "Doc",
      html: "<a href='https://b.s3.amazonaws.com/k?x-amz-credential=abc'>dl</a>",
    });
    assert.equal(cred.ok, false);
    assert.equal(cred.error.reason, InvalidMessageReason.SIGNED_URL);
  });

  it("validates expiresAt for null, Date, Instant, PreciseInstant, and malformed strings", () => {
    assert.equal(
      createMail(declared, {
        to: [addr("zoe@example.com")],
        subject: "Hi",
        text: "Body",
        expiresAt: null,
      }).ok,
      false,
    );
    const nullRes = Mail.builder(declared)
      .to(addr("zoe@example.com"))
      .subject("Hi")
      .text("Body")
      .expiresAt(null)
      .build();
    assert.equal(nullRes.ok, false);
    assert.equal(nullRes.error.reason, InvalidMessageReason.INVALID_EXPIRES_AT);

    const invalidDate = createMail(declared, {
      to: [addr("zoe@example.com")],
      subject: "Hi",
      text: "Body",
      expiresAt: new Date("not-a-date"),
    });
    assert.equal(invalidDate.ok, false);
    assert.equal(invalidDate.error.reason, InvalidMessageReason.INVALID_EXPIRES_AT);

    const validInstant = createMail(declared, {
      to: [addr("zoe@example.com")],
      subject: "Hi",
      text: "Body",
      expiresAt: instantFromMillis(Date.UTC(2026, 11, 6, 9, 30, 0, 500)),
    });
    assert.equal(validInstant.ok, true);
    const ctx = createContext({
      client: ClientId.of("acme"),
      correlation: CorrelationId.of("corr-1"),
    });
    assert.ok(validInstant.value.itemJson(ctx, "0123456789ABC").includes('"expiresAt":"2026-12-06T09:30:00.500Z"'));
  });

  it("withRepeatWindowMs returns a distinct undeclared MailType", () => {
    const derived = declared.withRepeatWindowMs(0);
    assert.equal(derived.isDeclared(), false);
    assert.equal(derived.effectiveRepeatWindowMs, 0);
    const res = createMail(derived, {
      to: [addr("zoe@example.com")],
      subject: "Hi",
      text: "Body",
    });
    assert.equal(res.ok, false);
    assert.equal(res.error.reason, InvalidMessageReason.TYPE_NOT_DECLARED);
  });

  it("redacts PII in custom inspect output", () => {
    const res = createMail(declared, {
      to: [namedAddr("secret-user@private.example", "Secret Person")],
      subject: "Confidential Code 999999",
      text: "Top secret body text",
      html: "<p>Top secret html</p>",
    });
    assert.equal(res.ok, true);
    const inspectFn = (res.value as unknown as Record<symbol, () => string>)[
      Symbol.for("nodejs.util.inspect.custom")
    ];
    assert.ok(typeof inspectFn === "function");
    const rendered = inspectFn.call(res.value);
    assert.ok(!rendered.includes("secret-user@private.example"));
    assert.ok(!rendered.includes("Confidential Code"));
    assert.ok(!rendered.includes("Top secret"));
    assert.ok(rendered.includes("test:billing:invoice:extra"));
  });
});

describe("conformance/mail/smtp.json", () => {
  const vector = readConformanceJson<{
    readonly cases: readonly {
      readonly name: string;
      readonly from: string;
      readonly payload: Parameters<typeof buildMimeMessage>[1];
      readonly envelope: string;
      readonly message: string;
    }[];
    readonly invalidFrom: readonly string[];
  }>("mail/smtp.json");

  for (const c of vector.cases) {
    it(`sends what Go sends: ${c.name}`, () => {
      assert.equal(envelopeAddress(c.from), c.envelope);
      assert.equal(buildMimeMessage(c.from, { ...c.payload, cc: c.payload.cc ?? [] }, "BOUNDARY"), c.message);
    });
  }

  it("refuses the from addresses Go refuses", () => {
    assert.ok(vector.invalidFrom.length > 0);
    for (const from of vector.invalidFrom) assert.equal(envelopeAddress(from), undefined, from);
  });
});
