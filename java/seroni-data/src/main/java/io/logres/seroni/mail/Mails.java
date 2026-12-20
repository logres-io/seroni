package io.logres.seroni.mail;

import io.logres.seroni.config.Config;
import io.logres.seroni.config.Setting;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Ids;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.database.Database;
import io.logres.seroni.metrics.Counter;
import io.logres.seroni.usecase.ModuleStep;
import io.logres.seroni.usecase.OutboxItem;
import io.logres.seroni.usecase.OutboxWriter;
import io.logres.seroni.usecase.Tx;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Duration;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.spi.LoggingEventBuilder;

/**
 * The built mail module: the plan step of a use case's mail ({@link #mail}) and sending outside a use
 * case ({@link #send}, {@link #sendAlone}).
 */
public final class Mails {

  /** The module's id; it claims the configuration component {@code mail}. */
  public static final String ID = "mail";

  /** The values of {@code mail.driver}. */
  public enum Driver {
    /** A {@code MAIL} row of the outbox, written with the change; the platform sends it. */
    PLATFORM,
    /**
     * No outbox row: the built-in SMTP sender ({@code mail.smtp.*}) sends the mail directly, once
     * the use case's run has committed. Permitted in every environment. Not durable: a crash between
     * the commit and the send, or a provider outage, loses the mail. For a mail that must not be
     * lost, send it from a dispatch job's handler with {@link Mails#sendAlone}, or use the platform
     * driver.
     */
    SMTP,
    /**
     * No outbox row: the {@link MailSender} given to {@link Mails#build(Boot, Declared, Database,
     * OutboxWriter, MailSender)} sends the mail directly, once the use case's run has committed.
     * Permitted in every environment, and not durable in the same way as {@link #SMTP}.
     */
    CUSTOM,
    /**
     * Nothing is written and nothing is sent: each message is logged once the run commits (its id,
     * type, client, recipients, subject and text body; the HTML body's length only), so a developer
     * can read a sign-in link from the console. Refused unless {@code APP_ENV} is local or test.
     */
    LOG
  }

  /** Transport security mode for {@link Driver#SMTP}. */
  public enum SmtpTlsMode {
    /** Plain connection upgraded via STARTTLS (default, typically port 587). */
    STARTTLS,
    /** Implicit TLS connection (typically port 465). */
    TLS,
    /** Plain SMTP without TLS; refused unless {@code APP_ENV} is local or test. */
    NONE
  }

  /** {@code mail.driver}; unset, it is {@code log} when {@code APP_ENV} is local or test, otherwise {@code platform}. */
  public static final Setting<Driver> DRIVER =
      Setting.enumOf("mail.driver", List.of(Driver.values()))
          .describedAs(
              "How mail is sent: platform (a MAIL row of the outbox, sent by the platform), smtp (no outbox row; the built-in SMTP sender sends it directly once the change commits; not durable), custom (no outbox row; a MailSender given in code sends it directly; not durable), or log (nothing is sent, each message is logged; only when APP_ENV is local or test). Default: log when APP_ENV is local or test, otherwise platform.");

  public static final Setting<String> SMTP_HOST =
      Setting.string("mail.smtp.host").describedAs("SMTP server hostname when mail.driver is smtp.");

  public static final Setting<Integer> SMTP_PORT =
      Setting.integer("mail.smtp.port")
          .withDefault(587)
          .describedAs("SMTP server port when mail.driver is smtp (1 to 65535; default 587).");

  public static final Setting<String> SMTP_FROM =
      Setting.string("mail.smtp.from")
          .describedAs("Sender address (envelope and From header) when mail.driver is smtp.");

  public static final Setting<String> SMTP_USERNAME =
      Setting.string("mail.smtp.username")
          .describedAs("Optional SMTP AUTH username when mail.driver is smtp.");

  public static final Setting<io.logres.seroni.config.Secret> SMTP_PASSWORD =
      Setting.secret("mail.smtp.password")
          .describedAs("Optional SMTP AUTH password when mail.driver is smtp.");

  public static final Setting<SmtpTlsMode> SMTP_TLS =
      Setting.enumOf("mail.smtp.tls", List.of(SmtpTlsMode.values()))
          .withDefault(SmtpTlsMode.STARTTLS)
          .describedAs("TLS mode for mail.driver=smtp: starttls (default), tls (implicit TLS), or none (local/test only).");

  /**
   * Hands the declared types to what sends them to the platform's sync ({@code PlatformMail.sync()}
   * in {@code seroni-logres}).
   */
  @FunctionalInterface
  public interface Sync {

