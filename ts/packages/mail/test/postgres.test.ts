import assert from "node:assert/strict";
import net from "node:net";
import { after, before, describe, it } from "node:test";
import {
  App,
  ClientId,
  CorrelationId,
  PrincipalId,
  createContext,
  err,
  eventTypeCode,
  memoryEnvironment,
  memoryFileSystem,
  memoryLogger,
  ok,
  useCaseName,
  withActiveSpan,
  type ActiveSpan,
  type MetricsSnapshot,
} from "@seroni/core";
import { runMigrations, withTransaction, type DbError } from "@seroni/db";
import {
  FakeClock,
  acquireTestPostgres,
  createIsolatedDatabase,
  type IsolatedDatabase,
} from "@seroni/testing";
import {
  Events,
  Grant,
  OUTBOX_MIGRATIONS,
  OUTBOX_MIGRATION_SET,
  UseCaseRunner,
  auditNone,
  emit,
  type DomainEvent,
  type UseCase,
} from "@seroni/usecase";
import {
  MailDriver,
  addr,
  andMail,
  createMail,
  defineMailType,
  mailItemJson,
  mailModule,
  namedAddr,
  processPendingMailBatch,
  writtenMail,
  type MailStep,
} from "../src/index.ts";

const outboxMigrationModule = {
  id: "outbox",
  declare(d: { migrations(migs: typeof OUTBOX_MIGRATIONS): void }): void {
    d.migrations(OUTBOX_MIGRATIONS);
  },
};

interface CapturedSmtp {
  readonly commands: string[];
  data: string;
}

function startMockSmtp(opts?: { readonly rejectRcpt?: boolean }): Promise<{
  readonly port: number;
  readonly captured: CapturedSmtp;
  close(): Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const captured: CapturedSmtp = { commands: [], data: "" };
    const server = net.createServer((socket) => {
      socket.write("220 mock-smtp.local ESMTP ready\r\n");
      let buf = "";
      let inData = false;
      let dataBuf = "";

      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let idx = buf.indexOf("\n");
        while (idx !== -1) {
          const rawLine = buf.slice(0, idx + 1);
          buf = buf.slice(idx + 1);

          if (inData) {
            if (rawLine === ".\r\n" || rawLine === ".\n") {
              captured.data = dataBuf;
              inData = false;
              socket.write("250 Queued\r\n");
            } else {
              dataBuf += rawLine;
            }
          } else {
            const trimmed = rawLine.replace(/\r?\n$/, "");
            captured.commands.push(trimmed);
            const upper = trimmed.toUpperCase();
            if (upper.startsWith("EHLO")) {
              socket.write("250-mock-smtp.local\r\n250 AUTH PLAIN\r\n");
            } else if (upper.startsWith("AUTH PLAIN")) {
              socket.write("235 Authentication succeeded\r\n");
            } else if (upper.startsWith("MAIL FROM:")) {
              socket.write("250 OK\r\n");
            } else if (upper.startsWith("RCPT TO:")) {
              if (opts?.rejectRcpt) {
                socket.write("550 User unknown\r\n");
              } else {
                socket.write("250 OK\r\n");
              }
            } else if (upper === "DATA") {
              inData = true;
              dataBuf = "";
              socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
            } else if (upper === "QUIT") {
              socket.write("221 Bye\r\n");
              socket.end();
              return;
            } else {
              socket.write("500 Unknown command\r\n");
            }
          }
          idx = buf.indexOf("\n");
        }
      });
    });

    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("failed to bind mock SMTP server"));
        return;
      }
      resolve({
        port: address.port,
        captured,
        close: () => new Promise<void>((res) => server.close(() => res())),
      });
    });
  });
}

function sentCount(snap: MetricsSnapshot): number {
  const fam = snap.families.find((f) => f.name === "fw_mail_messages_total");
  return (fam?.series ?? []).reduce((n, s) => n + (s.kind === "counter" ? s.value : 0), 0);
}

