import {
  Setting,
  childSpan,
  err,
  formatUtcMicros,
  ok,
  parseRfc3339,
  startupError,
  type ApplicationCode,
  type Boot,
  type Clock,
  type Context,
  type CounterFamily,
  type Declarations,
  type Ids,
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
  mailItem,
  mailItemJson,
  type Address,
  type InvalidMessageError,
  type Mail,
  type MailItem,
  type MailType,
} from "./message.ts";
import { envelopeAddress } from "./mime.ts";
import type { MailSender } from "./sender.ts";
import { SmtpTlsMode, containsCrlf, smtpSender, type SmtpConfig } from "./smtp.ts";

/** The mail module's id and claimed configuration component (`"mail"`). */
export const MAIL_MODULE_ID = "mail";

/**
 * Configured value of `mail.driver` (mail contract section 6). `smtp` and `custom` are the direct
 * drivers: they write no outbox row and send through a `MailSender` once the run has committed. A
 * direct driver is not durable (see `MailSender`).
 */
export const MailDriver = {
  /** Writes a `MAIL` row to `outbox_messages`; the platform sends it. */
  PLATFORM: "platform",
  /** Sends over SMTP with the built-in sender (`mail.smtp.*`); no outbox row. */
  SMTP: "smtp",
  /** Sends with the `MailSender` given to `MailDeclared.build` as `sender`; no outbox row. */
  CUSTOM: "custom",
  /** Writes no outbox row and logs each message at INFO after commit (allowed only in `local` or `test`). */
  LOG: "log",
} as const;

export type MailDriver = (typeof MailDriver)[keyof typeof MailDriver];