    /**
     * Called once while declaring, with the declared types in order.
     *
     * @param declarer the declarer for the mail module
     * @param types the declared types
     */
    void register(Declarer declarer, List<MailType> types);
  }

  private static final Logger LOG = LoggerFactory.getLogger(Mails.class);
  private static final Pattern CODE = Pattern.compile("[a-z][a-z0-9-]*(:[a-z][a-z0-9-]*){3}");

  /** Declared mail message types returned by {@link #declare(App, MailType...)}. */
  public record Declared(List<MailType> types) {}

  /** Declares {@code mail.driver} and the application's message types. */
  public static Declared declare(App app, MailType... types) {
    return declare(app, List.of(types));
  }

  /** Declares {@code mail.driver} and the application's message types. */
  public static Declared declare(App app, List<MailType> types) {
    return declare(app, types, null);
  }

  /** Declares {@code mail.driver}, the application's message types, and an optional platform sync. */
  public static Declared declare(App app, List<MailType> types, @Nullable Sync sync) {
    Declarer d = app.module(ID);
    d.claimComponent(ID);
    d.declare(DRIVER);
    d.declare(SMTP_HOST);
    d.declare(SMTP_PORT);
    d.declare(SMTP_FROM);
    d.declare(SMTP_USERNAME);
    d.declare(SMTP_PASSWORD);
    d.declare(SMTP_TLS);
    for (MailType t : types) {
      t.markDeclared();
    }
    List<MailType> copy = List.copyOf(types);
    if (sync != null) {
      sync.register(d, copy);
    }
    return new Declared(copy);
  }

  /** Builds {@link Mails} using the configured driver, with no custom sender. */
  public static Mails build(
      Boot boot,
      Declared declared,
      @Nullable Database database,
      @Nullable OutboxWriter outbox) {
    return build(boot, declared, database, outbox, null);
  }

  /**
   * Builds {@link Mails} using the configured driver. {@code sender} is required with {@code
   * mail.driver=custom} and refused with any other driver (a start-up problem either way).
   *
   * @param boot the boot context
   * @param declared what {@link #declare} returned
   * @param database the default database (the platform driver's {@code MAIL} rows)
   * @param outbox the outbox writer (the platform driver's {@code MAIL} rows)
   * @param sender the sender for {@code mail.driver=custom}, else null
   * @return the module
   */
  public static Mails build(
      Boot boot,
      Declared declared,
      @Nullable Database database,
      @Nullable OutboxWriter outbox,
      @Nullable MailSender sender) {
    Config config = boot.config();
    List<Problem> problems = new ArrayList<>();
    String env = config.environment();
    boolean local = env.equals("local") || env.equals("test");
    Driver driver =
        config.find(DRIVER).orElse(local ? Driver.LOG : Driver.PLATFORM);
    if (driver == Driver.LOG && !local) {
      problems.add(
          Problem.of(
              ID,
              DRIVER.key(),
              "log is allowed only when APP_ENV is local or test (it is '"
                  + env
                  + "'): a deployed service must not print mail to its log and send nothing"));
    }
    DataSource dataSource = database == null ? null : database.pooledDataSource();
    if (driver == Driver.PLATFORM && (outbox == null || dataSource == null)) {
      problems.add(
          Problem.of(
              ID,
              DRIVER.key(),
              "platform writes MAIL rows to the outbox: pass both Database and OutboxWriter to Mails.build"));
    }
    if (driver == Driver.CUSTOM && sender == null) {
      problems.add(
          Problem.of(
              ID,
              DRIVER.key(),
              "custom requires a MailSender: pass one to Mails.build"));
    }
    if (driver != Driver.CUSTOM && sender != null) {
      problems.add(
          Problem.of(
              ID,
              DRIVER.key(),
              "a MailSender was given to Mails.build, which only mail.driver=custom uses (the driver is "
                  + driver.name().toLowerCase(java.util.Locale.ROOT)
                  + ")"));
    }
    MailSender effective = sender;
    if (driver == Driver.SMTP) {
      String host = config.find(SMTP_HOST).map(String::trim).orElse("");
      int port = config.get(SMTP_PORT);
      String from = config.find(SMTP_FROM).map(String::trim).orElse("");
      SmtpTlsMode tlsMode = config.get(SMTP_TLS);
      if (host.isEmpty()) {
        problems.add(Problem.of(ID, SMTP_HOST.key(), "required when mail.driver is smtp"));
      }
      if (port < 1 || port > 65535) {
        problems.add(Problem.of(ID, SMTP_PORT.key(), "must be 1 to 65535 (got " + port + ")"));
      }
      if (from.isEmpty()) {
        problems.add(Problem.of(ID, SMTP_FROM.key(), "required when mail.driver is smtp"));
      } else if (SmtpDelivery.hasCrlf(from)) {
        problems.add(Problem.of(ID, SMTP_FROM.key(), "must not contain CR or LF characters"));
      } else {
        try {
          SmtpDelivery.extractEnvelopeAddress(from);
        } catch (IllegalArgumentException e) {
          problems.add(Problem.of(ID, SMTP_FROM.key(), "must be a valid email address"));
        }
      }
      if (tlsMode == SmtpTlsMode.NONE && !local) {
        problems.add(
            Problem.of(
                ID,
                SMTP_TLS.key(),
                "none is allowed only when APP_ENV is local or test (it is '" + env + "')"));
      }
      String username = config.find(SMTP_USERNAME).map(String::trim).orElse(null);
      String password = config.find(SMTP_PASSWORD).map(io.logres.seroni.config.Secret::reveal).orElse(null);
      effective = new SmtpDelivery(new SmtpDelivery.Config(host, port, from, username, password, tlsMode));
    }
    String appName = boot.appName();
    Set<String> seen = new HashSet<>();
    for (MailType t : declared.types()) {
      String prob = checkMailType(t, appName);
      if (prob != null) {
        problems.add(Problem.of(ID, "type " + t.code(), prob));
        continue;
      }
      if (!seen.add(t.code())) {
        problems.add(
            Problem.of(ID, "type " + t.code(), "two message types have the code '" + t.code() + "'"));
      }
    }
    if (!problems.isEmpty()) {
      throw new StartupException(problems);
    }
    Counter counter =
        boot.metrics()
            .counter(
                "fw_mail_messages_total",
                "Mails written to the outbox or handed to the sender, by message type (the log driver counts too).",
                "type");
    Counter failures =
        boot.metrics()
            .counter(
                "fw_mail_send_failures_total",
                "Mails a direct driver (smtp, custom) failed to send after the use case committed, by message type.",
                "type");
    if (driver == Driver.LOG) {
      LOG.info("mail: mail.driver is log: no mail is sent, each message is logged");
    }
    return new Mails(driver, effective, boot.ids(), counter, failures, boot.clock(), outbox, dataSource, declared.types());
  }

