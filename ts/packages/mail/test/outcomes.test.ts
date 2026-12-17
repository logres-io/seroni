import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MAIL_BOUNCED_EVENT,
  MAIL_COMPLAINED_EVENT,
  MAIL_DELIVERED_EVENT,
  MAIL_DROPPED_EVENT,
  MAIL_OUTCOME_EVENTS,
  MAIL_OUTCOME_PATTERN,
  MAIL_OUTCOMES_ENDPOINT,
  MAIL_SENT_EVENT,
  MAIL_TYPE_PAUSED_EVENT,
  MAIL_TYPE_RESUMED_EVENT,
  MailDropReason,
  formatMailOutcomeParseError,
  knownDropReason,
  mailOutcomeDelivery,
  mailOutcomeEventType,
  mailOutcomeToDataJson,
  mailOutcomesSubscription,
  mailOutcomesSubscriptionCode,
  parseMailDropReason,
  parseMailOutcome,
  type MailOutcome,
} from "../src/index.ts";

describe("mail outcome events (contract section 9)", () => {
  const sampleDelivery = {
    messageId: "0ABCDEFGHJKM1",
    mailType: "orders:billing:invoice:issued",
    reference: "invoice:inv_1",
    clientCode: "acme",
    recipient: "zoe@example.com",
  } as const;

  it("declares all seven event types in contract order", () => {
    assert.equal(MAIL_OUTCOME_PATTERN, "platform:mail:*");
    assert.equal(MAIL_OUTCOMES_ENDPOINT, "mail-outcomes");
    assert.deepEqual(MAIL_OUTCOME_EVENTS, [
      MAIL_SENT_EVENT,
      MAIL_DELIVERED_EVENT,
      MAIL_BOUNCED_EVENT,
      MAIL_COMPLAINED_EVENT,
      MAIL_DROPPED_EVENT,
      MAIL_TYPE_PAUSED_EVENT,
      MAIL_TYPE_RESUMED_EVENT,
    ]);
  });

  it("round-trips every MailOutcome variant through JSON", () => {
    const outcomes: readonly MailOutcome[] = [
      { kind: "sent", delivery: sampleDelivery },
      { kind: "delivered", delivery: sampleDelivery },
      { kind: "bounced", delivery: sampleDelivery, permanent: true },
      { kind: "bounced", delivery: sampleDelivery, permanent: false },
      { kind: "complained", delivery: sampleDelivery },
      { kind: "dropped", delivery: sampleDelivery, reason: MailDropReason.REPEAT },
      { kind: "dropped", delivery: sampleDelivery, reason: "FUTURE_PLATFORM_REASON" },
      { kind: "type-paused", mailType: "orders:billing:invoice:issued", clientCode: "acme" },
      { kind: "type-paused", mailType: "orders:billing:invoice:issued" },
      { kind: "type-resumed", mailType: "orders:billing:invoice:issued", clientCode: "acme" },
      { kind: "type-resumed", mailType: "orders:billing:invoice:issued" },
    ];

    for (const expected of outcomes) {
      const eventType = mailOutcomeEventType(expected);
      const data = mailOutcomeToDataJson(expected);
      const parsed = parseMailOutcome(eventType, data);
      assert.equal(parsed.ok, true, `failed to parse ${eventType}`);
      assert.deepEqual(parsed.value, expected);
    }
  });

  it("defaults absent or null permanent to false on bounced events", () => {
    const res = parseMailOutcome(MAIL_BOUNCED_EVENT, {
      messageId: "0ABCDEFGHJKM1",
      type: "orders:billing:invoice:issued",
      recipient: "zoe@example.com",
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.value, {
      kind: "bounced",
      delivery: {
        messageId: "0ABCDEFGHJKM1",
        mailType: "orders:billing:invoice:issued",
        recipient: "zoe@example.com",
      },
      permanent: false,
    });
    assert.equal(mailOutcomeDelivery(res.value!)?.recipient, "zoe@example.com");
  });

  it("recognizes all six known drop reasons and tolerates unknown future reasons", () => {
    for (const reason of Object.values(MailDropReason)) {
      assert.equal(parseMailDropReason(reason), reason);
      const outcome: MailOutcome = { kind: "dropped", delivery: sampleDelivery, reason };
      assert.equal(knownDropReason(outcome), reason);
    }
    assert.equal(parseMailDropReason("NEW_REASON"), undefined);
    const future: MailOutcome = { kind: "dropped", delivery: sampleDelivery, reason: "NEW_REASON" };
    assert.equal(knownDropReason(future), undefined);
    assert.equal(knownDropReason({ kind: "sent", delivery: sampleDelivery }), undefined);
  });

  it("acknowledges unknown future platform:mail:* event types as ok(undefined)", () => {
    const res = parseMailOutcome("platform:mail:delivery:deferred", { anything: 123 });
    assert.equal(res.ok, true);
    assert.equal(res.value, undefined);
  });

  it("rejects malformed or wrong-typed payloads without leaking recipient PII", () => {
    const nonObj = parseMailOutcome(MAIL_SENT_EVENT, "not-an-object");
    assert.equal(nonObj.ok, false);

    const missingRecipient = parseMailOutcome(MAIL_SENT_EVENT, {
      messageId: "id1",
      type: "orders:billing:invoice:issued",
    });
    assert.equal(missingRecipient.ok, false);
    assert.ok(formatMailOutcomeParseError(missingRecipient.error).includes("recipient"));

    const wrongPermanent = parseMailOutcome(MAIL_BOUNCED_EVENT, {
      messageId: "id1",
      type: "orders:billing:invoice:issued",
      recipient: "secret-user@example.com",
      permanent: "yes",
    });
    assert.equal(wrongPermanent.ok, false);
    const errText = formatMailOutcomeParseError(wrongPermanent.error);
    assert.ok(errText.includes("permanent"));
    assert.ok(!errText.includes("secret-user@example.com"));

    const wrongClientCode = parseMailOutcome(MAIL_TYPE_PAUSED_EVENT, {
      type: "orders:billing:invoice:issued",
      clientCode: 42,
    });
    assert.equal(wrongClientCode.ok, false);

    const missingReason = parseMailOutcome(MAIL_DROPPED_EVENT, {
      messageId: "id1",
      type: "orders:billing:invoice:issued",
      recipient: "zoe@example.com",
    });
    assert.equal(missingReason.ok, false);
  });

  it("computes mail outcomes subscription codes and definitions", () => {
    assert.equal(mailOutcomesSubscriptionCode("mail-outcomes"), "mail-outcomes");
    assert.equal(mailOutcomesSubscriptionCode("billing"), "mail-outcomes-billing");
    assert.equal(mailOutcomesSubscriptionCode("billing.mail"), "mail-outcomes-billing-mail");

    const sub = mailOutcomesSubscription("/fc/", "billing.mail");
    assert.equal(sub.code, "mail-outcomes-billing-mail");
    assert.equal(sub.target, "/fc/dispatch/billing.mail");
    assert.deepEqual(sub.eventTypes, MAIL_OUTCOME_EVENTS);
  });
});