/** Setting specifications declared by `mailModule`. */
export const mailSettings = {
  /** `mail.driver` (optional): defaults to `log` when `APP_ENV` is `local` or `test`, otherwise `platform`. */
  driver: Setting.enum(
    "mail.driver",
    [MailDriver.PLATFORM, MailDriver.SMTP, MailDriver.CUSTOM, MailDriver.LOG] as const,
    "How mail is sent: platform (a MAIL row of the outbox, sent by the platform), smtp (sent directly over SMTP once the use case has committed; not durable), custom (sent directly by the sender the application gives in code; not durable), or log (nothing is sent, each message is logged; only when APP_ENV is local or test). Default: log when APP_ENV is local or test, otherwise platform.",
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
  /**
   * The sender of `mail.driver=custom`, required with it and refused with any other driver. It is
   * allowed in every environment.
   */
  readonly sender?: MailSender;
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

  if (driver === MailDriver.CUSTOM && opts?.sender === undefined) {
    problems.push({
      module: MAIL_MODULE_ID,
      key: "mail.driver",
      message: "custom sends with the sender given in code: pass sender to MailDeclared.build",
    });
  } else if (driver !== MailDriver.CUSTOM && opts?.sender !== undefined) {
    problems.push({
      module: MAIL_MODULE_ID,
      key: "mail.driver",
      message: `a sender is given in code, but mail.driver is ${driver}: set mail.driver to custom, or give no sender`,
    });
  }

  let counter: CounterFamily | undefined;
  let failures: CounterFamily | undefined;
  try {
    counter = boot.metrics.counter(
      "fw_mail_messages_total",
      "Mails written to the outbox or handed to the sender, by message type (the log driver counts too).",
      "type",
    );
    failures = boot.metrics.counter(
      "fw_mail_send_failures_total",
      "Mails a direct driver (smtp, custom) failed to send, by message type.",
      "type",
    );
  } catch (e: unknown) {
    problems.push({
      module: MAIL_MODULE_ID,
      message: e instanceof Error ? e.message : String(e),
    });
  }

  if (problems.length > 0 || counter === undefined || failures === undefined) {
    return err(startupError(problems));
  }

  let sender: MailSender | undefined;
  if (driver === MailDriver.SMTP && smtpCfg !== undefined) sender = smtpSender(smtpCfg);
  else if (driver === MailDriver.CUSTOM) sender = opts?.sender;

  if (driver === MailDriver.LOG) {
    boot.logger.info("mail: mail.driver is log: no mail is sent, each message is logged");
  }

  return ok(
    new Mails({
      driver,
      sender,
      ids: boot.ids,
      clock: boot.clock,
      logger: boot.logger,
      counter,
      failures,
      types,
      db,
    }),
  );
}

/** Errors returned by `Mails` operations. */
export type MailError =
  | InvalidMessageError
  | { readonly kind: "outbox-error"; readonly message: string; readonly dbError?: DbError }
  /** A direct driver's sender failed (`sendAlone`); the message is the sender's error. */
  | { readonly kind: "send-failed"; readonly message: string }
  /** `send` in the caller's transaction under a direct driver, which cannot see that commit. */
  | { readonly kind: "send-in-transaction-refused"; readonly message: string }
  /**
   * `sendAlone` under a direct driver for a mail whose `expiresAt` has passed: no sender was called.
   * Not a send failure: a dispatch job's handler acknowledges the job instead of having it delivered again.
   */
  | { readonly kind: "expired"; readonly message: string };

function outboxError(message: string, dbError?: DbError): MailError {
  return {
    kind: "outbox-error",
    message,
    ...(dbError !== undefined ? { dbError } : {}),
  };
}

function isDirect(driver: MailDriver): boolean {
  return driver === MailDriver.SMTP || driver === MailDriver.CUSTOM;
}

/** A prepared `MAIL` outbox item ready to insert into `outbox_messages`. */
export interface MailOutboxItem {
  readonly type: "MAIL";
  readonly id: string;
  readonly payload: string;
}

/**
 * Prepared mail step returned by `mails.mail(cx, msg)`. Attach it to a `@seroni/usecase` `Plan`
 * with `andMail(plan, cx, step)`:
 *
 * - `platform`: the `MAIL` row commits atomically in the use case's transaction (and rolls back on
 *   conflict or failure); the message is counted and logged after the commit.
 * - `smtp`, `custom`: nothing is written; the sender is called once the run has committed, never
 *   for an attempt that was discarded or a run that failed. A sender error cannot fail the use case,
 *   which has committed: it is logged at ERROR and counted in `fw_mail_send_failures_total{type}`.
 * - `log`: nothing is written or sent; the message is counted and logged after the commit.
 */
export interface MailStep {
  readonly id: string;
  readonly driver: MailDriver;
  readonly mailType: string;
  /** The `MAIL` outbox item when `driver` is `platform`, otherwise `undefined`. */
  readonly item: MailOutboxItem | undefined;
  /** Writes the `MAIL` row inside `tx` (no-op unless `driver === "platform"`). */
  write(tx: Tx): Promise<Result<void, MailError>>;
  /**
   * After the commit: sends (direct drivers), then counts (`fw_mail_messages_total{type}`) and logs
   * once. Runs at most once; never rejects.
   */
  afterCommit(): Promise<void>;
}

type ReportData =
  | {
      readonly kind: "outbox" | "sent";
      readonly driver: MailDriver;
      readonly mailId: string;
      readonly mailType: string;
      readonly client: string;
      readonly recipients: number;
      readonly reference?: string;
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
      kind: isDirect(driver) ? "sent" : "outbox",
      driver,
      mailId,
      mailType,
      client,
      recipients: mail.recipientCount,
      ...(mail.reference !== undefined ? { reference: mail.reference } : {}),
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
  if (report.kind === "log") {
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
    return;
  }
  logger.info(
    report.kind === "outbox" ? "mail written to the outbox" : `mail sent (mail.driver=${report.driver})`,
    {
      mail_id: report.mailId,
      mail_type: report.mailType,
      client: report.client,
      recipients: report.recipients,
    },
    ctx,
  );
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

/** Calls `sender`; a rejection or a throw is an error like any other. */
async function callSender(sender: MailSender, item: MailItem): Promise<Result<void, string>> {
  try {
    const res = await sender.send(item);
    if (res === null || typeof res !== "object" || typeof res.ok !== "boolean") {
      return err("the mail sender did not answer a Result");
    }
    return res;
  } catch (e: unknown) {
    return err(e instanceof Error ? e.message : String(e));
  }
}

/**
 * Adds a prepared mail to a use case's plan (see `MailStep`): with `platform` the `MAIL` row is
 * written in the use case's transaction; with `smtp` or `custom` the mail is sent once the run has
 * committed; with every driver it is counted and logged once after the commit, never for an attempt
 * that rolled back.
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
 * Built mail service: prepares use-case plan steps (`mail`) and sends notifications outside use
 * cases (`send` in a transaction the caller owns, `sendAlone` on its own).
 */
export class Mails {
  readonly #driver: MailDriver;
  readonly #sender: MailSender | undefined;
  readonly #ids: Ids;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #counter: CounterFamily;
  readonly #failures: CounterFamily;
  readonly #types: readonly MailType[];
  readonly #declaredTypes: ReadonlySet<MailType>;
  readonly #db: Db | undefined;

  /** @internal Built via `MailDeclared.build(...)`. */
  constructor(opts: {
    readonly driver: MailDriver;
    readonly sender: MailSender | undefined;
    readonly ids: Ids;
    readonly clock: Clock;
    readonly logger: Logger;
    readonly counter: CounterFamily;
    readonly failures: CounterFamily;
    readonly types: readonly MailType[];
    readonly db: Db | undefined;
  }) {
    this.#driver = opts.driver;
    this.#sender = opts.sender;
    this.#ids = opts.ids;
    this.#clock = opts.clock;
    this.#logger = opts.logger;
    this.#counter = opts.counter;
    this.#failures = opts.failures;
    this.#types = Object.freeze([...opts.types]);
    this.#declaredTypes = new Set(opts.types);
    this.#db = opts.db;
  }

  /** The active mail driver (`"platform"`, `"smtp"`, `"custom"`, or `"log"`). */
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

  /** Whether `item`'s `expiresAt` has passed on the application's clock. */
  #expired(item: MailItem): boolean {
    if (item.expiresAt === undefined) return false;
    const at = parseRfc3339(item.expiresAt);
    return at.ok && at.value <= this.#clock.now();
  }

  /** Hands `item` to the sender; counts and logs a success, returns the sender's error. */
  async #deliver(ctx: Context, item: MailItem, report: ReportData): Promise<Result<void, string>> {
    const sender = this.#sender;
    if (sender === undefined) return err(`mail.driver ${this.#driver} has no sender`);
    const res = await callSender(sender, item);
    if (res.ok) {
      recordAndLog(report, this.#counter, this.#logger, ctx);
    } else {
      this.#failures.labels(item.type).inc();
    }
    return res;
  }

  /**
   * Prepares a `MailStep` for `mail` inside a use case's plan (mail contract section 4); attach it
   * with `andMail`. Call inside `UseCase.execute`: a retried attempt gets a fresh TSID.
   *
   * With a direct driver (`smtp`, `custom`) the mail is sent when the run's after-commit steps run,
   * and the run returns once the sender has answered. A mail whose `expiresAt` has passed by then is
   * not sent: one WARN line, not a send failure.
   *
   * Joined runs (`runJoined`): the after-commit steps run when the run's savepoint is released, and
   * the caller's transaction can still roll back after that, so a direct driver can send a mail for a
   * change that is then undone. With a direct driver, do not send from a joined run whose caller may
   * roll back: use the platform driver, or `sendAlone` after the caller's commit.
   */
  mail(ctx: Context, mail: Mail): Result<MailStep, MailError> {
    const check = this.#checkDeclared(mail);
    if (!check.ok) return check;

    const id = this.#ids.generate();
    const driver = this.#driver;
    const report = buildReportData(driver, ctx, id, mail);
    const item: MailOutboxItem | undefined =
      driver === MailDriver.PLATFORM
        ? Object.freeze({
            type: "MAIL" as const,
            id,
            payload: mailItemJson(ctx, id, mail),
          })
        : undefined;
    const direct = isDirect(driver) ? mailItem(ctx, id, mail) : undefined;

    let reported = false;
    const counter = this.#counter;
    const logger = this.#logger;
    const clock = this.#clock;
    const deliver = (i: MailItem): Promise<Result<void, string>> => this.#deliver(ctx, i, report);
    const expired = (i: MailItem): boolean => this.#expired(i);

    return ok({
      id,
      driver,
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
      async afterCommit(): Promise<void> {
        if (reported) return;
        reported = true;
        if (direct === undefined) {
          recordAndLog(report, counter, logger, ctx);
          return;
        }
        if (expired(direct)) {
          logger.warn(
            "mail not sent: it expired before it could be sent",
            {
              mail_id: id,
              mail_type: direct.type,
              ...(direct.reference !== undefined ? { reference: direct.reference } : {}),
              driver,
            },
            ctx,
          );
          return;
        }
        const sent = await deliver(direct);
        if (!sent.ok) {
          logger.error(
            "mail not sent; the use case stays committed",
            {
              mail_id: id,
              mail_type: direct.type,
              ...(direct.reference !== undefined ? { reference: direct.reference } : {}),
              driver,
              error: sent.error,
            },
            ctx,
          );
        }
      },
    });
  }

  /**
   * Sends `mail` inside a transaction the caller owns (mail contract section 4), for a receiver that
   * only notifies: with `platform` the `MAIL` row is written in `tx`; with `log` it is logged. Counts
   * and logs when written, since this method cannot see the caller's commit.
   *
   * Refused with `smtp` and `custom` (`send-in-transaction-refused`): the module cannot see the
   * caller's commit and must not send a mail for a transaction that rolls back. Add the mail to a use
   * case's plan (`mail` + `andMail`), or call `sendAlone` after the commit.
   */
  async send(tx: Tx, ctx: Context, mail: Mail): Promise<Result<void, MailError>> {
    const check = this.#checkDeclared(mail);
    if (!check.ok) return check;
    if (isDirect(this.#driver)) {
      return err({
        kind: "send-in-transaction-refused",
        message: `mail.driver is ${this.#driver}: a mail is not sent from a transaction the caller owns, which may still roll back. Add it to the use case's plan (mails.mail and andMail) to send it once the run commits, or call sendAlone after your commit (from a dispatch job's handler for a mail that must not be lost)`,
      });
    }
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
    if (this.#driver === MailDriver.PLATFORM) {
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
   * Sends `mail` on its own. With `platform`, writes the `MAIL` row in its own `READ COMMITTED`
   * transaction on the default database instance; with `log`, writes nothing. With `smtp` or
   * `custom`, calls the sender at once and returns its error (`send-failed`, counted in
   * `fw_mail_send_failures_total{type}`): this is the call a dispatch job's handler makes for a
   * durable mail, returning the error so the job is delivered again. A mail whose `expiresAt` has
   * passed is not sent and answers `expired`, which the handler acknowledges. Counts and logs once the
   * mail is written or handed over.
   */
  async sendAlone(ctx: Context, mail: Mail): Promise<Result<void, MailError>> {
    const check = this.#checkDeclared(mail);
    if (!check.ok) return check;
    return this.#inSpan(mail, () => this.#sendAlone(ctx, mail));
  }

  async #sendAlone(ctx: Context, mail: Mail): Promise<Result<void, MailError>> {
    const id = this.#ids.generate();
    const report = buildReportData(this.#driver, ctx, id, mail);
    if (isDirect(this.#driver)) {
      const item = mailItem(ctx, id, mail);
      if (this.#expired(item)) {
        return err({
          kind: "expired",
          message: `the mail expired at ${item.expiresAt ?? ""} before it could be sent; no sender was called`,
        });
      }
      const sent = await this.#deliver(ctx, item, report);
      return sent.ok ? ok(undefined) : err({ kind: "send-failed", message: sent.error });
    }
    if (this.#driver === MailDriver.PLATFORM) {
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

  [INSPECT_SYM](): string {
    return `Mails { driver: ${JSON.stringify(this.#driver)}, types: ${this.#types.length} }`;
  }
}