  private static @Nullable String checkMailType(MailType t, String application) {
    if (!CODE.matcher(t.code()).matches()) {
      return "the code must be {application}:{subdomain}:{aggregate}:{message}, four segments matching [a-z][a-z0-9-]*";
    }
    if (!t.code().substring(0, t.code().indexOf(':')).equals(application)) {
      return "the code must start with the application's code '" + application + "'";
    }
    if (t.name().isBlank()) {
      return "the name is blank";
    }
    Duration w = t.repeatWindow();
    if (w.isNegative() || w.compareTo(MailType.MAX_REPEAT_WINDOW) > 0) {
      return "the repeat window must be 0 (off) to 24h";
    }
    return null;
  }

  private final Driver driver;
  private final @Nullable MailSender sender;
  private final Ids ids;
  private final Counter count;
  private final Counter failures;
  private final InstantSource clock;
  private final @Nullable OutboxWriter outbox;
  private final @Nullable DataSource dataSource;
  private final List<MailType> types;

  private Mails(
      Driver driver,
      @Nullable MailSender sender,
      Ids ids,
      Counter count,
      Counter failures,
      InstantSource clock,
      @Nullable OutboxWriter outbox,
      @Nullable DataSource dataSource,
      List<MailType> types) {
    this.driver = driver;
    this.sender = sender;
    this.ids = ids;
    this.count = count;
    this.failures = failures;
    this.clock = clock;
    this.outbox = outbox;
    this.dataSource = dataSource;
    this.types = List.copyOf(types);
  }

  /**
   * The configured driver.
   *
   * @return the driver
   */
  public Driver driver() {
    return driver;
  }

  /**
   * The declared message types, in the order given.
   *
   * @return the types
   */
  public List<MailType> types() {
    return types;
  }

  private boolean direct() {
    return driver == Driver.SMTP || driver == Driver.CUSTOM;
  }

