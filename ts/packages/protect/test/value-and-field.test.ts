import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inspect } from "node:util";
import { jsonLogger, memoryLogger, textLogger } from "@seroni/core";
import {
  DEFAULT_KEY_NAME,
  KeyRing,
  MAX_KEYS,
  MAX_LABEL_LENGTH,
  ProtectedField,
  ProtectedValue,
  REDACTED,
  isValidFieldLabel,
  isValidKid,
  isWellFormedText,
  protectErrorToServiceError,
} from "../src/index.ts";

describe("ProtectedValue leak prevention and constant-time equality", () => {
  const secretText = "8001015009087-SENSITIVE-PII";
  const val = ProtectedValue.of(secretText);

  it("redacts across string conversion, template literals, valueOf, and util.inspect", () => {
    assert.equal(val.toString(), REDACTED);
    assert.equal(String(val), REDACTED);
    assert.equal(`${val}`, REDACTED);
    assert.equal(val.valueOf(), REDACTED);
    assert.equal(inspect(val), REDACTED);

    const inspectedObj = inspect({ id: "cus_1", identityNumber: val });
    assert.equal(inspectedObj.includes(secretText), false);
    assert.equal(inspectedObj.includes(REDACTED), true);
  });

  it("refuses JSON.stringify both directly and when nested in an object/array without leaking", () => {
    assert.throws(
      () => JSON.stringify(val),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes(secretText), false);
        assert.match(err.message, /not serialisable/);
        return true;
      },
    );

    assert.throws(
      () => JSON.stringify({ customer: { id: "cus_1", ssn: val } }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes(secretText), false);
        return true;
      },
    );

    assert.throws(
      () => JSON.stringify([val]),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes(secretText), false);
        return true;
      },
    );
  });

  it("exposes no enumerable or own properties", () => {
    assert.deepEqual(Object.keys(val), []);
    assert.deepEqual(Object.entries(val), []);
    assert.deepEqual(Object.getOwnPropertyNames(val), []);
    assert.deepEqual({ ...val }, {});
  });

  it("never leaks plaintext through @seroni/core loggers", () => {
    const lines: string[] = [];
    const jlog = jsonLogger({ write: (line) => lines.push(line) });
    const tlog = textLogger({ write: (line) => lines.push(line) });
    const mlog = memoryLogger();

    jlog.info("customer loaded", { ssn: val, nested: { ssn: val } });
    tlog.info("customer loaded", { ssn: val, nested: { ssn: val } });
    mlog.info("customer loaded", { ssn: val, nested: { ssn: val } });

    for (const line of lines) {
      assert.equal(line.includes(secretText), false, `logger leaked plaintext: ${line}`);
    }
    const serializedRecords = JSON.stringify(mlog.records);
    assert.equal(serializedRecords.includes(secretText), false);
  });

  it("reveals plaintext only through reveal() and compares in constant time", () => {
    assert.equal(val.reveal(), secretText);
    assert.equal(val.isEmpty(), false);
    assert.equal(ProtectedValue.of("").isEmpty(), true);

    assert.equal(val.equals(ProtectedValue.of(secretText)), true);
    assert.equal(val.equals(ProtectedValue.of("8001015009088-SENSITIVE-PII")), false);
    assert.equal(val.equals(ProtectedValue.of("")), false);
    assert.equal(ProtectedValue.of("").equals(ProtectedValue.of("")), true);
  });

  it("detects well-formed Unicode text vs unpaired surrogates", () => {
    assert.equal(isWellFormedText("hello"), true);
    assert.equal(isWellFormedText("Zoë Müller, 東京 🚀"), true);
    assert.equal(isWellFormedText(""), true);
    assert.equal(isWellFormedText("\ud800"), false);
    assert.equal(isWellFormedText("bad-\udfff-text"), false);
  });
});

