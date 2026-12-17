import {
  Setting,
  childSpan,
  err,
  formatUtcMicros,
  instantFromMillis,
  ok,
  parseRfc3339,
  startupError,
  systemClock,
  type ApplicationCode,
  type Boot,
  type Clock,
  type Context,
  type CounterFamily,
  type Declarations,
  type Ids,
  type Instant,
  type Logger,
  type Module,
  type Result,
  type Secret,
  type SettingHandle,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import { withTransaction, type Db, type DbError, type Tx } from "@seroni/db";
import {
  OUTBOX_INSERT_WITH_HEADERS_SQL,
  andStep,
  outboxTraceHeaders,
  type DomainEvent,
  type Plan,
} from "@seroni/usecase";
import {
  InvalidMessageReason,
  MAX_REPEAT_WINDOW_MS,
  _markMailTypeDeclared,
  invalidMessageError,
  isValidMailTypeCode,
  mailItemJson,
  type Address,
  type InvalidMessageError,
  type Mail,
  type MailType,
} from "./message.ts";
import { envelopeAddress } from "./mime.ts";
import {
  SmtpTlsMode,
  containsCrlf,
  deliverOutboxJsonSmtp,
  type SmtpConfig,
} from "./smtp.ts";

/** The mail module's id and claimed configuration component (`"mail"`). */
export const MAIL_MODULE_ID = "mail";

/** Configured value of `mail.driver` (mail contract section 6; standalone contract section 4). */
export const MailDriver = {
  /** Writes a `MAIL` row to `outbox_messages`; the platform delivers it. */
  PLATFORM: "platform",
  /** Writes a `MAIL` row to `outbox_messages`; standalone outbox worker delivers it over SMTP. */
  SMTP: "smtp",
  /** Writes no outbox row and logs each message at INFO after commit (allowed only in `local` or `test`). */
  LOG: "log",
} as const;

export type MailDriver = (typeof MailDriver)[keyof typeof MailDriver];

/** Setting specifications declared by `mailModule`. */
export const mailSettings = {
  /** `mail.driver` (optional): defaults to `log` when `APP_ENV` is `local` or `test`, otherwise `platform`. */
  driver: Setting.enum(
    "mail.driver",
    [MailDriver.PLATFORM, MailDriver.SMTP, MailDriver.LOG] as const,
    "How mail is sent: platform (a MAIL row of the outbox, sent by the platform), smtp (a MAIL row of the outbox delivered directly over SMTP), or log (nothing is sent, each message is logged; only when APP_ENV is local or test). Default: log when APP_ENV is local or test, otherwise platform.",
  ).optional(),

  /** `mail.smtp.host` (required when `mail.driver=smtp`). */
  smtpHost: Setting.string(
    "mail.smtp.host",
    "SMTP server host name (required when mail.driver=smtp).",
  ).optional(),

  /** `mail.smtp.port` (default `587`). */
  smtpPort: Setting.integer(
    "mail.smtp.port",
    "SMTP server TCP port (default 587).",
  ).default(587),

  /** `mail.smtp.from` (required when `mail.driver=smtp`). */
  smtpFrom: Setting.string(
    "mail.smtp.from",
    "Envelope and header From address used for SMTP delivery (required when mail.driver=smtp).",
  ).optional(),

  /** `mail.smtp.username` (optional AUTH PLAIN username). */
  smtpUsername: Setting.string(
    "mail.smtp.username",
    "Optional SMTP AUTH PLAIN username.",
  ).optional(),

  /** `mail.smtp.password` (optional secret AUTH PLAIN password). */
  smtpPassword: Setting.secret(
    "mail.smtp.password",
    "Optional SMTP AUTH PLAIN password.",
  ).optional(),

  /** `mail.smtp.tls` (`starttls`, `tls`, or `none`; default `starttls`). */
  smtpTls: Setting.enum(
    "mail.smtp.tls",
    [SmtpTlsMode.STARTTLS, SmtpTlsMode.TLS, SmtpTlsMode.NONE] as const,
    "SMTP TLS mode: starttls (default), tls (implicit TLS), or none (plaintext, allowed only in local or test).",
  ).default(SmtpTlsMode.STARTTLS),
} as const;

/** One message type entry in the platform mail-type sync payload (`POST /api/applications/{app}/mail-types/sync`). */
export interface MailTypeDefinition {
  /** `{application}:{subdomain}:{aggregate}:{message}`. */
  readonly code: string;
  /** Operator-facing name. */
  readonly name: string;
  /** Operator-facing description (omitted from JSON when absent/empty). */
  readonly description?: string;
  /** Default repeat window in whole seconds (`0` for off). */
  readonly repeatWindowSeconds: number;
}

/** Body sent to `POST /api/applications/{app}/mail-types/sync` (never with `removeUnlisted`). */
export interface MailTypeSyncRequest {
  /** Declared message types in declaration order. */
  readonly mailTypes: readonly MailTypeDefinition[];
}

/** Returns the platform definition-sync path for `app`'s mail types. */
export function mailTypeSyncPath(app: ApplicationCode | string): string {
  return `/api/applications/${app}/mail-types/sync`;
}

/** Reports any declared message type whose first segment does not match `app` (mail contract section 2). */
export function checkMailTypesForApplication(
  types: readonly MailType[],
  app: ApplicationCode | string,
): readonly StartupProblem[] {
  const problems: StartupProblem[] = [];
  for (const t of types) {
    const first = t.code.split(":")[0] ?? "";
    if (first !== app) {
      problems.push({
        module: "flowcatalyst",
        key: t.code,
        message: `mail type code must start with the application '${app}'`,
      });
    }
  }
  return problems;
}

/** Builds the platform definition-sync request payload for `types`. */
export function buildMailTypeDefinitions(types: readonly MailType[]): MailTypeSyncRequest {
  const mailTypes: MailTypeDefinition[] = types.map((t) => {
    const base = {
      code: t.code,
      name: t.name,
      repeatWindowSeconds: Math.trunc(t.effectiveRepeatWindowMs / 1000),
    };
    return t.description.length > 0 ? { ...base, description: t.description } : base;
  });
  return { mailTypes };
}

export interface MailModuleOptions {
  readonly types?: readonly MailType[];
}

export interface MailBuildOptions {
  /**
   * Overrides the application code that every declared `MailType`'s first segment must match
   * (defaults to `boot.appName`).
   */
  readonly application?: ApplicationCode | string;
  /**
   * Optional SMTP I/O timeout override in milliseconds (defaults to 30,000ms).
   */
  readonly smtpTimeoutMs?: number;
}

/** Handle returned by `app.module(mailModule(...))`. */
export interface MailDeclared {
  readonly types: readonly MailType[];
  mailTypeDefinitions(): MailTypeSyncRequest;
  build(boot: Boot, db?: Db, opts?: MailBuildOptions): Result<Mails, StartupError>;
}

function typeProblem(t: MailType, appCode: string): string | undefined {
  if (!isValidMailTypeCode(t.code)) {
    return "the code must be {application}:{subdomain}:{aggregate}:{message}, four segments matching [a-z][a-z0-9-]*";
  }
  const first = t.code.split(":")[0] ?? "";
  if (first !== appCode) {
    return `the code must start with the application's code '${appCode}'`;
  }
  if (t.name.trim().length === 0) {
    return "the name is blank";
  }
  const w = t.effectiveRepeatWindowMs;
  if (!Number.isFinite(w) || w < 0 || w > MAX_REPEAT_WINDOW_MS) {
    return "the repeat window must be 0 (off) to 24h";
  }
  return undefined;
}

interface DeclaredHandles {
  readonly driver: SettingHandle<MailDriver, "optional">;
  readonly smtpHost: SettingHandle<string, "optional">;
  readonly smtpPort: SettingHandle<number, "present">;
  readonly smtpFrom: SettingHandle<string, "optional">;
  readonly smtpUsername: SettingHandle<string, "optional">;
  readonly smtpPassword: SettingHandle<Secret, "optional">;
  readonly smtpTls: SettingHandle<SmtpTlsMode, "present">;
}

/**
 * Declares the `mail` module: registers `mail.driver` and `mail.smtp.*` settings, and marks all
 * given `MailType`s as declared (mail contract sections 2 and 6).
 */
export function mailModule(opts?: MailModuleOptions): Module<MailDeclared> {
  const types = [...(opts?.types ?? [])];
  return {
    id: MAIL_MODULE_ID,
    declare(d: Declarations): MailDeclared {
      for (const t of types) {
        _markMailTypeDeclared(t);
      }
      const handles: DeclaredHandles = {
        driver: d.setting(mailSettings.driver),
        smtpHost: d.setting(mailSettings.smtpHost),
        smtpPort: d.setting(mailSettings.smtpPort),
        smtpFrom: d.setting(mailSettings.smtpFrom),
        smtpUsername: d.setting(mailSettings.smtpUsername),
        smtpPassword: d.setting(mailSettings.smtpPassword),
        smtpTls: d.setting(mailSettings.smtpTls),
      };
      return {
        types: Object.freeze([...types]),
        mailTypeDefinitions(): MailTypeSyncRequest {
          return buildMailTypeDefinitions(types);
        },
        build(boot: Boot, db?: Db, buildOpts?: MailBuildOptions): Result<Mails, StartupError> {
          return buildMails(handles, types, boot, db, buildOpts);
        },
      };
    },
  };
}

function buildMails(
  handles: DeclaredHandles,
  types: readonly MailType[],
  boot: Boot,
  db: Db | undefined,
  opts?: MailBuildOptions,
): Result<Mails, StartupError> {
  const appCode = opts?.application ?? boot.appName;
  const problems: StartupProblem[] = [];
  const seen = new Set<string>();

  for (const t of types) {
    const msg = typeProblem(t, appCode);
    if (msg !== undefined) {
      problems.push({
        module: MAIL_MODULE_ID,
        key: `type ${t.code}`.trim(),
        message: msg,
      });
      continue;
    }
    if (seen.has(t.code)) {
      problems.push({
        module: MAIL_MODULE_ID,
        key: `type ${t.code}`,
        message: `two message types have the code '${t.code}'`,
      });
    } else {
      seen.add(t.code);
    }
  }

  const env = boot.appEnv;
  const isLocal = env === "local" || env === "test";
  const configuredDriver = boot.read(handles.driver);
  const driver: MailDriver = configuredDriver ?? (isLocal ? MailDriver.LOG : MailDriver.PLATFORM);

  let smtpCfg: SmtpConfig | undefined;

  if (driver === MailDriver.LOG && !isLocal) {
    problems.push({
      module: MAIL_MODULE_ID,
      key: "mail.driver",
      message: `log is allowed only when APP_ENV is local or test (it is '${env}'): a deployed service must not print mail to its log and send nothing`,
    });
  } else if (driver === MailDriver.PLATFORM) {
    const hasOutbox = boot.migrationSets.some((s) => s.module === "outbox");
    if (!hasOutbox || db === undefined) {
      problems.push({
        module: MAIL_MODULE_ID,
        key: "mail.driver",
        message:
          "platform writes MAIL rows to the outbox: MailDeclared.build needs the outbox migration set (module 'outbox') and the default database instance",
      });
    }
  } else if (driver === MailDriver.SMTP) {
    const hasOutbox = boot.migrationSets.some((s) => s.module === "outbox");
    if (!hasOutbox || db === undefined) {
      problems.push({
        module: MAIL_MODULE_ID,
        key: "mail.driver",
        message:
          "smtp writes MAIL rows to the outbox: MailDeclared.build needs the outbox migration set (module 'outbox') and the default database instance",
      });
    }

    const host = (boot.read(handles.smtpHost) ?? "").trim();
    if (host.length === 0 || containsCrlf(host)) {
      problems.push({
        module: MAIL_MODULE_ID,
        key: "mail.smtp.host",
        message: "required when mail.driver is smtp",
      });
    }

    const port = boot.read(handles.smtpPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      problems.push({
        module: MAIL_MODULE_ID,
        key: "mail.smtp.port",
        message: "must be between 1 and 65535",
      });
    }

    const from = (boot.read(handles.smtpFrom) ?? "").trim();
    if (from.length === 0 || containsCrlf(from) || envelopeAddress(from) === undefined) {
      problems.push({
        module: MAIL_MODULE_ID,
        key: "mail.smtp.from",
        message: "must be a valid email address when mail.driver is smtp",
      });
    }

    const tlsMode = boot.read(handles.smtpTls);
    if (tlsMode === SmtpTlsMode.NONE && !isLocal) {
      problems.push({
        module: MAIL_MODULE_ID,
        key: "mail.smtp.tls",
        message: `none (plaintext SMTP) is allowed only when APP_ENV is local or test (it is '${env}')`,
      });
    }

    const rawUser = (boot.read(handles.smtpUsername) ?? "").trim();
    const username = rawUser.length > 0 ? rawUser : undefined;
    const password = boot.read(handles.smtpPassword);

    smtpCfg = {
      host,
      port,
      from,
      ...(username !== undefined ? { username } : {}),
      ...(password !== undefined ? { password } : {}),
      tls: tlsMode,
      ...(opts?.smtpTimeoutMs !== undefined ? { timeoutMs: opts.smtpTimeoutMs } : {}),
    };
  }

  let counter: CounterFamily | undefined;
  try {
    counter = boot.metrics.counter(
      "fw_mail_messages_total",
      "Mails written, by message type (the log driver counts too).",
      "type",
    );
  } catch (e: unknown) {
    problems.push({
      module: MAIL_MODULE_ID,
      message: e instanceof Error ? e.message : String(e),
    });
  }

  if (problems.length > 0 || counter === undefined) {
    return err(startupError(problems));
  }

  if (driver === MailDriver.LOG) {
    boot.logger.info("mail: mail.driver is log: no mail is sent, each message is logged");
  }

  return ok(
    new Mails({
      driver,
      smtp: smtpCfg,
      ids: boot.ids,
      clock: boot.clock,
      logger: boot.logger,
      counter,
      types,
      db,
    }),
  );
}

/** Errors returned by `Mails` operations. */
export type MailError =
  | InvalidMessageError
  | { readonly kind: "outbox-error"; readonly message: string; readonly dbError?: DbError };

function outboxError(message: string, dbError?: DbError): MailError {
  return {
    kind: "outbox-error",
    message,
    ...(dbError !== undefined ? { dbError } : {}),
  };
}

/** A prepared `MAIL` outbox item ready to insert into `outbox_messages`. */
export interface MailOutboxItem {
  readonly type: "MAIL";
  readonly id: string;
  readonly payload: string;
}

/**
 * Prepared transactional mail step returned by `mails.mail(cx, msg)`.
 *
 * - Attach to a `@seroni/usecase` `Plan` with `andMail(plan, cx, step)` so the `MAIL` row commits
 *   atomically in the use case's transaction (and rolls back on conflict or failure).
 * - In a transaction of your own, call `step.afterCommit()` once it commits to increment `fw_mail_messages_total{type}`
 *   and emit the contract's INFO log line (idempotent: runs at most once).
 */
export interface MailStep {
  readonly id: string;
  readonly driver: MailDriver;
  readonly mailType: string;
  /** The `MAIL` outbox item when `driver` is `platform` or `smtp`, or `undefined` when `log`. */
  readonly item: MailOutboxItem | undefined;
  /** Writes the `MAIL` row inside `tx` (no-op when `driver === "log"`). */
  write(tx: Tx): Promise<Result<void, MailError>>;
  /** Counts (`fw_mail_messages_total{type}`) and logs metadata once after commit (runs at most once). */
  afterCommit(): void;
}

type ReportData =
  | {
      readonly kind: "outbox";
      readonly mailId: string;
      readonly mailType: string;
      readonly client: string;
      readonly recipients: number;
    }
  | {
      readonly kind: "log";
      readonly mailId: string;
      readonly mailType: string;
      readonly client: string;
      readonly to: string;
      readonly cc?: string;
      readonly bcc?: string;
      readonly subject: string;
      readonly text: string;
      readonly htmlBytes: number;
    };

function addressList(list: readonly Address[]): string {
  return list.map((a) => a.address).join(", ");
}

function buildReportData(driver: MailDriver, ctx: Context, mailId: string, mail: Mail): ReportData {
  const mailType = mail.mailType.code;
  const client = ctx.client;
  if (driver !== MailDriver.LOG) {
    return {
      kind: "outbox",
      mailId,
      mailType,
      client,
      recipients: mail.recipientCount,
    };
  }
  return {
    kind: "log",
    mailId,
    mailType,
    client,
    to: addressList(mail.to),
    ...(mail.cc.length > 0 ? { cc: addressList(mail.cc) } : {}),
    ...(mail.bcc.length > 0 ? { bcc: addressList(mail.bcc) } : {}),
    subject: mail.subject,
    text: mail.text ?? "",
    htmlBytes: mail.html !== undefined ? Buffer.byteLength(mail.html, "utf8") : 0,
  };
}

function recordAndLog(
  report: ReportData,
  counter: CounterFamily,
  logger: Logger,
  ctx: Context,
): void {
  counter.labels(report.mailType).inc();
  if (report.kind === "outbox") {
    logger.info(
      "mail written to the outbox",
      {
        mail_id: report.mailId,
        mail_type: report.mailType,
        client: report.client,
        recipients: report.recipients,
      },
      ctx,
    );
  } else {
    const fields: Record<string, unknown> = {
      mail_id: report.mailId,
      mail_type: report.mailType,
      client: report.client,
      to: report.to,
      subject: report.subject,
      text: report.text,
      html_bytes: report.htmlBytes,
    };
    if (report.cc !== undefined) fields["cc"] = report.cc;
    if (report.bcc !== undefined) fields["bcc"] = report.bcc;
    logger.info("mail not sent (mail.driver=log)", fields, ctx);
  }
}

async function insertMailOutboxRow(
  tx: Tx,
  clock: Clock,
  ctx: Context,
  item: MailOutboxItem,
): Promise<Result<void, DbError>> {
  const now = clock.now();
  const ts = formatUtcMicros(now);
  const payloadSize = Buffer.byteLength(item.payload, "utf8");
  const res = await tx.execute(OUTBOX_INSERT_WITH_HEADERS_SQL, [
    item.id,
    item.type,
    null,
    item.payload,
    0,
    ts,
    ts,
    ctx.client,
    payloadSize,
    outboxTraceHeaders(now),
  ]);
  if (!res.ok) return res;
  return ok(undefined);
}

/**
 * Adds a prepared mail to a use case's plan: the `MAIL` row is written in the use case's
 * transaction, and the message is counted and logged once after the commit, never for an attempt
 * that rolled back. With `mail.driver=log` there is no row, only the count and the log line.
 */
export function andMail<E extends DomainEvent>(
  plan: Plan<E>,
  ctx: Context,
  step: MailStep,
): Plan<E> {
  return andStep(plan, {
    client: ctx.client,
    stage: "outbox",
    async write(tx) {
      const res = await step.write(tx);
      if (res.ok) return res;
      return err(
        res.error.kind === "outbox-error" && res.error.dbError !== undefined
          ? res.error.dbError
          : { kind: "other", message: res.error.message },
      );
    },
    afterCommit: () => step.afterCommit(),
  });
}

const INSPECT_SYM = Symbol.for("nodejs.util.inspect.custom");

/**
 * Built mail service: prepares use-case plan steps (`mail`), sends notifications outside use cases
 * (`send`, `sendAlone`), and delivers `MAIL` outbox payloads over SMTP in standalone mode
 * (`deliverOutboxItem`).
 */
export class Mails {
  readonly #driver: MailDriver;
  readonly #smtp: SmtpConfig | undefined;
  readonly #ids: Ids;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #counter: CounterFamily;
  readonly #types: readonly MailType[];
  readonly #declaredTypes: ReadonlySet<MailType>;
  readonly #db: Db | undefined;

  /** @internal Built via `MailDeclared.build(...)`. */
  constructor(opts: {
    readonly driver: MailDriver;
    readonly smtp: SmtpConfig | undefined;
    readonly ids: Ids;
    readonly clock: Clock;
    readonly logger: Logger;
    readonly counter: CounterFamily;
    readonly types: readonly MailType[];
    readonly db: Db | undefined;
  }) {
    this.#driver = opts.driver;
    this.#smtp = opts.smtp;
    this.#ids = opts.ids;
    this.#clock = opts.clock;
    this.#logger = opts.logger;
    this.#counter = opts.counter;
    this.#types = Object.freeze([...opts.types]);
    this.#declaredTypes = new Set(opts.types);
    this.#db = opts.db;
  }

  /** The active mail driver (`"platform"`, `"smtp"`, or `"log"`). */
  get driver(): MailDriver {
    return this.#driver;
  }

  /** Declared message types in declaration order. */
  get types(): readonly MailType[] {
    return this.#types;
  }

  /** Builds the platform definition-sync request payload. */
  mailTypeDefinitions(): MailTypeSyncRequest {
    return buildMailTypeDefinitions(this.#types);
  }

  /** Generates a new TSID for a message. */
  generateId(): string {
    return this.#ids.generate();
  }

  #checkDeclared(mail: Mail): Result<void, MailError> {
    if (!this.#declaredTypes.has(mail.mailType)) {
      return err(
        invalidMessageError(
          InvalidMessageReason.TYPE_NOT_DECLARED,
          `the message type ${JSON.stringify(mail.mailType.code)} was not declared on this application: give it to mailModule`,
        ),
      );
    }
    return ok(undefined);
  }

  /**
   * Prepares a `MailStep` for sending `mail` atomically inside a use case's plan (mail contract
   * section 4). Call inside `UseCase.execute`: a retried attempt gets a fresh TSID for its own row.
   */
  mail(ctx: Context, mail: Mail): Result<MailStep, MailError> {
    const check = this.#checkDeclared(mail);
    if (!check.ok) return check;

    const id = this.#ids.generate();
    const report = buildReportData(this.#driver, ctx, id, mail);
    const item: MailOutboxItem | undefined =
      this.#driver === MailDriver.LOG
        ? undefined
        : Object.freeze({
            type: "MAIL" as const,
            id,
            payload: mailItemJson(ctx, id, mail),
          });

    let reported = false;
    const counter = this.#counter;
    const logger = this.#logger;
    const clock = this.#clock;

    return ok({
      id,
      driver: this.#driver,
      mailType: mail.mailType.code,
      item,
      async write(tx: Tx): Promise<Result<void, MailError>> {
        if (item === undefined) return ok(undefined);
        const res = await insertMailOutboxRow(tx, clock, ctx, item);
        if (!res.ok) {
          return err(outboxError(`mail: outbox write failed: ${res.error.message}`, res.error));
        }
        return ok(undefined);
      },
      afterCommit(): void {
        if (reported) return;
        reported = true;
        recordAndLog(report, counter, logger, ctx);
      },
    });
  }

  /**
   * Sends `mail` inside a caller-owned transaction (mail contract section 4), for a receiver that
   * only notifies. Counts and logs when written (since this method cannot observe the caller's commit).
   */
  async send(tx: Tx, ctx: Context, mail: Mail): Promise<Result<void, MailError>> {
    const check = this.#checkDeclared(mail);
    if (!check.ok) return check;
    return this.#inSpan(mail, () => this.#send(tx, ctx, mail));
  }

  /** The span the row's `headers` name, as Go's `mail send`. */
  #inSpan(
    mail: Mail,
    fn: () => Promise<Result<void, MailError>>,
  ): Promise<Result<void, MailError>> {
    const attrs = { "fw.mail.type": mail.mailType.code, "fw.mail.driver": this.#driver };
    return childSpan("INTERNAL", "mail send", attrs, async (span) => {
      const res = await fn();
      if (!res.ok) span?.markFailed("the mail was not written");
      return res;
    });
  }

  async #send(tx: Tx, ctx: Context, mail: Mail): Promise<Result<void, MailError>> {
    const id = this.#ids.generate();
    const report = buildReportData(this.#driver, ctx, id, mail);
    if (this.#driver === MailDriver.PLATFORM || this.#driver === MailDriver.SMTP) {
      const item: MailOutboxItem = {
        type: "MAIL",
        id,
        payload: mailItemJson(ctx, id, mail),
      };
      const res = await insertMailOutboxRow(tx, this.#clock, ctx, item);
      if (!res.ok) {
        return err(outboxError(`mail: outbox write failed: ${res.error.message}`, res.error));
      }
    }
    recordAndLog(report, this.#counter, this.#logger, ctx);
    return ok(undefined);
  }

  /**
   * Sends `mail` in its own `READ COMMITTED` transaction on the default database instance
   * (with `mail.driver=log`, opens no transaction and writes nothing). Counts and logs once committed.
   */
  async sendAlone(ctx: Context, mail: Mail): Promise<Result<void, MailError>> {
    const check = this.#checkDeclared(mail);
    if (!check.ok) return check;
    return this.#inSpan(mail, () => this.#sendAlone(ctx, mail));
  }

  async #sendAlone(ctx: Context, mail: Mail): Promise<Result<void, MailError>> {
    const id = this.#ids.generate();
    const report = buildReportData(this.#driver, ctx, id, mail);
    if (this.#driver === MailDriver.PLATFORM || this.#driver === MailDriver.SMTP) {
      if (this.#db === undefined) {
        return err(outboxError("outbox mail driver has no database configured"));
      }
      const item: MailOutboxItem = {
        type: "MAIL",
        id,
        payload: mailItemJson(ctx, id, mail),
      };
      const txRes = await withTransaction<void, MailError>(
        this.#db,
        async (tx) => {
          const writeRes = await insertMailOutboxRow(tx, this.#clock, ctx, item);
          if (!writeRes.ok) {
            return err(
              outboxError(`mail: outbox write failed: ${writeRes.error.message}`, writeRes.error),
            );
          }
          return ok(undefined);
        },
        (dbErr) => outboxError(`mail: outbox write failed: ${dbErr.message}`, dbErr),
      );
      if (!txRes.ok) return txRes;
    }
    recordAndLog(report, this.#counter, this.#logger, ctx);
    return ok(undefined);
  }

  /**
   * Delivers one serialized `MAIL` outbox JSON payload over SMTP (`mail.driver=smtp`).
   * Errors never contain recipient addresses or SMTP credentials.
   */
  async deliverOutboxItem(payloadJson: string): Promise<Result<void, string>> {
    if (this.#smtp === undefined) {
      return err("mail: deliverOutboxItem requires mail.driver=smtp");
    }
    const res = await deliverOutboxJsonSmtp(this.#smtp, payloadJson);
    if (res.ok) {
      let id = "";
      let mailType = "";
      let recipientCount = 0;
      try {
        const parsed = JSON.parse(payloadJson) as Record<string, unknown>;
        if (typeof parsed["id"] === "string") id = parsed["id"];
        if (typeof parsed["type"] === "string") mailType = parsed["type"];
        const countArr = (v: unknown): number => (Array.isArray(v) ? v.length : 0);
        recipientCount =
          countArr(parsed["to"]) + countArr(parsed["cc"]) + countArr(parsed["bcc"]);
      } catch {
        // already validated in deliverOutboxJsonSmtp
      }
      this.#logger.info("mail delivered via smtp", {
        mail_id: id,
        mail_type: mailType,
        recipients: recipientCount,
      });
    }
    return res;
  }

  [INSPECT_SYM](): string {
    return `Mails { driver: ${JSON.stringify(this.#driver)}, types: ${this.#types.length} }`;
  }
}

const CLAIM_MAIL_SQL = `
WITH candidate AS (
    SELECT id
      FROM outbox_messages
     WHERE status = 0
       AND type = 'MAIL'
       AND updated_at <= $1::timestamptz
     ORDER BY created_at, id
     LIMIT 1
     FOR UPDATE SKIP LOCKED
)
UPDATE outbox_messages m
   SET status = 9, updated_at = $1::timestamptz
  FROM candidate c
 WHERE m.id = c.id
 RETURNING m.id, m.payload, m.retry_count
`;

// The statuses, messages and bounds of go/outbox/worker.go. A row is finished only by the claim that holds it.
const RECOVER_MAIL_SQL = `
UPDATE outbox_messages
   SET status = CASE WHEN retry_count + 1 >= $3::int THEN 2 ELSE 0 END,
       retry_count = LEAST(retry_count + 1, 32767),
       updated_at = $1::timestamptz,
       error_message = CASE WHEN retry_count + 1 >= $3::int THEN 'lease expired (max retries exceeded)' ELSE 'lease expired' END
 WHERE status = 9 AND type = 'MAIL' AND updated_at < $2::timestamptz
`;
const HELD = "WHERE id = $1 AND status = 9 AND updated_at = $3::timestamptz";
const MAIL_HANDLED_SQL = `UPDATE outbox_messages SET status = 1, updated_at = $2::timestamptz, error_message = NULL ${HELD}`;
const MAIL_RETRY_SQL = `UPDATE outbox_messages SET status = 0, retry_count = retry_count + 1, updated_at = $2::timestamptz, error_message = $4 ${HELD}`;
const MAIL_DEAD_LETTER_SQL = `UPDATE outbox_messages SET status = 2, updated_at = $2::timestamptz, error_message = $4 ${HELD}`;

export interface ProcessMailBatchOptions {
  readonly batchSize?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly maxRetries?: number;
  /** How long a claimed row may stay unfinished before it is tried again (default 5 minutes). */
  readonly leaseMs?: number;
  readonly clock?: Clock;
}

/**
 * Delivers up to `batchSize` pending `MAIL` rows of `outbox_messages` over SMTP, one claim at a time
 * (`docs/contracts/standalone.md` sections 2 and 4), and returns how many it took. A failed delivery is
 * retried with exponential backoff up to `maxRetries`, then dead-lettered (`status = 2`), as is a message
 * past its `expiresAt` (`EXPIRED`).
 */
export async function processPendingMailBatch(
  db: Db,
  mails: Mails,
  opts?: ProcessMailBatchOptions,
): Promise<Result<number, StartupError | DbError>> {
  if (mails.driver === MailDriver.LOG) {
    return ok(0);
  }
  if (mails.driver === MailDriver.PLATFORM) {
    return err(
      startupError([
        {
          module: MAIL_MODULE_ID,
          key: "processPendingMailBatch",
          message:
            "mail.driver is platform; standalone SMTP delivery requires mail.driver=smtp",
        },
      ]),
    );
  }

  const clock = opts?.clock ?? systemClock();
  const batchSize = opts?.batchSize ?? 16;
  const baseBackoffMs = opts?.baseBackoffMs ?? 5_000;
  const maxBackoffMs = opts?.maxBackoffMs ?? 5 * 60 * 1000;
  const maxRetries = opts?.maxRetries ?? 10;
  const leaseMs = opts?.leaseMs ?? 5 * 60 * 1000;

  const start = clock.now();
  const recovered = await db.execute(RECOVER_MAIL_SQL, [
    formatUtcMicros(start),
    formatUtcMicros(instantFromMillis(start - leaseMs)),
    maxRetries,
  ]);
  if (!recovered.ok) return recovered;

  let taken = 0;
  while (taken < batchSize) {
    const now = clock.now();
    const claimedAt = formatUtcMicros(now);
    const claimed = await db.query(CLAIM_MAIL_SQL, [claimedAt]);
    if (!claimed.ok) return claimed;
    const row = claimed.value.rows[0];
    if (row === undefined) break;
    taken++;
    const id = String(row["id"]);
    const payload = String(row["payload"]);
    const retryCount = Number(row["retry_count"] ?? 0);

    const res = isExpired(payload, now) ? err("EXPIRED") : await mails.deliverOutboxItem(payload);
    const doneAt = clock.now();
    let finished: Result<unknown, DbError>;
    if (res.ok) {
      finished = await db.execute(MAIL_HANDLED_SQL, [id, formatUtcMicros(doneAt), claimedAt]);
    } else if (res.error === "EXPIRED" || retryCount + 1 >= maxRetries) {
      finished = await db.execute(MAIL_DEAD_LETTER_SQL, [
        id,
        formatUtcMicros(doneAt),
        claimedAt,
        res.error.slice(0, 1000),
      ]);
    } else {
      const delayMs = Math.min(baseBackoffMs * 2 ** Math.min(retryCount, 20), maxBackoffMs);
      const nextAt = instantFromMillis(doneAt + Math.max(1, Math.trunc(delayMs)));
      finished = await db.execute(MAIL_RETRY_SQL, [
        id,
        formatUtcMicros(nextAt),
        claimedAt,
        res.error.slice(0, 1000),
      ]);
    }
    if (!finished.ok) return finished;
  }
  return ok(taken);
}

function isExpired(payload: string, now: Instant): boolean {
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    if (typeof parsed["expiresAt"] !== "string") return false;
    const exp = parseRfc3339(parsed["expiresAt"]);
    return exp.ok && exp.value <= now;
  } catch {
    return false; // deliverOutboxItem refuses a payload that cannot be read
  }
}