  /**
   * The plan step that sends {@code mail} with the use case's change (mail contract section 4), for
   * the context's client: add it to the plan with {@code plan.andStep(...)}.
   *
   * <ul>
   *   <li>With the platform driver it writes the {@code MAIL} row in the run's transaction, so the
   *       platform sends the mail only if the change commits.
   *   <li>With the smtp or custom driver it writes nothing: the sender is called once the run has
   *       committed, never for an attempt a conflict discarded, never for a run that failed. A
   *       sender's error cannot fail the use case, which has committed: it is logged at ERROR (the
   *       message id, type and reference; never a recipient) and counted in {@code
   *       fw_mail_send_failures_total{type}}. This is <b>not durable</b>: a crash between the commit
   *       and the send, or a provider outage, loses the mail. For a mail that must not be lost,
   *       write a dispatch job in the use case and call {@link #sendAlone} from its handler, or use
   *       the platform driver.
   *   <li>With the log driver it writes nothing and sends nothing.
   * </ul>
   *
   * <p>The send is awaited: the use case's run returns after the sender has answered (bounded by the
   * sender's own timeout; the built-in SMTP sender keeps its connect and read timeouts), never
   * started in the background. A mail whose {@code expiresAt} has passed is not sent: one WARN line,
   * not counted as a failure.
   *
   * <p><b>Joined runs:</b> in a run joined to a caller's transaction the after-commit step runs when
   * the run's savepoint is released, and the caller's transaction can still roll back, so a direct
   * driver can send a mail for a change that is then undone. With a direct driver do not send from a
   * joined run whose caller may roll back; use the platform driver, or {@link #sendAlone} after the
   * caller's commit. Nothing refuses it.
   *
   * <p>Either way the mail is counted ({@code fw_mail_messages_total{type}}: written, or handed to the
   * sender successfully) and logged once the run commits.
   *
   * <p>The message id is made here, so call it in {@code execute}, once per mail: a retried attempt
   * runs {@code execute} again and gets a new id. Correlate outcomes by the reference, not by the
   * id.
   *
   * @param context who is acting, for which client (the platform's context names no client)
   * @param mail the message
   * @return the plan step
   */
  public ModuleStep mail(Context context, Mail mail) {
    String id = ids.generate();
    if (direct()) {
      return ModuleStep.afterCommit(() -> sendAfterCommit(context, id, mail));
    }
    ModuleStep report = ModuleStep.afterCommit(() -> counted(context, id, mail));
    if (driver == Driver.LOG) {
      return report;
    }
    return ModuleStep.steps(ModuleStep.item(item(context, id, mail)), report);
  }

  /**
   * Writes a mail in a transaction the caller owns (mail contract section 4), for the context's
   * client: with the platform driver a {@code MAIL} row, sent by the platform only if the
   * transaction commits. For a receiver that only notifies; a use case adds {@link #mail}'s step to
   * its plan instead. It is counted and logged when it is written, since the module cannot see the
   * caller's commit.
   *
   * <p>With the smtp or custom driver it is <b>refused</b> ({@link IllegalStateException}): the
   * module cannot see the caller's commit and must not send a mail for a transaction that rolls
   * back. Use {@link #mail} in a use case's plan, {@link #sendAlone} (from a dispatch job's handler
   * for a mail that must not be lost), or the platform driver.
   *
   * @param tx the caller's transaction
   * @param context who is acting, for which client
   * @param mail the message
   * @throws SQLException on a database error
   * @throws IllegalStateException with a direct driver
   */
  public void send(Tx tx, Context context, Mail mail) throws SQLException {
    if (direct()) {
      throw new IllegalStateException(
          "mail: Mails.send in a caller's transaction is refused with mail.driver="
              + driver.name().toLowerCase(java.util.Locale.ROOT)
              + ": the module cannot see the commit and must not send a mail for a transaction that rolls back."
              + " Add Mails.mail's step to a use case's plan, call Mails.sendAlone (from a dispatch job's handler"
              + " for a mail that must not be lost), or use mail.driver=platform");
    }
    String id = ids.generate();
    OutboxWriter w = outbox;
    if (driver == Driver.PLATFORM && w != null) {
      w.writeItem(tx, context, item(context, id, mail));
    }
    counted(context, id, mail);
  }