describe("ProtectedField and KeyRing helpers", () => {
  it("validates field labels per contract §3", () => {
    assert.equal(isValidFieldLabel("customer.identity-number"), true);
    assert.equal(isValidFieldLabel("bank-2.account-number.v2"), true);
    assert.equal(isValidFieldLabel(""), false);
    assert.equal(isValidFieldLabel("single"), false);
    assert.equal(isValidFieldLabel("Customer.email"), false);
    assert.equal(isValidFieldLabel("customer.email."), false);
    assert.equal(isValidFieldLabel(".customer.email"), false);
    assert.equal(isValidFieldLabel("customer.email_1"), false);
    assert.equal(isValidFieldLabel("customer..email"), false);

    const exact100 = `a.${"b".repeat(MAX_LABEL_LENGTH - 2)}`;
    assert.equal(exact100.length, MAX_LABEL_LENGTH);
    assert.equal(isValidFieldLabel(exact100), true);

    const over100 = `a.${"b".repeat(MAX_LABEL_LENGTH - 1)}`;
    assert.equal(over100.length, MAX_LABEL_LENGTH + 1);
    assert.equal(isValidFieldLabel(over100), false);

    const emailField = ProtectedField.of("customer.email").withNormalise((s) =>
      s.trim().toLowerCase(),
    );
    assert.equal(emailField.label, "customer.email");
    assert.equal(emailField.normalise("  Zoe@Example.COM "), "zoe@example.com");
    assert.equal(emailField.labelProblem(), null);
    assert.equal(ProtectedField.of("Bad").labelProblem() !== null, true);
  });

  it("validates kids and KeyRing rotate / retire / redaction", () => {
    assert.equal(isValidKid("k1"), true);
    assert.equal(isValidKid("2026"), true);
    assert.equal(isValidKid("erased"), false);
    assert.equal(isValidKid("K1"), false);
    assert.equal(isValidKid("k-1"), false);
    assert.equal(isValidKid(""), false);
    assert.equal(isValidKid("a".repeat(17)), false);

    let ring = KeyRing.generate();
    assert.equal(ring.size, 1);
    assert.equal(ring.currentKid.length, 12);
    const firstKid = ring.currentKid;

    // Redaction: raw key material never leaks in toString / toJSON / inspect
    const rawEncoded = ring.encode();
    const rawKeyMaterial = rawEncoded.split(":")[1]!;
    assert.equal(ring.toString().includes(rawKeyMaterial), false);
    assert.equal(JSON.stringify(ring).includes(rawKeyMaterial), false);
    assert.equal(inspect(ring).includes(rawKeyMaterial), false);
    assert.equal(ring.toString().includes(firstKid), true);

    // Rotate up to MAX_KEYS (16), 17th fails
    for (let i = 1; i < MAX_KEYS; i++) {
      const next = ring.rotate();
      assert.equal(next.ok, true);
      ring = next.value;
    }
    assert.equal(ring.size, MAX_KEYS);
    assert.equal(ring.rotate().ok, false);

    // Retire oldest key
    const retired = ring.retire(firstKid);
    assert.equal(retired.ok, true);
    assert.equal(retired.value.size, MAX_KEYS - 1);
    assert.equal(retired.value.hasKid(firstKid), false);

    // Cannot retire missing key or sole remaining key
    assert.equal(retired.value.retire("nonexistent").ok, false);
    const single = KeyRing.generate();
    assert.equal(single.retire(single.currentKid).ok, false);
  });

  it("maps ProtectError to caller-safe ServiceError", () => {
    const unavail = protectErrorToServiceError({
      kind: "unavailable",
      code: "UNAVAILABLE",
      client: "acme",
      reason: "store down",
      message: "client 'acme' data key is unavailable: store down",
    });
    assert.equal(unavail.httpStatus, 503);
    assert.equal(unavail.code, "DATA_PROTECTION_UNAVAILABLE");

    const erased = protectErrorToServiceError({
      kind: "erased",
      code: "ERASED",
      client: "acme",
      message: "ERASED: client 'acme' data key was destroyed",
    });
    assert.equal(erased.httpStatus, 410);
    assert.equal(erased.code, "ERASED");

    assert.equal(DEFAULT_KEY_NAME, "data-key");
  });
});
