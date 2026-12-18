import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  App,
  ClientId,
  CorrelationId,
  PrincipalId,
  createContext,
  formatStartupError,
  memoryEnvironment,
  memoryFileSystem,
  memoryLogger,
  ok,
} from "@seroni/core";
import { FakeClock } from "@seroni/testing";
import { OUTBOX_MIGRATIONS } from "@seroni/usecase";
import {
  DEFAULT_REPEAT_WINDOW_MS,
  InvalidMessageReason,
  MAX_REPEAT_WINDOW_MS,
  MailDriver,
  MailType,
  addr,
  checkMailTypesForApplication,
  createMail,
  defineMailType,
  mailModule,
  mailTypeSyncPath,
  namedAddr,
  type MailSender,
} from "../src/index.ts";

const outboxStubModule = {
  id: "outbox",
  declare(d: { migrations(migs: typeof OUTBOX_MIGRATIONS): void }): void {
    d.migrations(OUTBOX_MIGRATIONS);
  },
};

describe("MailModule, settings, sync definitions, and log driver", () => {
  it("builds mail type sync payloads and path", () => {
    const invoice = defineMailType(
      "orders:billing:invoice:issued",
      "Invoice issued",
      "Sent when an invoice is issued.",
      { repeatWindowMs: 60 * 60 * 1000 },
    );
    const otp = defineMailType("orders:auth:code:sent", "Sign-in code", "", {
      repeatWindowMs: 0,
    });
    const receipt = defineMailType("orders:billing:receipt:sent", "Receipt");

    assert.equal(receipt.effectiveRepeatWindowMs, DEFAULT_REPEAT_WINDOW_MS);
    assert.equal(mailTypeSyncPath("orders"), "/api/applications/orders/mail-types/sync");

    const app = App.declare({
      name: "orders",
      fs: memoryFileSystem({}),
      env: memoryEnvironment({ APP_ENV: "test" }),
    });
    const declared = app.module(mailModule({ types: [invoice, otp, receipt] }));
    const defs = declared.mailTypeDefinitions();

    assert.deepEqual(defs, {
      mailTypes: [
        {
          code: "orders:billing:invoice:issued",
          name: "Invoice issued",
          description: "Sent when an invoice is issued.",
          repeatWindowSeconds: 3600,
        },
        {
          code: "orders:auth:code:sent",
          name: "Sign-in code",
          repeatWindowSeconds: 0,
        },
        {
          code: "orders:billing:receipt:sent",
          name: "Receipt",
          repeatWindowSeconds: 600,
        },
      ],
    });
    // Empty description must be omitted from JSON
    assert.equal("description" in defs.mailTypes[1]!, false);

    const problems = checkMailTypesForApplication([invoice, defineMailType("other:a:b:c", "Other")], "orders");
    assert.equal(problems.length, 1);
    assert.equal(problems[0]!.key, "other:a:b:c");
  });

  it("collects all type and driver startup problems at once", async () => {
    const badCode = defineMailType("orders:only:three", "Bad code");
    const foreign = defineMailType("other:billing:invoice:issued", "Foreign");
    const blankName = defineMailType("orders:billing:invoice:blank", "   ");
    const negWindow = defineMailType("orders:billing:invoice:neg", "Neg", "", {
      repeatWindowMs: -1,
    });
    const hugeWindow = defineMailType("orders:billing:invoice:huge", "Huge", "", {
      repeatWindowMs: MAX_REPEAT_WINDOW_MS + 1,
    });
    const dup1 = defineMailType("orders:billing:invoice:dup", "Dup 1");
    const dup2 = defineMailType("orders:billing:invoice:dup", "Dup 2");

    const app = App.declare({
      name: "orders",
      fs: memoryFileSystem({}),
      env: memoryEnvironment({ APP_ENV: "production", MAIL_DRIVER: "log" }),
    });
    const decl = app.module(
      mailModule({ types: [badCode, foreign, blankName, negWindow, hugeWindow, dup1, dup2] }),
    );
    const cfg = await app.configure();
    assert.equal(cfg.ok, true);

    const built = decl.build(cfg.value.boot);
    assert.equal(built.ok, false);
    const text = formatStartupError(built.error);
    assert.equal(built.error.problems.length, 7, `expected 7 problems, got:\n${text}`);
    assert.ok(text.includes("four segments"));
    assert.ok(text.includes("application's code 'orders'"));
    assert.ok(text.includes("name is blank"));
    assert.ok(text.includes("repeat window"));
    assert.ok(text.includes("two message types have the code"));
    assert.ok(text.includes("local or test"));
  });

  it("defaults to log in local/test and platform in production (refusing missing outbox/db)", async () => {
    const t = defineMailType("orders:billing:invoice:issued", "Invoice");

    // local -> log
    const localApp = App.declare({
      name: "orders",
      fs: memoryFileSystem({}),
      env: memoryEnvironment({ APP_ENV: "local" }),
      logger: memoryLogger(),
    });
    const localDecl = localApp.module(mailModule({ types: [t] }));
    const localCfg = await localApp.configure();
    assert.equal(localCfg.ok, true);
    const localMails = localDecl.build(localCfg.value.boot);
    assert.equal(localMails.ok, true);
    assert.equal(localMails.value.driver, MailDriver.LOG);

    // production -> platform (fails without outbox & db)
    const prodApp = App.declare({
      name: "orders",
      fs: memoryFileSystem({}),
      env: memoryEnvironment({ APP_ENV: "production" }),
    });
    const prodDecl = prodApp.module(mailModule({ types: [t] }));
    const prodCfg = await prodApp.configure();
    assert.equal(prodCfg.ok, true);
    const prodMails = prodDecl.build(prodCfg.value.boot);
    assert.equal(prodMails.ok, false);
    assert.ok(formatStartupError(prodMails.error).includes("outbox"));
  });

  it("validates smtp settings at startup (host, port, from, tls=none in production), and needs no outbox", async () => {
    const t = defineMailType("orders:billing:invoice:issued", "Invoice");
    const app = App.declare({
      name: "orders",
      fs: memoryFileSystem({}),
      env: memoryEnvironment({
        APP_ENV: "production",
        MAIL_DRIVER: "smtp",
        MAIL_SMTP_PORT: "0",
        MAIL_SMTP_FROM: "not-an-email",
        MAIL_SMTP_TLS: "none",
      }),
    });
    const decl = app.module(mailModule({ types: [t] }));
    const cfg = await app.configure();
    assert.equal(cfg.ok, true);

    const built = decl.build(cfg.value.boot);
    assert.equal(built.ok, false);
    const keys = built.error.problems.map((p) => p.key);
    assert.ok(!keys.includes("mail.driver"), "smtp writes no outbox row: no outbox and no database are needed");
    assert.equal(built.error.problems.length, 4, formatStartupError(built.error));
    assert.ok(keys.includes("mail.smtp.host"));
    assert.ok(keys.includes("mail.smtp.port"));
    assert.ok(keys.includes("mail.smtp.from"));
    assert.ok(keys.includes("mail.smtp.tls"));
  });

  it("custom needs a sender given in code, a sender needs custom, and custom is allowed in production", async () => {
    const t = defineMailType("orders:billing:invoice:issued", "Invoice");
    const sender: MailSender = { send: async () => ok(undefined) };
    const build = async (driver: string, withSender: boolean) => {
      const app = App.declare({
        name: "orders",
        fs: memoryFileSystem({}),
        env: memoryEnvironment({ APP_ENV: "production", MAIL_DRIVER: driver }),
      });
      app.module(outboxStubModule);
      const decl = app.module(mailModule({ types: [t] }));
      const cfg = await app.configure();
      assert.ok(cfg.ok);
      return decl.build(cfg.value.boot, undefined, withSender ? { sender } : {});
    };

    const missing = await build("custom", false);
    assert.ok(!missing.ok);
    assert.equal(missing.error.problems.length, 1, formatStartupError(missing.error));
    assert.equal(missing.error.problems[0]!.key, "mail.driver");
    assert.match(missing.error.problems[0]!.message, /pass sender to MailDeclared\.build/);

    const unwanted = await build("platform", true);
    assert.ok(!unwanted.ok);
    assert.ok(
      unwanted.error.problems.some((p) => p.key === "mail.driver" && /a sender is given in code, but mail.driver is platform/.test(p.message)),
      formatStartupError(unwanted.error),
    );

    const custom = await build("custom", true);
    assert.ok(custom.ok, custom.ok ? "" : formatStartupError(custom.error));
    assert.equal(custom.value.driver, MailDriver.CUSTOM);
  });

  it("supports MailBuildOptions.application override", async () => {
    const t = defineMailType("billing:invoicing:invoice:issued", "Invoice");
    const app = App.declare({
      name: "orders-service",
      fs: memoryFileSystem({}),
      env: memoryEnvironment({ APP_ENV: "test" }),
      logger: memoryLogger(),
    });
    const decl = app.module(mailModule({ types: [t] }));
    const cfg = await app.configure();
    assert.equal(cfg.ok, true);

    assert.equal(decl.build(cfg.value.boot).ok, false);
    const okRes = decl.build(cfg.value.boot, undefined, { application: "billing" });
    assert.equal(okRes.ok, true);
  });

  it("log driver logs message metadata + text + html_bytes (never raw HTML) and increments metric once", async () => {
    const clock = FakeClock.atIso("2026-12-10T10:00:00Z");
    const logger = memoryLogger(clock);
    const t = defineMailType("orders:billing:invoice:issued", "Invoice issued");
    const otherAppType = defineMailType("orders:billing:invoice:other", "Other");
    // Declare otherAppType on a *different* module so it is globally marked declared,
    // but NOT declared on this Mails instance!
    mailModule({ types: [otherAppType] }).declare({
      moduleId: "mail",
      setting: (spec) => ({ key: spec.key, spec }),
      migrations: () => {},
    });

    const app = App.declare({
      name: "orders",
      fs: memoryFileSystem({}),
      env: memoryEnvironment({ APP_ENV: "test" }),
      clock,
      logger,
    });
    const decl = app.module(mailModule({ types: [t] }));
    const cfg = await app.configure();
    assert.equal(cfg.ok, true);
    const mailsRes = decl.build(cfg.value.boot);
    assert.equal(mailsRes.ok, true);
    const mails = mailsRes.value;

    const ctx = createContext({
      client: ClientId.of("acme"),
      correlation: CorrelationId.of("corr-log-1"),
      principal: { id: PrincipalId.of("usr_1"), kind: "user", permissions: [] },
    });

    // Reject type declared on another module
    const foreignMsg = createMail(otherAppType, {
      to: [addr("zoe@example.com")],
      subject: "Foreign",
      text: "Body",
    });
    assert.equal(foreignMsg.ok, true);
    const refused = mails.mail(ctx, foreignMsg.value);
    assert.equal(refused.ok, false);
    assert.equal(refused.error.kind, "invalid-message");
    if (refused.error.kind === "invalid-message") {
      assert.equal(refused.error.reason, InvalidMessageReason.TYPE_NOT_DECLARED);
    }

    // Build and send with log driver
    const htmlBody = "<p>Secret HTML <b>markup</b> €</p>";
    const msgRes = createMail(t, {
      to: [namedAddr("zoe@example.com", "Zoe")],
      cc: [addr("cc@example.com")],
      bcc: [addr("bcc@example.com")],
      subject: "Your invoice",
      text: "Plain text body",
      html: htmlBody,
    });
    assert.equal(msgRes.ok, true);

    const stepRes = mails.mail(ctx, msgRes.value);
    assert.equal(stepRes.ok, true);
    assert.equal(stepRes.value.item, undefined);
    // Calling afterCommit twice only logs & counts once
    stepRes.value.afterCommit();
    stepRes.value.afterCommit();

    // Also test sendAlone on log driver
    const aloneRes = await mails.sendAlone(ctx, msgRes.value);
    assert.equal(aloneRes.ok, true);

    const logEntries = logger.records.filter((r) => r.msg === "mail not sent (mail.driver=log)");
    assert.equal(logEntries.length, 2);
    const first = logEntries[0]!;
    assert.equal(first.fields["mail_type"], "orders:billing:invoice:issued");
    assert.equal(first.fields["client"], "acme");
    assert.equal(first.fields["to"], "zoe@example.com");
    assert.equal(first.fields["cc"], "cc@example.com");
    assert.equal(first.fields["bcc"], "bcc@example.com");
    assert.equal(first.fields["subject"], "Your invoice");
    assert.equal(first.fields["text"], "Plain text body");
    assert.equal(first.fields["html_bytes"], Buffer.byteLength(htmlBody, "utf8"));
    assert.ok(!JSON.stringify(first).includes("Secret HTML"));

    // Verify metric fw_mail_messages_total{type} == 2
    const snap = cfg.value.boot.metrics.snapshot();
    const fam = snap.families.find((f) => f.name === "fw_mail_messages_total");
    assert.ok(fam !== undefined);
    assert.equal(fam.series.length, 1);
    const s = fam.series[0]!;
    assert.equal(s.kind, "counter");
    if (s.kind === "counter") {
      assert.equal(s.labels["type"], "orders:billing:invoice:issued");
      assert.equal(s.value, 2);
    }
  });
});