  /**
   * Sends a mail on its own, with no use case: with the platform driver {@link #send} in a
   * transaction of its own on the default database instance; with the log driver nothing is written;
   * with the smtp or custom driver the sender is called at once and <b>its error is thrown</b>. It is
   * counted and logged once the mail is written or handed to the sender.
   *
   * <p>This is the call a dispatch job's handler makes for a durable mail: the handler lets the
   * error out and the job is delivered again. A direct driver called any other way is not durable.
   *
   * @param context who is acting, for which client
   * @param mail the message
   * @throws SQLException on a database error (the platform driver)
   * @throws IOException when the sender did not send the mail (smtp, custom); counted in {@code
   *     fw_mail_send_failures_total{type}}, and not logged (the caller has the error)
   * @throws MailExpiredException with a direct driver, when the mail's {@code expiresAt} has passed:
   *     the sender was not called, which is not a send failure; a dispatch job's handler can
   *     acknowledge the job
   */
  public void sendAlone(Context context, Mail mail)
      throws SQLException, IOException, MailExpiredException {
    String id = ids.generate();
    if (direct()) {
      MailSender s = sender;
      if (s == null) {
        throw new IllegalStateException("mail: no sender for mail.driver=" + driver.name().toLowerCase(java.util.Locale.ROOT));
      }
      if (expired(mail)) {
        throw new MailExpiredException(id, mail.type().code());
      }
      try {
        s.send(mail.itemNode(context, id));
      } catch (IOException | RuntimeException e) {
        failures.labels(mail.type().code()).inc();
        throw e;
      }
      counted(context, id, mail);
      return;
    }
    OutboxWriter w = outbox;
    DataSource ds = dataSource;
    if (driver == Driver.PLATFORM && w != null && ds != null) {
      try (Connection connection = ds.getConnection()) {
        connection.setAutoCommit(false);
        connection.setTransactionIsolation(Connection.TRANSACTION_READ_COMMITTED);
        try {
          w.writeItem(Tx.of(connection), context, item(context, id, mail));
          connection.commit();
        } catch (SQLException | RuntimeException e) {
          connection.rollback();
          throw e;
        }
      }
    }
    counted(context, id, mail);
  }

  private boolean expired(Mail mail) {
    return mail.expiresAt().map(t -> !clock.instant().isBefore(t)).orElse(false);
  }

  /** The after-commit step of a direct driver: send, then count, or log and count the failure. */
  private void sendAfterCommit(Context context, String id, Mail mail) {
    MailSender s = sender;
    String code = mail.type().code();
    if (expired(mail)) {
      LoggingEventBuilder line =
          LOG.atWarn().addKeyValue("mail_id", id).addKeyValue("mail_type", code).addKeyValue("client", context.client().value());
      line = line.addKeyValue("reference", mail.reference().orElse(""));
      line.log("mail not sent: it expired before the use case's commit finished; the sender was not called");
      return;
    }
    try {
      if (s == null) {
        throw new IllegalStateException("no sender");
      }
      s.send(mail.itemNode(context, id));
    } catch (Exception e) {
      failures.labels(code).inc();
      LoggingEventBuilder line =
          LOG.atError()
              .addKeyValue("mail_id", id)
              .addKeyValue("mail_type", code)
              .addKeyValue("client", context.client().value())
              // the sender's error text may carry an address, so only its class is logged
              .addKeyValue("error", e.getClass().getName());
      line = line.addKeyValue("reference", mail.reference().orElse(""));
      line.log("mail not sent: the sender failed after the use case committed; the mail is lost");
      return;
    }
    counted(context, id, mail);
  }

  private static OutboxItem item(Context context, String id, Mail mail) {
    return new OutboxItem(OutboxItem.Type.MAIL, id, mail.item(context, id));
  }

  /**
   * Counts a mail and logs its one INFO line: the id, type, client and recipient count with the
   * platform driver (never an address, the subject or a body), and the whole message but the HTML
   * body with the log driver (mail contract sections 6 and 10).
   */
  private void counted(Context context, String id, Mail mail) {
    String code = mail.type().code();
    count.labels(code).inc();
    LoggingEventBuilder line =
        LOG.atInfo().addKeyValue("mail_id", id).addKeyValue("mail_type", code).addKeyValue("client", context.client().value());
    if (direct()) {
      line.addKeyValue("recipients", mail.recipients()).log("mail handed to the sender");
      return;
    }
    if (driver != Driver.LOG) {
      line.addKeyValue("recipients", mail.recipients()).log("mail written to the outbox");
      return;
    }
    line = line.addKeyValue("to", addresses(mail.to()));
    if (!mail.cc().isEmpty()) {
      line = line.addKeyValue("cc", addresses(mail.cc()));
    }
    if (!mail.bcc().isEmpty()) {
      line = line.addKeyValue("bcc", addresses(mail.bcc()));
    }
    line.addKeyValue("subject", mail.subject())
        .addKeyValue("text", mail.text().orElse(""))
        .addKeyValue("html_bytes", mail.html().orElse("").getBytes(StandardCharsets.UTF_8).length)
        .log("mail not sent (mail.driver=log)");
  }

  private static String addresses(List<Address> list) {
    return list.stream().map(Address::address).collect(Collectors.joining(", "));
  }
}
