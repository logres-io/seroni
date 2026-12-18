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
  type Ids,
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
  andStep,
  command,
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
  writtenMail,
  type MailItem,
  type MailSender,
  type MailStep,
  type Mails,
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

function failureCount(snap: MetricsSnapshot, type: string): number {
  const fam = snap.families.find((f) => f.name === "fw_mail_send_failures_total");
  const series = (fam?.series ?? []).find((s) => s.kind === "counter" && s.labels["type"] === type);
  return series !== undefined && series.kind === "counter" ? series.value : 0;
}

function sentCount(snap: MetricsSnapshot): number {
  const fam = snap.families.find((f) => f.name === "fw_mail_messages_total");
  return (fam?.series ?? []).reduce((n, s) => n + (s.kind === "counter" ? s.value : 0), 0);
}

describe("PostgreSQL 18: mail through the outbox and the direct drivers", () => {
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

  /** A use case that mails `to` with `mails`; `fail` adds a step whose write fails the run. */
  function mailingUseCase(
    mails: Mails,
    events: Events,
    mailType: ReturnType<typeof defineMailType>,
    to: string,
    fail = false,
    expiresAt?: string,
  ): UseCase<string, DomainEvent> {
    return {
      name: useCaseName("issue-invoice"),
      auditData: auditNone(),
      authorize: () => ok(Grant.service()),
      async execute(ctx, cmd) {
        const invoice = command(cmd);
        const msg = createMail(mailType, {
          to: [namedAddr(to, "Alice")],
          cc: [addr("finance@acme.example")],
          bcc: [addr("audit@acme.example")],
          replyTo: "support@orders.example",
          subject: "Invoice #42",
          text: "Hello Alice.\r\n.Leading dot line",
          html: "<p>Hello <b>Alice</b></p>",
          reference: `invoice:${invoice}`,
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        });
        assert.ok(msg.ok);
        const step = mails.mail(ctx, msg.value);
        assert.ok(step.ok);
        const ev = events.of(ctx, eventTypeCode("orders:billing:invoice:issued"), invoice, {});
        const plan = andMail(emit(ev), ctx, step.value);
        if (!fail) return ok(plan);
        return ok(
          andStep(plan, {
            client: ctx.client,
            stage: "outbox",
            write: async () => err({ kind: "other", message: "the next write fails" } as DbError),
          }),
        );
      },
    };
  }

  async function buildMails(
    env: Record<string, string>,
    sender?: MailSender,
  ): Promise<{ mails: Mails; metrics: () => MetricsSnapshot; logger: ReturnType<typeof memoryLogger>; events: Events; clock: FakeClock; ids: Ids }> {
    const clock = FakeClock.atIso("2026-12-13T12:00:00Z");
    const logger = memoryLogger(clock);
    const app = App.declare({
      name: "orders",
      fs: memoryFileSystem({}),
      env: memoryEnvironment({ APP_ENV: "test", ...env }),
      clock,
      logger,
    });
    app.module(outboxMigrationModule);
    const decl = app.module(mailModule({ types: [invoiceSent] }));
    const cfg = await app.configure();
    assert.ok(cfg.ok);
    const built = decl.build(cfg.value.boot, undefined, sender !== undefined ? { sender } : {});
    assert.ok(built.ok, built.ok ? "" : JSON.stringify(built.error.problems));
    return {
      mails: built.value,
      metrics: () => cfg.value.boot.metrics.snapshot(),
      logger,
      events: new Events(cfg.value.boot.ids, clock),
      clock,
      ids: cfg.value.boot.ids,
    };
  }

  const invoiceSent = defineMailType("orders:billing:invoice:sent", "Invoice sent");
  const smtpEnv = (port: number): Record<string, string> => ({
    MAIL_DRIVER: "smtp",
    MAIL_SMTP_HOST: "127.0.0.1",
    MAIL_SMTP_PORT: String(port),
    MAIL_SMTP_FROM: "noreply@orders.example",
    MAIL_SMTP_USERNAME: "mailer",
    MAIL_SMTP_PASSWORD: "super-secret-password",
    MAIL_SMTP_TLS: "none",
  });
  const cx = () =>
    createContext({
      client: ClientId.of("acme"),
      correlation: CorrelationId.of("corr-smtp-1"),
      principal: { id: PrincipalId.of("svc_billing"), kind: "service", permissions: [] },
    });

  it("smtp: a use case's mail is sent once, over SMTP, after the commit; no MAIL row; nothing for a failed run", async () => {
    const iso = await freshDb();
    const smtpServer = await startMockSmtp();
    try {
      const b = await buildMails(smtpEnv(smtpServer.port));
      assert.equal(b.mails.driver, MailDriver.SMTP);
      const runner = new UseCaseRunner({ db: iso.db, clock: b.clock, ids: b.ids, logger: b.logger });

      const failed = await runner.run(mailingUseCase(b.mails, b.events, invoiceSent, "alice@acme.example", true), cx(), "inv_0");
      assert.ok(!failed.ok, "the run fails at its last write");
      assert.equal(smtpServer.captured.commands.length, 0, "a run that did not commit sends nothing");
      assert.equal(sentCount(b.metrics()), 0);

      const run = await runner.run(mailingUseCase(b.mails, b.events, invoiceSent, "alice@acme.example"), cx(), "inv_1");
      assert.ok(run.ok, JSON.stringify(run));

      const { commands, data } = smtpServer.captured;
      assert.equal(commands.filter((c) => c.startsWith("MAIL FROM:")).length, 1, "sent once, before the run returned");
      assert.ok(commands.some((c) => c.startsWith("AUTH PLAIN ")));
      assert.ok(commands.includes("MAIL FROM:<noreply@orders.example>"));
      assert.ok(commands.includes("RCPT TO:<alice@acme.example>"));
      assert.ok(commands.includes("RCPT TO:<finance@acme.example>"));
      assert.ok(commands.includes("RCPT TO:<audit@acme.example>"));
      assert.ok(data.includes("Subject: Invoice #42"));
      assert.ok(data.includes("Reply-To: support@orders.example\r\n"));
      assert.ok(data.includes("multipart/alternative"));
      assert.ok(data.includes("\r\n..Leading dot line"), "dot-stuffed");
      assert.ok(!data.includes("audit@acme.example"), "bcc is in no header");

      const rows = await writtenMail(iso.db);
      assert.equal(rows.ok && rows.value.length, 0, "a direct driver writes no MAIL row");
      const outbox = await iso.db.query("SELECT type FROM outbox_messages ORDER BY type");
      assert.ok(outbox.ok);
      assert.deepEqual(outbox.value.rows.map((r) => r["type"]), ["AUDIT_LOG", "EVENT"]);
      assert.equal(sentCount(b.metrics()), 1);
      const line = b.logger.records.find((r) => r.msg === "mail sent (mail.driver=smtp)");
      assert.ok(line, "the INFO line");
      assert.ok(!JSON.stringify(line).includes("alice@acme.example"), "no recipient in the INFO line");
    } finally {
      await smtpServer.close();
      await iso.drop();
    }
  });

  it("custom: a sender error does not fail the committed use case; it is logged at ERROR without a recipient and counted", async () => {
    const iso = await freshDb();
    try {
      const given: MailItem[] = [];
      let answer: "fail" | "throw" = "fail";
      const sender: MailSender = {
        async send(item) {
          given.push(item);
          if (answer === "throw") throw new Error("the provider is down");
          return err("the provider answered 503");
        },
      };
      const b = await buildMails({ MAIL_DRIVER: "custom" }, sender);
      const runner = new UseCaseRunner({ db: iso.db, clock: b.clock, ids: b.ids, logger: b.logger });

      const run = await runner.run(mailingUseCase(b.mails, b.events, invoiceSent, "alice@acme.example"), cx(), "inv_1");
      assert.ok(run.ok, "the use case committed and stays a success");
      assert.equal(given.length, 1);
      assert.equal(given[0]!.type, "orders:billing:invoice:sent");
      assert.deepEqual(given[0]!.to, [{ address: "alice@acme.example", name: "Alice" }], "the sender sees the mail item document");
      assert.equal(given[0]!.reference, "invoice:inv_1");
      assert.equal(given[0]!.clientCode, "acme");

      answer = "throw";
      const thrown = await runner.run(mailingUseCase(b.mails, b.events, invoiceSent, "alice@acme.example"), cx(), "inv_2");
      assert.ok(thrown.ok, "a sender that throws does not fail it either");

      assert.equal(failureCount(b.metrics(), "orders:billing:invoice:sent"), 2);
      assert.equal(sentCount(b.metrics()), 0, "a mail that was not handed over is not counted as sent");
      const errors = b.logger.records.filter((r) => r.msg === "mail not sent; the use case stays committed");
      assert.equal(errors.length, 2);
      assert.equal(errors[0]!.level, "error");
      assert.equal(errors[0]!.fields["mail_type"], "orders:billing:invoice:sent");
      assert.equal(errors[0]!.fields["reference"], "invoice:inv_1");
      assert.equal(errors[0]!.fields["mail_id"], given[0]!.id);
      assert.equal(errors[1]!.fields["error"], "the provider is down");
      for (const e of errors) assert.ok(!JSON.stringify(e).includes("alice@acme.example"), "no recipient in the ERROR line");

      const rows = await writtenMail(iso.db);
      assert.equal(rows.ok && rows.value.length, 0, "a direct driver writes no MAIL row");
    } finally {
      await iso.drop();
    }
  });

  it("the run returns only once the sender has answered", async () => {
    const iso = await freshDb();
    try {
      const done: string[] = [];
      const slow: MailSender = {
        async send(item) {
          await new Promise((r) => setTimeout(r, 50));
          done.push(item.id);
          return ok(undefined);
        },
      };
      const b = await buildMails({ MAIL_DRIVER: "custom" }, slow);
      const runner = new UseCaseRunner({ db: iso.db, clock: b.clock, ids: b.ids, logger: b.logger });
      const run = await runner.run(mailingUseCase(b.mails, b.events, invoiceSent, "alice@acme.example"), cx(), "inv_1");
      assert.ok(run.ok);
      assert.equal(done.length, 1, "sent before the run returned, as Go's after-commit step");
      assert.equal(sentCount(b.metrics()), 1);
    } finally {
      await iso.drop();
    }
  });

  it("an expired mail reaches no sender: a WARN line after the commit, and expired from sendAlone", async () => {
    const iso = await freshDb();
    try {
      const given: MailItem[] = [];
      const sender: MailSender = { send: async (item) => (given.push(item), ok(undefined)) };
      const b = await buildMails({ MAIL_DRIVER: "custom" }, sender);
      const runner = new UseCaseRunner({ db: iso.db, clock: b.clock, ids: b.ids, logger: b.logger });
      const past = "2026-12-13T11:59:00Z"; // the clock reads 12:00

      const run = await runner.run(mailingUseCase(b.mails, b.events, invoiceSent, "alice@acme.example", false, past), cx(), "inv_1");
      assert.ok(run.ok, "the use case commits");
      assert.equal(given.length, 0, "no sender is called for an expired mail");
      const warn = b.logger.records.filter((r) => r.msg === "mail not sent: it expired before it could be sent");
      assert.equal(warn.length, 1);
      assert.equal(warn[0]!.level, "warn");
      assert.equal(warn[0]!.fields["reference"], "invoice:inv_1");
      assert.ok(!JSON.stringify(warn[0]).includes("alice@acme.example"), "no recipient in the WARN line");
      assert.equal(b.logger.records.filter((r) => r.level === "error").length, 0, "not a send failure");
      assert.equal(failureCount(b.metrics(), "orders:billing:invoice:sent"), 0, "not counted as a failure");
      assert.equal(sentCount(b.metrics()), 0);

      const msg = createMail(invoiceSent, { to: [addr("alice@acme.example")], subject: "OTP", text: "123456", expiresAt: past });
      assert.ok(msg.ok);
      const alone = await b.mails.sendAlone(cx(), msg.value);
      assert.ok(!alone.ok);
      assert.equal(alone.error.kind, "expired", "told apart from a sender error");
      assert.equal(given.length, 0);
      assert.equal(failureCount(b.metrics(), "orders:billing:invoice:sent"), 0);

      const later = createMail(invoiceSent, { to: [addr("alice@acme.example")], subject: "OTP", text: "123456", expiresAt: "2026-12-13T12:05:00Z" });
      assert.ok(later.ok);
      assert.deepEqual(await b.mails.sendAlone(cx(), later.value), { ok: true, value: undefined }, "a mail not yet expired is sent");
      assert.equal(given.length, 1);
    } finally {
      await iso.drop();
    }
  });

  it("smtp and custom refuse a send in the caller's transaction, and send nothing", async () => {
    const iso = await freshDb();
    const smtpServer = await startMockSmtp();
    try {
      let calls = 0;
      const sender: MailSender = { send: async () => (calls++, ok(undefined)) };
      for (const b of [await buildMails(smtpEnv(smtpServer.port)), await buildMails({ MAIL_DRIVER: "custom" }, sender)]) {
        const msg = createMail(invoiceSent, { to: [addr("alice@acme.example")], subject: "S", text: "T" });
        assert.ok(msg.ok);
        const res = await withTransaction<Awaited<ReturnType<Mails["send"]>>, DbError>(iso.db, async (tx) =>
          ok(await b.mails.send(tx, cx(), msg.value)),
        (dbErr) => dbErr,
        );
        assert.ok(res.ok);
        const sent = res.value;
        assert.ok(!sent.ok, `${b.mails.driver}: refused`);
        assert.equal(sent.error.kind, "send-in-transaction-refused");
        assert.match(sent.error.message, /andMail/);
        assert.match(sent.error.message, /sendAlone/);
        assert.equal(sentCount(b.metrics()), 0);
      }
      assert.equal(calls, 0);
      assert.deepEqual(smtpServer.captured.commands, []);
      const rows = await writtenMail(iso.db);
      assert.equal(rows.ok && rows.value.length, 0);
    } finally {
      await smtpServer.close();
      await iso.drop();
    }
  });

  it("sendAlone returns the sender's error at once, and an SMTP refusal never names the recipient", async () => {
    const smtpServer = await startMockSmtp({ rejectRcpt: true });
    try {
      const b = await buildMails(smtpEnv(smtpServer.port));
      const msg = createMail(invoiceSent, { to: [addr("secret-recipient@private.example")], subject: "Test", text: "Hi" });
      assert.ok(msg.ok);
      const res = await b.mails.sendAlone(cx(), msg.value);
      assert.ok(!res.ok);
      assert.equal(res.error.kind, "send-failed");
      assert.match(res.error.message, /550/);
      assert.ok(!res.error.message.includes("secret-recipient@private.example"), res.error.message);
      assert.equal(failureCount(b.metrics(), "orders:billing:invoice:sent"), 1);
      assert.equal(sentCount(b.metrics()), 0);

      const custom = await buildMails({ MAIL_DRIVER: "custom" }, { send: async () => err("quota exceeded") });
      const failed = await custom.mails.sendAlone(cx(), msg.value);
      assert.deepEqual(failed, { ok: false, error: { kind: "send-failed", message: "quota exceeded" } });

      const fine = await buildMails({ MAIL_DRIVER: "custom" }, { send: async () => ok(undefined) });
      assert.deepEqual(await fine.mails.sendAlone(cx(), msg.value), { ok: true, value: undefined });
      assert.equal(sentCount(fine.metrics()), 1);
    } finally {
      await smtpServer.close();
    }
  });

  it("writes the writer's trace context in the MAIL row's headers", async () => {
    const iso = await freshDb();
    try {
      const clock = FakeClock.atIso("2026-12-13T12:00:00Z");
      const app = App.declare({
        name: "orders",
        fs: memoryFileSystem({}),
        env: memoryEnvironment({ APP_ENV: "test", MAIL_DRIVER: "platform" }),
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
      const sent = await withActiveSpan(span, () => mails.sendAlone(cx(), msg.value));
      assert.ok(sent.ok, JSON.stringify(sent));
      assert.equal(names[0], "mail send");
      const res = await iso.db.query("SELECT headers::text AS headers FROM outbox_messages WHERE type = 'MAIL'");
      assert.ok(res.ok);
      assert.deepEqual(JSON.parse(String(res.value.rows[0]!["headers"])), { traceparent: "tp", tracestate: "fw=row" });
    } finally {
      await iso.drop();
    }
  });
});