describe("PostgreSQL 18 outbox & standalone SMTP integration", () => {
  let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;

  before(async () => {
    pg = await acquireTestPostgres();
  });

  after(() => {
    pg?.release();
  });

  async function freshDb(): Promise<IsolatedDatabase> {
    const iso = await createIsolatedDatabase(pg.baseUrl);
    const applied = await runMigrations(iso.db, [OUTBOX_MIGRATION_SET]);
    assert.equal(applied.ok, true, !applied.ok ? applied.error.problems[0]?.message : "");
    return iso;
  }

  it("platform driver writes MAIL outbox rows via sendAlone and send (respecting rollback), redacting PII from logs", async () => {
    const iso = await freshDb();
    try {
      const clock = FakeClock.atIso("2026-12-12T12:00:00Z");
      const logger = memoryLogger(clock);
      const invoiceIssued = defineMailType(
        "orders:billing:invoice:issued",
        "Invoice issued",
        "Sent when an invoice is issued.",
      );

      const app = App.declare({
        name: "orders",
        fs: memoryFileSystem({}),
        env: memoryEnvironment({ APP_ENV: "test", MAIL_DRIVER: "platform" }),
        clock,
        logger,
      });
      app.module(outboxMigrationModule);
      const decl = app.module(mailModule({ types: [invoiceIssued] }));
      const cfg = await app.configure();
      assert.equal(cfg.ok, true);

      const mailsRes = decl.build(cfg.value.boot, iso.db);
      assert.equal(mailsRes.ok, true);
      const mails = mailsRes.value;
      assert.equal(mails.driver, MailDriver.PLATFORM);

      const cx = createContext({
        client: ClientId.of("acme"),
        correlation: CorrelationId.of("corr-pg-1"),
        principal: { id: PrincipalId.of("usr_1"), kind: "user", permissions: [] },
      });

      const msgRes = createMail(invoiceIssued, {
        to: [namedAddr("alice@private.example", "Alice")],
        cc: [addr("cc@private.example")],
        replyTo: "support@orders.example",
        subject: "Secret Invoice #99",
        text: "Total due: 42.00",
        html: "<p>Total due: 42.00</p>",
        reference: "invoice:inv_99",
      });
      assert.equal(msgRes.ok, true);

      // 1. sendAlone commits
      const aloneRes = await mails.sendAlone(cx, msgRes.value);
      assert.equal(aloneRes.ok, true);

      // 2. send inside a rolled-back transaction leaves no row
      const rbRes = await withTransaction<void, DbError | { readonly kind: "rollback" }>(
        iso.db,
        async (tx) => {
          const s = await mails.send(tx, cx, msgRes.value);
          assert.equal(s.ok, true);
          return err({ kind: "rollback" as const });
        },
        (e) => e,
      );
      assert.equal(rbRes.ok, false);

      // 3. send inside platform context omits clientCode in payload
      const platformCx = createContext({
        client: ClientId.PLATFORM,
        correlation: CorrelationId.of("corr-plat-1"),
      });
      const platRes = await mails.sendAlone(platformCx, msgRes.value);
      assert.equal(platRes.ok, true);

      const writtenRes = await writtenMail(iso.db);
      assert.equal(writtenRes.ok, true);
      assert.equal(writtenRes.value.length, 2);

      const first = writtenRes.value[0]!;
      assert.equal(first.id, first.item.id);
      assert.equal(first.clientId, "acme");
      assert.equal(first.item.type, "orders:billing:invoice:issued");
      assert.equal(first.item.clientCode, "acme");
      assert.equal(first.item.correlationId, "corr-pg-1");
      assert.equal(first.item.replyTo, "support@orders.example");
      assert.equal(first.item.reference, "invoice:inv_99");
      assert.equal(first.payload, mailItemJson(cx, first.id, msgRes.value));

      const second = writtenRes.value[1]!;
      assert.equal(second.clientId, "_platform");
      assert.equal(second.item.clientCode, undefined);

      // Verify raw outbox_messages row columns (message_group NULL, status 0)
      const rawRow = await iso.db.query(
        "SELECT type, message_group, status, payload_size FROM outbox_messages WHERE id = $1",
        [first.id],
      );
      assert.equal(rawRow.ok, true);
      assert.equal(rawRow.value.rows[0]!["type"], "MAIL");
      assert.equal(rawRow.value.rows[0]!["message_group"], null);
      assert.equal(Number(rawRow.value.rows[0]!["status"]), 0);
      assert.equal(
        Number(rawRow.value.rows[0]!["payload_size"]),
        Buffer.byteLength(first.payload, "utf8"),
      );

      // Verify INFO logs never leak PII
      const outboxLogs = logger.records.filter((r) => r.msg === "mail written to the outbox");
      assert.ok(outboxLogs.length >= 2);
      for (const rec of outboxLogs) {
        const raw = JSON.stringify(rec);
        assert.ok(!raw.includes("alice@private.example"), `log leaked recipient: ${raw}`);
        assert.ok(!raw.includes("Secret Invoice"), `log leaked subject: ${raw}`);
        assert.ok(!raw.includes("Total due"), `log leaked body: ${raw}`);
        assert.equal(rec.fields["recipients"], 2);
      }
    } finally {
      await iso.drop();
    }
  });

  it("writes MAIL row atomically inside a UseCaseRunner transaction via andMail", async () => {
    const iso = await freshDb();
    try {
      const clock = FakeClock.atIso("2026-12-12T13:00:00Z");
      const logger = memoryLogger(clock);
      const invoiceIssued = defineMailType("orders:billing:invoice:issued", "Invoice issued");

      const app = App.declare({
        name: "orders",
        fs: memoryFileSystem({}),
        env: memoryEnvironment({ APP_ENV: "test", MAIL_DRIVER: "platform" }),
        clock,
        logger,
      });
      app.module(outboxMigrationModule);
      const decl = app.module(mailModule({ types: [invoiceIssued] }));
      const cfg = await app.configure();
      assert.equal(cfg.ok, true);
      const mailsRes = decl.build(cfg.value.boot, iso.db);
      assert.equal(mailsRes.ok, true);
      const mails = mailsRes.value;

      const events = new Events(cfg.value.boot.ids, clock);
      const runner = new UseCaseRunner({
        db: iso.db,
        clock,
        ids: cfg.value.boot.ids,
        metrics: cfg.value.boot.metrics,
        logger,
      });

      let preparedStep: MailStep | undefined;

      const issueInvoice: UseCase<{ readonly invoiceId: string }, DomainEvent> = {
        name: useCaseName("issue-invoice"),
        auditData: auditNone(),
        authorize() {
          return ok(Grant.service());
        },
        async execute(ctx, auth) {
          const ev = events.of(
            ctx,
            eventTypeCode("orders:billing:invoice:issued"),
            "inv_1",
            { total: 100 },
          );
          const msgRes = createMail(invoiceIssued, {
            to: [addr("customer@acme.example")],
            subject: "Invoice ready",
            text: "Your invoice is ready.",
            reference: `invoice:${ev.meta.subjectId}`,
          });
          assert.equal(msgRes.ok, true);
          const stepRes = mails.mail(ctx, msgRes.value);
          assert.equal(stepRes.ok, true);
          preparedStep = stepRes.value;
          void auth;
          return ok(andMail(emit(ev), ctx, stepRes.value));
        },
      };

      const cx = createContext({
        client: ClientId.of("acme"),
        correlation: CorrelationId.of("corr-uc-1"),
        principal: { id: PrincipalId.of("svc_billing"), kind: "service", permissions: [] },
      });

      const runRes = await runner.run(issueInvoice, cx, { invoiceId: "inv_1" });
      assert.equal(runRes.ok, true);

      const writtenRes = await writtenMail(iso.db);
      assert.equal(writtenRes.ok, true);
      assert.equal(writtenRes.value.length, 1);
      assert.equal(writtenRes.value[0]!.id, preparedStep!.id);
      assert.equal(writtenRes.value[0]!.item.reference, "invoice:inv_1");

      // Also verify EVENT and AUDIT_LOG rows committed alongside MAIL
      const counts = await iso.db.query(
        "SELECT type, count(*)::int AS c FROM outbox_messages GROUP BY type ORDER BY type",
      );
      assert.equal(counts.ok, true);
      const byType = Object.fromEntries(
        counts.value.rows.map((r) => [String(r["type"]), Number(r["c"])]),
      );
      assert.equal(byType["MAIL"], 1);
      assert.equal(byType["EVENT"], 1);
      assert.equal(byType["AUDIT_LOG"], 1);

      // The runner counted it after the commit, without the caller doing anything.
      assert.equal(sentCount(cfg.value.boot.metrics.snapshot()), 1);

      // The second row with the same id fails the transaction: nothing is written or counted.
      const twice: UseCase<{ readonly invoiceId: string }, DomainEvent> = {
        ...issueInvoice,
        name: useCaseName("issue-invoice-twice"),
        async execute(ctx, auth, db) {
          const d = await issueInvoice.execute(ctx, auth, db, undefined);
          assert.ok(d.ok && d.value.kind === "plan");
          return ok(andMail(d.value, ctx, preparedStep!));
        },
      };
      const failed = await runner.run(twice, cx, { invoiceId: "inv_1" });
      assert.equal(!failed.ok && failed.error.code, "UNIQUE_VIOLATION");
      assert.equal(sentCount(cfg.value.boot.metrics.snapshot()), 1);
      const after = await writtenMail(iso.db);
      assert.equal(after.ok && after.value.length, 1);
    } finally {
      await iso.drop();
    }
  });

  it("with the log driver, andMail writes no row but counts and logs the message after the commit", async () => {
    const iso = await freshDb();
    try {
      const clock = FakeClock.atIso("2026-12-12T13:00:00Z");
      const logger = memoryLogger(clock);
      const invoiceIssued = defineMailType("orders:billing:invoice:issued", "Invoice issued");
      const app = App.declare({
        name: "orders",
        fs: memoryFileSystem({}),
        env: memoryEnvironment({ APP_ENV: "test", MAIL_DRIVER: "log" }),
        clock,
        logger,
      });
      app.module(outboxMigrationModule);
      const decl = app.module(mailModule({ types: [invoiceIssued] }));
      const cfg = await app.configure();
      assert.ok(cfg.ok);
      const mailsRes = decl.build(cfg.value.boot, iso.db);
      assert.ok(mailsRes.ok);
      const mails = mailsRes.value;
      const events = new Events(cfg.value.boot.ids, clock);
      const runner = new UseCaseRunner({ db: iso.db, clock, ids: cfg.value.boot.ids });
      const issue: UseCase<string, DomainEvent> = {
        name: useCaseName("issue-invoice"),
        auditData: auditNone(),
        authorize: () => ok(Grant.service()),
        async execute(ctx) {
          const msg = createMail(invoiceIssued, {
            to: [addr("customer@acme.example")],
            subject: "Invoice ready",
            text: "Your invoice is ready.",
          });
          assert.ok(msg.ok);
          const step = mails.mail(ctx, msg.value);
          assert.ok(step.ok);
          const ev = events.of(ctx, eventTypeCode("orders:billing:invoice:issued"), "inv_1", {});
          return ok(andMail(emit(ev), ctx, step.value));
        },
      };
      const cx = createContext({
        client: ClientId.of("acme"),
        correlation: CorrelationId.of("corr-log-1"),
        principal: { id: PrincipalId.of("svc_billing"), kind: "service", permissions: [] },
      });
      const run = await runner.run(issue, cx, "inv_1");
      assert.ok(run.ok);
      const rows = await writtenMail(iso.db);
      assert.equal(rows.ok && rows.value.length, 0);
      assert.equal(logger.records.filter((r) => r.msg === "mail not sent (mail.driver=log)").length, 1);
      assert.equal(sentCount(cfg.value.boot.metrics.snapshot()), 1);
    } finally {
      await iso.drop();
    }
  });

  it("standalone SMTP driver delivers MAIL rows from PostgreSQL outbox over SMTP with AUTH PLAIN & dot-stuffing", async () => {
    const iso = await freshDb();
    const smtpServer = await startMockSmtp();
    try {
      const clock = FakeClock.atIso("2026-12-13T12:00:00Z");
      const logger = memoryLogger(clock);
      const invoiceSent = defineMailType("orders:billing:invoice:sent", "Invoice sent");

      const app = App.declare({
        name: "orders",
        fs: memoryFileSystem({}),
        env: memoryEnvironment({
          APP_ENV: "test",
          MAIL_DRIVER: "smtp",
          MAIL_SMTP_HOST: "127.0.0.1",
          MAIL_SMTP_PORT: String(smtpServer.port),
          MAIL_SMTP_FROM: "noreply@orders.example",
          MAIL_SMTP_USERNAME: "mailer",
          MAIL_SMTP_PASSWORD: "super-secret-password",
          MAIL_SMTP_TLS: "none",
        }),
        clock,
        logger,
      });
      app.module(outboxMigrationModule);
      const decl = app.module(mailModule({ types: [invoiceSent] }));
      const cfg = await app.configure();
      assert.equal(cfg.ok, true);
      const mailsRes = decl.build(cfg.value.boot, iso.db);
      assert.equal(mailsRes.ok, true);
      const mails = mailsRes.value;
      assert.equal(mails.driver, MailDriver.SMTP);

      const cx = createContext({
        client: ClientId.of("acme"),
        correlation: CorrelationId.of("corr-smtp-1"),
      });

      const msgRes = createMail(invoiceSent, {
        to: [namedAddr("alice@acme.example", "Alice")],
        cc: [addr("finance@acme.example")],
        bcc: [addr("audit@acme.example")],
        replyTo: "support@orders.example",
        subject: "Invoice #42",
        text: "Hello Alice.\r\n.Leading dot line",
        html: "<p>Hello <b>Alice</b></p>",
      });
      assert.equal(msgRes.ok, true);
      const sendRes = await mails.sendAlone(cx, msgRes.value);
      assert.equal(sendRes.ok, true);

      const processed = await processPendingMailBatch(iso.db, mails, { clock });
      assert.equal(processed.ok, true);
      assert.equal(processed.value, 1);

      const row = await iso.db.query(
        "SELECT status, error_message FROM outbox_messages WHERE type = 'MAIL'",
      );
      assert.equal(row.ok, true);
      assert.equal(Number(row.value.rows[0]!["status"]), 1);
      assert.equal(row.value.rows[0]!["error_message"], null);

      const { commands, data } = smtpServer.captured;
      assert.ok(commands.some((c) => c.startsWith("AUTH PLAIN ")));
      assert.ok(commands.includes("MAIL FROM:<noreply@orders.example>"));
      assert.ok(commands.includes("RCPT TO:<alice@acme.example>"));
      assert.ok(commands.includes("RCPT TO:<finance@acme.example>"));
      assert.ok(commands.includes("RCPT TO:<audit@acme.example>"));
      assert.ok(data.includes("Subject: Invoice #42"));
      assert.ok(data.includes("Reply-To: support@orders.example\r\n"));
      assert.ok(data.includes("multipart/alternative"));
      // Bcc must never appear in MIME headers
      assert.ok(!data.includes("audit@acme.example"));
    } finally {
      await smtpServer.close();
      await iso.drop();
    }
  });

  it("SMTP errors never leak recipient addresses and expired MAIL rows dead-letter as EXPIRED", async () => {
    const iso = await freshDb();
    const smtpServer = await startMockSmtp({ rejectRcpt: true });
    try {
      const clock = FakeClock.atIso("2026-12-13T12:00:00Z");
      const invoiceSent = defineMailType("orders:billing:invoice:sent", "Invoice sent");

      const app = App.declare({
        name: "orders",
        fs: memoryFileSystem({}),
        env: memoryEnvironment({
          APP_ENV: "test",
          MAIL_DRIVER: "smtp",
          MAIL_SMTP_HOST: "127.0.0.1",
          MAIL_SMTP_PORT: String(smtpServer.port),
          MAIL_SMTP_FROM: "noreply@orders.example",
          MAIL_SMTP_TLS: "none",
        }),
        clock,
        logger: memoryLogger(clock),
      });
      app.module(outboxMigrationModule);
      const decl = app.module(mailModule({ types: [invoiceSent] }));
      const cfg = await app.configure();
      assert.equal(cfg.ok, true);
      const mailsRes = decl.build(cfg.value.boot, iso.db);
      assert.equal(mailsRes.ok, true);
      const mails = mailsRes.value;

      const cx = createContext({
        client: ClientId.of("acme"),
        correlation: CorrelationId.of("corr-smtp-2"),
      });

      // 1. Direct deliverOutboxItem rejection never leaks recipient PII
      const msgRes = createMail(invoiceSent, {
        to: [addr("secret-recipient@private.example")],
        subject: "Test",
        text: "Hi",
      });
      assert.equal(msgRes.ok, true);
      const payload = msgRes.value.itemJson(cx, "01TESTMAILID0");
      const deliverRes = await mails.deliverOutboxItem(payload);
      assert.equal(deliverRes.ok, false);
      assert.ok(deliverRes.error.includes("550"), `expected 550, got: ${deliverRes.error}`);
      assert.ok(
        !deliverRes.error.includes("secret-recipient@private.example"),
        `SMTP error leaked recipient: ${deliverRes.error}`,
      );

      // 2. Expired MAIL row dead-letters cleanly as EXPIRED without touching SMTP
      const expiredMsg = createMail(invoiceSent, {
        to: [addr("expired@acme.example")],
        subject: "Late OTP",
        text: "123456",
        expiresAt: "2026-12-13T11:59:00Z",
      });
      assert.equal(expiredMsg.ok, true);
      await mails.sendAlone(cx, expiredMsg.value);

      const processed = await processPendingMailBatch(iso.db, mails, { clock });
      assert.equal(processed.ok, true);
      assert.equal(processed.value, 1);

      const row = await iso.db.query(
        "SELECT status, error_message FROM outbox_messages WHERE type = 'MAIL'",
      );
      assert.equal(row.ok, true);
      assert.equal(Number(row.value.rows[0]!["status"]), 2);
      assert.equal(row.value.rows[0]!["error_message"], "EXPIRED");
    } finally {
      await smtpServer.close();
      await iso.drop();
    }
  });

  it("writes the writer's trace context in headers, and works a row whose worker died", async () => {
    const iso = await freshDb();
    const smtpServer = await startMockSmtp();
    try {
      const clock = FakeClock.atIso("2026-12-13T12:00:00Z");
      const invoiceSent = defineMailType("orders:billing:invoice:sent", "Invoice sent");
      const app = App.declare({
        name: "orders",
        fs: memoryFileSystem({}),
        env: memoryEnvironment({
          APP_ENV: "test",
          MAIL_DRIVER: "smtp",
          MAIL_SMTP_HOST: "127.0.0.1",
          MAIL_SMTP_PORT: String(smtpServer.port),
          MAIL_SMTP_FROM: "Orders <noreply@orders.example>",
          MAIL_SMTP_TLS: "none",
        }),
        clock,
        logger: memoryLogger(clock),
      });
      app.module(outboxMigrationModule);
      const decl = app.module(mailModule({ types: [invoiceSent] }));
      const cfg = await app.configure();
      assert.ok(cfg.ok);
      const mailsRes = decl.build(cfg.value.boot, iso.db);
      assert.ok(mailsRes.ok, JSON.stringify(mailsRes));
      const mails = mailsRes.value;
      const cx = createContext({ client: ClientId.of("acme"), correlation: CorrelationId.of("corr-1") });
      const msg = createMail(invoiceSent, { to: [addr("ada@example.com")], subject: "S", text: "T" });
      assert.ok(msg.ok);

      const names: string[] = [];
      const span = {
        isRecording: () => true,
        startChild: (_kind: string, name: string) => {
          names.push(name);
          return span;
        },
        startLinkedRoot: () => span,
        setAttributes: () => {},
        recordEvent: () => {},
        rename: () => {},
        markFailed: () => {},
        trustCaller: () => {},
        carrier: (use: string) => ({ traceparent: "tp", tracestate: `fw=${use}` }),
        end: () => {},
      } as unknown as ActiveSpan;
      const sent = await withActiveSpan(span, () => mails.sendAlone(cx, msg.value));
      assert.ok(sent.ok, JSON.stringify(sent));
      assert.equal(names[0], "mail send");
      const row = async () => {
        const res = await iso.db.query(
          "SELECT status, retry_count, error_message, headers::text AS headers FROM outbox_messages WHERE type = 'MAIL'",
        );
        assert.ok(res.ok);
        return res.value.rows[0]!;
      };
      assert.deepEqual(JSON.parse(String((await row())["headers"])), { traceparent: "tp", tracestate: "fw=row" });

      // A worker claimed the row and died: nothing is sent before the lease ends, and then it is.
      await iso.db.execute("UPDATE outbox_messages SET status = 9 WHERE type = 'MAIL'");
      clock.advanceMs(60_000);
      const early = await processPendingMailBatch(iso.db, mails, { clock });
      assert.deepEqual(early, { ok: true, value: 0 });
      clock.advanceMs(5 * 60_000);
      const late = await processPendingMailBatch(iso.db, mails, { clock });
      assert.deepEqual(late, { ok: true, value: 1 });
      const done = await row();
      assert.equal(Number(done["status"]), 1);
      assert.equal(Number(done["retry_count"]), 1);
      assert.ok(smtpServer.captured.commands.includes("MAIL FROM:<noreply@orders.example>"));
      assert.ok(smtpServer.captured.data.startsWith("From: Orders <noreply@orders.example>\r\n"));
    } finally {
      await smtpServer.close();
      await iso.drop();
    }
  });
});
