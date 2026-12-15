package io.logres.seroni.outbox;

import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.CorrelationId;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.LoopOptions;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.database.Database;
import io.logres.seroni.longrun.Delivery;
import io.logres.seroni.longrun.Disposition;
import io.logres.seroni.longrun.LongRuns;
import io.logres.seroni.mail.Mails;
import io.logres.seroni.metrics.Counter;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Trace;
import io.logres.seroni.workflow.WorkflowDelivery;
import io.logres.seroni.workflow.WorkflowDisposition;
import io.logres.seroni.workflow.Workflows;
import java.net.URI;
import java.sql.Array;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.Semaphore;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Production-grade standalone PostgreSQL outbox and dispatch delivery worker ({@code
 * docs/contracts/standalone.md} section 2).
 *
 * <p>Operates directly on the shared {@code outbox_messages} table using {@code FOR UPDATE SKIP
 * LOCKED} so durable timers, dispatch jobs, long-running operations, durable workflows, in-process
 * event listeners, audit drains, and standalone SMTP mail run in production with PostgreSQL alone.
 *
 * <p>Never run this worker against the same {@code outbox_messages} table as the platform's outbox
 * processor.
 */
public final class OutboxWorker {

  public static final String ID = "outbox-worker";
  public static final String LOOP_NAME = "outbox-worker";
  public static final String RECOVERY_LOOP_NAME = "outbox-recovery";
  public static final String PRUNE_LOOP_NAME = "outbox-prune";
  public static final String TARGET_HOST = "standalone.invalid";
  public static final PrincipalId LOCAL_PRINCIPAL = new PrincipalId("svc_outbox_worker");

  private static final Logger LOG = LoggerFactory.getLogger(OutboxWorker.class);
  private static final JsonMapper JSON = JsonMapper.builder().build();

  private static final String CLAIM_SQL =
      """
      WITH eligible AS (
          SELECT m.id, m.message_group, m.created_at
            FROM outbox_messages m
           WHERE m.status = 0
             AND m.type = ANY(?)
             AND m.updated_at <= ?
             AND (
                 m.retry_count > 0
                 OR m.type <> 'DISPATCH_JOB'
                 OR NOT pg_input_is_valid(m.payload, 'jsonb')
                 OR NULLIF(m.payload::jsonb->>'scheduledFor', '') IS NULL
                 OR NOT pg_input_is_valid(m.payload::jsonb->>'scheduledFor', 'timestamptz')
                 OR (m.payload::jsonb->>'scheduledFor')::timestamptz <= ?
             )
             AND (
                 m.message_group IS NULL
                 OR m.message_group = ''
                 OR NOT EXISTS (
                     SELECT 1
                       FROM outbox_messages inflight
                      WHERE inflight.status = 9
                        AND inflight.message_group = m.message_group
                 )
             )
           ORDER BY m.created_at, m.id
           LIMIT ?
           FOR UPDATE OF m SKIP LOCKED
      ),
      candidate AS (
          SELECT id
            FROM (
                SELECT id,
                       created_at,
                       ROW_NUMBER() OVER (
                           PARTITION BY COALESCE(NULLIF(message_group, ''), id)
                           ORDER BY created_at, id
                       ) AS rn
                  FROM eligible
            ) ranked
           WHERE rn = 1
           ORDER BY created_at, id
           LIMIT ?
      )
      UPDATE outbox_messages m
         SET status = 9, updated_at = ?
        FROM candidate c
       WHERE m.id = c.id
       RETURNING m.id, m.type, COALESCE(m.message_group, ''), m.payload, m.retry_count, COALESCE(m.client_id, ''), m.updated_at
      """;

  private static final String MARK_HANDLED_SQL =
      "UPDATE outbox_messages SET status = 1, updated_at = ?, error_message = NULL WHERE id = ? AND status = 9 AND updated_at = ?";
  private static final String MARK_DEFER_SQL =
      "UPDATE outbox_messages SET status = 0, updated_at = ?, error_message = ? WHERE id = ? AND status = 9 AND updated_at = ?";
  private static final String MARK_RETRY_SQL =
      "UPDATE outbox_messages SET status = 0, retry_count = retry_count + 1, updated_at = ?, error_message = ? WHERE id = ? AND status = 9 AND updated_at = ?";
  private static final String MARK_DEAD_LETTER_SQL =
      "UPDATE outbox_messages SET status = 2, updated_at = ?, error_message = ? WHERE id = ? AND status = 9 AND updated_at = ?";
  private static final String RECOVER_STUCK_SQL =
      """
      UPDATE outbox_messages
         SET status = CASE WHEN retry_count + 1 >= ? THEN 2 ELSE 0 END,
             retry_count = LEAST(retry_count + 1, 32767),
             updated_at = ?,
             error_message = CASE
                 WHEN retry_count + 1 >= ? THEN 'lease expired (max retries exceeded)'
                 ELSE 'lease expired'
             END
       WHERE status = 9
         AND updated_at < ?
      """;
  private static final String PRUNE_HANDLED_SQL =
      "DELETE FROM outbox_messages WHERE id IN (SELECT id FROM outbox_messages WHERE status = 1 AND updated_at < ? ORDER BY updated_at LIMIT 1000 FOR UPDATE SKIP LOCKED)";

  /** Claimed {@code DISPATCH_JOB} row passed to a {@link DispatchHandler}. */
  public record DispatchDelivery(
      String id,
      String code,
      String targetUrl,
      String payload,
      String correlationId,
      String clientCode,
      String messageGroup,
      int retryCount) {}

  /** Claimed {@code EVENT} row passed to an {@link EventHandler}. */
  public record EventDelivery(
      String id,
      String type,
      String subject,
      String source,
      String data,
      String correlationId,
      String causationId,
      String clientCode,
      String messageGroup) {}

  /** Claimed {@code AUDIT_LOG} row passed to an {@link AuditHandler}. */
  public record AuditDelivery(
      String id,
      String entityType,
      String entityId,
      String operation,
      String payload,
      String principalId,
      String clientCode) {}

  @FunctionalInterface
  public interface DispatchHandler {
    DispatchResult handle(Context context, DispatchDelivery delivery) throws Exception;
  }

  @FunctionalInterface
  public interface EventHandler {
    void handle(Context context, EventDelivery event) throws Exception;
  }

  @FunctionalInterface
  public interface AuditHandler {
    void handle(Context context, AuditDelivery audit) throws Exception;
  }

  @FunctionalInterface
  public interface MailHandler {
    void handle(String rawJson) throws Exception;
  }

  private record EventSubscription(String pattern, EventHandler handler) {}

  private record ClaimedRow(
      String id,
      String type,
      String messageGroup,
      String payload,
      int retryCount,
      String clientId,
      Timestamp claimedAt) {}

  /** Starts a builder for a standalone PostgreSQL outbox worker. */
  public static Builder builder(Boot boot, Database database) {
    return new Builder(boot, database);
  }

  public static final class Builder {
    private final Boot boot;
    private final Database database;
    private Duration pollInterval = Duration.ofMillis(250);
    private int batchSize = 16;
    private int concurrency = 4;
    private Duration lease = Duration.ofMinutes(5);
    private Duration recoveryInterval = Duration.ofSeconds(30);
    private Duration baseBackoff = Duration.ofSeconds(5);
    private Duration maxBackoff = Duration.ofMinutes(5);
    private int maxRetries = 10;
    private Duration retention = Duration.ofDays(7);
    private Duration pruneInterval = Duration.ofHours(1);
    private boolean disableLoops;

    private Builder(Boot boot, Database database) {
      this.boot = boot;
      this.database = database;
    }

    public Builder pollInterval(Duration value) {
      this.pollInterval = value;
      return this;
    }

    public Builder batchSize(int value) {
      this.batchSize = value;
      return this;
    }

    public Builder concurrency(int value) {
      this.concurrency = value;
      return this;
    }

    public Builder lease(Duration value) {
      this.lease = value;
      return this;
    }

    public Builder backoff(Duration base, Duration max) {
      this.baseBackoff = base;
      this.maxBackoff = max;
      return this;
    }

    public Builder maxRetries(int value) {
      this.maxRetries = value;
      return this;
    }

    public Builder retention(Duration value) {
      this.retention = value;
      return this;
    }

    public Builder withoutLoops() {
      this.disableLoops = true;
      return this;
    }

    public OutboxWorker build() {
      List<Problem> problems = new ArrayList<>();
      if (pollInterval.compareTo(Duration.ofMillis(50)) < 0
          || pollInterval.compareTo(Duration.ofMinutes(1)) > 0) {
        problems.add(Problem.of(ID, "pollInterval", "must be between 50ms and 1m"));
      }
      if (batchSize < 1 || batchSize > 256) {
        problems.add(Problem.of(ID, "batchSize", "must be between 1 and 256"));
      }
      if (concurrency < 1 || concurrency > 64) {
        problems.add(Problem.of(ID, "concurrency", "must be between 1 and 64"));
      }
      if (lease.compareTo(Duration.ofSeconds(10)) < 0) {
        problems.add(Problem.of(ID, "lease", "must be at least 10s"));
      }
      if (baseBackoff.isZero() || baseBackoff.isNegative() || maxBackoff.compareTo(baseBackoff) < 0) {
        problems.add(Problem.of(ID, "backoff", "base must be positive and max >= base"));
      }
      if (maxRetries < 1) {
        problems.add(Problem.of(ID, "maxRetries", "must be at least 1"));
      }
      if (retention.isNegative()) {
        problems.add(Problem.of(ID, "retention", "must not be negative"));
      }
      if (!problems.isEmpty()) {
        throw new StartupException(problems);
      }

      Counter deliveries =
          boot.metrics()
              .counter(
                  "fw_outbox_worker_deliveries_total",
                  "Outbox rows processed by the standalone PostgreSQL worker.",
                  "type",
                  "outcome");
      ApplicationCode appCode = null;
      try {
        appCode = new ApplicationCode(boot.appName());
      } catch (IllegalArgumentException ignored) {
        // non-standard test app name
      }

      OutboxWorker worker =
          new OutboxWorker(
              database.dataSource(),
              boot.clock(),
              boot.appName(),
              appCode,
              deliveries,
              batchSize,
              concurrency,
              lease,
              baseBackoff,
              maxBackoff,
              maxRetries,
              retention);

      if (!disableLoops) {
        boot.background()
            .loop(
                LOOP_NAME,
                LoopOptions.every(pollInterval),
                tick -> {
                  while (!tick.stopping()) {
                    int n = worker.pollOnce();
                    if (n < worker.batchSize) {
                      return;
                    }
                  }
                });
        boot.background()
            .loop(RECOVERY_LOOP_NAME, LoopOptions.every(recoveryInterval), tick -> worker.recoverStuck());
        if (!retention.isZero()) {
          boot.background()
              .loop(PRUNE_LOOP_NAME, LoopOptions.every(pruneInterval), tick -> worker.prune());
        }
      }
      return worker;
    }
  }

  private final DataSource dataSource;
  private final InstantSource clock;
  private final String appName;
  private final @Nullable ApplicationCode appCode;
  private final Counter deliveries;
  private final int batchSize;
  private final int concurrency;
  private final Duration lease;
  private final Duration baseBackoff;
  private final Duration maxBackoff;
  private final int maxRetries;
  private final Duration retention;

  private final Map<String, DispatchHandler> dispatchHandlers = new ConcurrentHashMap<>();
  private final List<EventSubscription> eventHandlers = new CopyOnWriteArrayList<>();
  private volatile @Nullable AuditHandler auditHandler;
  private volatile @Nullable MailHandler mailHandler;

  private OutboxWorker(
      DataSource dataSource,
      InstantSource clock,
      String appName,
      @Nullable ApplicationCode appCode,
      Counter deliveries,
      int batchSize,
      int concurrency,
      Duration lease,
      Duration baseBackoff,
      Duration maxBackoff,
      int maxRetries,
      Duration retention) {
    this.dataSource = dataSource;
    this.clock = clock;
    this.appName = appName;
    this.appCode = appCode;
    this.deliveries = deliveries;
    this.batchSize = batchSize;
    this.concurrency = concurrency;
    this.lease = lease;
    this.baseBackoff = baseBackoff;
    this.maxBackoff = maxBackoff;
    this.maxRetries = maxRetries;
    this.retention = retention;
  }

  /** Returns the standalone dispatch target URI for {@code endpoint} (empty for default). */
  public URI dispatchTarget(String endpoint) {
    String clean = endpoint.trim();
    if (clean.isEmpty()) {
      return URI.create("http://" + TARGET_HOST + "/dispatch");
    }
    return URI.create("http://" + TARGET_HOST + "/dispatch/" + clean);
  }

  /** Registers a dispatch handler for {@code endpoint} (empty string for the default endpoint). */
  public OutboxWorker onDispatch(String endpoint, DispatchHandler handler) {
    String clean = endpoint.trim();
    if (dispatchHandlers.putIfAbsent(clean, handler) != null) {
      throw new IllegalStateException("outbox: dispatch endpoint '" + clean + "' is already registered");
    }
    return this;
  }

  /** Connects {@link LongRuns} to the standalone worker for production use without the platform. */
  public OutboxWorker serveLongRuns(LongRuns runs) {
    if (runs.deliversLocally()) {
      throw new StartupException(
          List.of(
              Problem.of(
                  ID,
                  "serveLongRuns",
                  "longrun was built with localDelivery(); remove localDelivery() when using OutboxWorker.serveLongRuns")));
    }
    runs.deliverTo(appName, dispatchTarget(LongRuns.ENDPOINT_NAME));
    return onDispatch(
        LongRuns.ENDPOINT_NAME,
        (cx, delivery) -> {
          Delivery d;
          try {
            d = Delivery.fromJson(delivery.payload());
          } catch (RuntimeException e) {
            return DispatchResult.reject("malformed longrun delivery: " + e.getMessage());
          }
          Disposition out = runs.deliver(cx, d);
          return out instanceof Disposition.Retry retry
              ? DispatchResult.defer(retry.in(), "deferred by longrun")
              : DispatchResult.ack();
        });
  }

  /** Connects {@link Workflows} to the standalone worker for production use without the platform. */
  public OutboxWorker serveWorkflows(Workflows workflows) {
    workflows.deliverTo(appName, dispatchTarget(Workflows.ENDPOINT_NAME));
    return onDispatch(
        Workflows.ENDPOINT_NAME,
        (cx, delivery) -> {
          WorkflowDelivery d;
          try {
            d = WorkflowDelivery.fromJson(delivery.payload());
          } catch (RuntimeException e) {
            return DispatchResult.reject("malformed workflow delivery: " + e.getMessage());
          }
          WorkflowDisposition out = workflows.deliver(cx, d);
          return out instanceof WorkflowDisposition.Retry retry
              ? DispatchResult.defer(retry.in(), "deferred by workflow")
              : DispatchResult.ack();
        });
  }

  /** Registers an in-process event handler (exact type, trailing {@code *} prefix, or {@code *}). */
  public OutboxWorker onEvent(String pattern, EventHandler handler) {
    if (pattern.isBlank()) {
      throw new IllegalArgumentException("outbox: event pattern must not be blank");
    }
    eventHandlers.add(new EventSubscription(pattern, handler));
    return this;
  }

  /** Registers an optional handler for {@code AUDIT_LOG} rows. */
  public OutboxWorker onAudit(AuditHandler handler) {
    if (this.auditHandler != null) {
      throw new IllegalStateException("outbox: audit handler is already registered");
    }
    this.auditHandler = handler;
    return this;
  }

  /** Registers a handler for {@code MAIL} rows. */
  public OutboxWorker onMail(MailHandler handler) {
    if (this.mailHandler != null) {
      throw new IllegalStateException("outbox: mail handler is already registered");
    }
    this.mailHandler = handler;
    return this;
  }

  /** Wires a {@link Mails} configured with {@link Mails.Driver#SMTP} to this worker. */
  public OutboxWorker serveMail(Mails mails) {
    return switch (mails.driver()) {
      case LOG -> this;
      case SMTP -> onMail(mails::deliverOutboxItem);
      case PLATFORM ->
          throw new StartupException(
              List.of(
                  Problem.of(
                      ID,
                      "serveMail",
                      "mail.driver is platform; serveMail is for standalone SMTP delivery (mail.driver=smtp)")));
    };
  }

  /** Claims up to {@code batchSize} due rows and delivers them with bounded concurrency. */
  public int pollOnce() throws SQLException {
    List<ClaimedRow> batch = claimBatch();
    if (batch.isEmpty()) {
      return 0;
    }
    if (concurrency == 1 || batch.size() == 1) {
      for (ClaimedRow row : batch) {
        processRow(row);
      }
      return batch.size();
    }
    Semaphore sem = new Semaphore(concurrency);
    try (ExecutorService exec = Executors.newVirtualThreadPerTaskExecutor()) {
      List<Future<?>> futures = new ArrayList<>(batch.size());
      for (ClaimedRow row : batch) {
        futures.add(
            exec.submit(
                () -> {
                  try {
                    sem.acquire();
                  } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    return;
                  }
                  try {
                    processRow(row);
                  } finally {
                    sem.release();
                  }
                }));
      }
      for (Future<?> f : futures) {
        try {
          f.get();
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
          break;
        } catch (java.util.concurrent.ExecutionException e) {
          LOG.error("outbox-worker: unexpected worker failure", e.getCause());
        }
      }
    }
    return batch.size();
  }

  /**
   * Resets claimed rows whose lease has expired back to pending ({@code status = 0}), or
   * dead-letters ({@code status = 2}) rows that have exhausted {@code maxRetries}.
   */
  public int recoverStuck() throws SQLException {
    Instant now = clock.instant().truncatedTo(ChronoUnit.MICROS);
    Instant cutoff = now.minus(lease);
    try (Connection conn = dataSource.getConnection();
        PreparedStatement ps = conn.prepareStatement(RECOVER_STUCK_SQL)) {
      ps.setInt(1, maxRetries);
      ps.setTimestamp(2, Timestamp.from(now));
      ps.setInt(3, maxRetries);
      ps.setTimestamp(4, Timestamp.from(cutoff));
      int n = ps.executeUpdate();
      if (n > 0) {
        LOG.warn("outbox-worker: recovered or dead-lettered {} stuck in-progress rows", n);
      }
      return n;
    }
  }

  /** Deletes up to 1000 handled rows older than {@code retention}. */
  public int prune() throws SQLException {
    if (retention.isZero()) {
      return 0;
    }
    Instant cutoff = clock.instant().minus(retention);
    try (Connection conn = dataSource.getConnection();
        PreparedStatement ps = conn.prepareStatement(PRUNE_HANDLED_SQL)) {
      ps.setTimestamp(1, Timestamp.from(cutoff));
      return ps.executeUpdate();
    }
  }

  private List<ClaimedRow> claimBatch() throws SQLException {
    List<String> types = new ArrayList<>(4);
    types.add("DISPATCH_JOB");
    types.add("EVENT");
    types.add("AUDIT_LOG");
    if (mailHandler != null) {
      types.add("MAIL");
    }
    Instant now = clock.instant().truncatedTo(ChronoUnit.MICROS);
    Timestamp ts = Timestamp.from(now);
    int scanLimit = Math.min(1024, Math.max(batchSize * 4, batchSize));
    List<ClaimedRow> batch = new ArrayList<>();
    try (Connection conn = dataSource.getConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try (PreparedStatement ps = conn.prepareStatement(CLAIM_SQL)) {
        Array arr = conn.createArrayOf("text", types.toArray());
        try {
          ps.setArray(1, arr);
          ps.setTimestamp(2, ts);
          ps.setTimestamp(3, ts);
          ps.setInt(4, scanLimit);
          ps.setInt(5, batchSize);
          ps.setTimestamp(6, ts);
          try (ResultSet rs = ps.executeQuery()) {
            while (rs.next()) {
              Timestamp claimed = rs.getTimestamp(7);
              batch.add(
                  new ClaimedRow(
                      rs.getString(1),
                      rs.getString(2),
                      rs.getString(3),
                      rs.getString(4),
                      rs.getInt(5),
                      rs.getString(6),
                      claimed != null ? claimed : ts));
            }
          }
        } finally {
          arr.free();
        }
        conn.commit();
      } catch (SQLException | RuntimeException e) {
        conn.rollback();
        throw e;
      } finally {
        conn.setAutoCommit(prevAuto);
      }
    }
    return batch;
  }

  private void processRow(ClaimedRow r) {
    Trace.run(
        "outbox " + r.type(),
        span -> {
          span.set(Attr.string("fw.outbox.id", r.id()));
          span.set(Attr.string("fw.outbox.type", r.type()));
          switch (r.type()) {
            case "DISPATCH_JOB" -> handleDispatch(r);
            case "EVENT" -> handleEvent(r);
            case "AUDIT_LOG" -> handleAudit(r);
            case "MAIL" -> handleMail(r);
            default -> deadLetter(r, "unsupported outbox type: " + r.type());
          }
        });
  }

  private void handleDispatch(ClaimedRow r) {
    JsonNode node;
    try {
      node = JSON.readTree(r.payload());
    } catch (RuntimeException e) {
      deadLetter(r, "malformed dispatch payload: " + e.getMessage());
      return;
    }
    String expiresAt = node.path("expiresAt").asString("");
    if (!expiresAt.isEmpty()) {
      try {
        Instant exp = Instant.parse(expiresAt);
        if (!clock.instant().isBefore(exp)) {
          deadLetter(r, "EXPIRED");
          return;
        }
      } catch (RuntimeException ignored) {
        // ignore unparseable optional expiry
      }
    }
    String targetUrl = node.path("targetUrl").asString("");
    String endpoint = extractEndpoint(targetUrl);
    DispatchHandler h = dispatchHandlers.get(endpoint);
    if (h == null) {
      deadLetter(r, "no handler registered for dispatch endpoint '" + endpoint + "'");
      return;
    }
    String clientCode = firstNonEmpty(node.path("clientCode").asString(""), r.clientId());
    String corrId = node.path("correlationId").asString("");
    Context cx = buildContext(clientCode, corrId, r.id());
    DispatchDelivery delivery =
        new DispatchDelivery(
            r.id(),
            node.path("code").asString(""),
            targetUrl,
            node.path("payload").asString(""),
            corrId,
            clientCode,
            firstNonEmpty(node.path("messageGroup").asString(""), r.messageGroup()),
            r.retryCount());
    try {
      DispatchResult result = h.handle(cx, delivery);
      switch (result) {
        case DispatchResult.Ack ignored -> complete(r);
        case DispatchResult.Defer d ->
            deferRow(r, d.delay().isPositive() ? d.delay() : baseBackoff, d.reason());
        case DispatchResult.Reject rej ->
            deadLetter(r, firstNonEmpty(rej.reason(), "rejected"));
      }
    } catch (Exception e) {
      retryOrDeadLetter(r, String.valueOf(e.getMessage()));
    }
  }

  private void handleEvent(ClaimedRow r) {
    JsonNode node;
    try {
      node = JSON.readTree(r.payload());
    } catch (RuntimeException e) {
      deadLetter(r, "malformed event payload: " + e.getMessage());
      return;
    }
    String eventType = node.path("type").asString("");
    List<EventHandler> matched = new ArrayList<>();
    for (EventSubscription sub : eventHandlers) {
      if (matchPattern(sub.pattern(), eventType)) {
        matched.add(sub.handler());
      }
    }
    if (matched.isEmpty()) {
      complete(r);
      return;
    }
    String clientCode = firstNonEmpty(node.path("clientCode").asString(""), r.clientId());
    String corrId = node.path("correlationId").asString("");
    Context cx = buildContext(clientCode, corrId, r.id());
    EventDelivery ev =
        new EventDelivery(
            r.id(),
            eventType,
            node.path("subject").asString(""),
            node.path("source").asString(""),
            node.path("data").asString(""),
            corrId,
            node.path("causationId").asString(""),
            clientCode,
            firstNonEmpty(node.path("messageGroup").asString(""), r.messageGroup()));
    try {
      for (EventHandler h : matched) {
        h.handle(cx, ev);
      }
      complete(r);
    } catch (Exception e) {
      retryOrDeadLetter(r, String.valueOf(e.getMessage()));
    }
  }

  private void handleAudit(ClaimedRow r) {
    AuditHandler h = auditHandler;
    if (h == null) {
      complete(r);
      return;
    }
    JsonNode node;
    try {
      node = JSON.readTree(r.payload());
    } catch (RuntimeException e) {
      deadLetter(r, "malformed audit payload: " + e.getMessage());
      return;
    }
    String clientCode = firstNonEmpty(node.path("clientCode").asString(""), r.clientId());
    String corrId = node.path("correlationId").asString("");
    Context cx = buildContext(clientCode, corrId, r.id());
    AuditDelivery ad =
        new AuditDelivery(
            r.id(),
            node.path("entityType").asString(""),
            node.path("entityId").asString(""),
            node.path("operation").asString(""),
            node.path("operationData").asString(""),
            node.path("principalId").asString(""),
            clientCode);
    try {
      h.handle(cx, ad);
      complete(r);
    } catch (Exception e) {
      retryOrDeadLetter(r, String.valueOf(e.getMessage()));
    }
  }

  private void handleMail(ClaimedRow r) {
    MailHandler h = mailHandler;
    if (h == null) {
      deferRow(r, baseBackoff, "no mail handler registered");
      return;
    }
    try {
      h.handle(r.payload());
      complete(r);
    } catch (Exception e) {
      retryOrDeadLetter(r, String.valueOf(e.getMessage()));
    }
  }

  private Context buildContext(String clientStr, String corrStr, String rowId) {
    ClientId client = ClientId.PLATFORM;
    if (!clientStr.isBlank()) {
      try {
        client = new ClientId(clientStr);
      } catch (IllegalArgumentException ignored) {
        // keep platform client
      }
    }
    Context cx = Context.ofService(client, LOCAL_PRINCIPAL).withCausationId(rowId).withExecutionId(rowId);
    if (!corrStr.isBlank()) {
      try {
        cx = cx.withCorrelationId(new CorrelationId(corrStr));
      } catch (IllegalArgumentException ignored) {
        // keep generated correlation
      }
    }
    if (appCode != null) {
      cx = cx.withApplication(appCode);
    }
    return cx;
  }

  private void complete(ClaimedRow r) {
    try (Connection conn = dataSource.getConnection();
        PreparedStatement ps = conn.prepareStatement(MARK_HANDLED_SQL)) {
      ps.setTimestamp(1, Timestamp.from(clock.instant().truncatedTo(ChronoUnit.MICROS)));
      ps.setString(2, r.id());
      ps.setTimestamp(3, r.claimedAt());
      if (ps.executeUpdate() > 0) {
        deliveries.labels(r.type(), "handled").inc();
      } else {
        LOG.warn("outbox-worker: lease lost before marking row {} handled", r.id());
      }
    } catch (SQLException e) {
      LOG.error("outbox-worker: failed to mark row {} handled", r.id(), e);
    }
  }

  private void deferRow(ClaimedRow r, Duration delay, String reason) {
    Instant nextAt = clock.instant().plus(delay).truncatedTo(ChronoUnit.MICROS);
    try (Connection conn = dataSource.getConnection();
        PreparedStatement ps = conn.prepareStatement(MARK_DEFER_SQL)) {
      ps.setTimestamp(1, Timestamp.from(nextAt));
      ps.setString(2, truncate(reason, 1000));
      ps.setString(3, r.id());
      ps.setTimestamp(4, r.claimedAt());
      if (ps.executeUpdate() > 0) {
        deliveries.labels(r.type(), "deferred").inc();
      } else {
        LOG.warn("outbox-worker: lease lost before deferring row {}", r.id());
      }
    } catch (SQLException e) {
      LOG.error("outbox-worker: failed to defer row {}", r.id(), e);
    }
  }

  private void retryRow(ClaimedRow r, Duration delay, String reason) {
    Instant nextAt = clock.instant().plus(delay).truncatedTo(ChronoUnit.MICROS);
    try (Connection conn = dataSource.getConnection();
        PreparedStatement ps = conn.prepareStatement(MARK_RETRY_SQL)) {
      ps.setTimestamp(1, Timestamp.from(nextAt));
      ps.setString(2, truncate(reason, 1000));
      ps.setString(3, r.id());
      ps.setTimestamp(4, r.claimedAt());
      if (ps.executeUpdate() > 0) {
        deliveries.labels(r.type(), "retried").inc();
      } else {
        LOG.warn("outbox-worker: lease lost before scheduling retry for row {}", r.id());
      }
    } catch (SQLException e) {
      LOG.error("outbox-worker: failed to schedule retry for row {}", r.id(), e);
    }
  }

  private void retryOrDeadLetter(ClaimedRow r, String reason) {
    if (r.retryCount() + 1 >= maxRetries) {
      deadLetter(r, reason);
      return;
    }
    retryRow(r, backoffDelay(r.retryCount()), reason);
  }

  private void deadLetter(ClaimedRow r, String reason) {
    try (Connection conn = dataSource.getConnection();
        PreparedStatement ps = conn.prepareStatement(MARK_DEAD_LETTER_SQL)) {
      ps.setTimestamp(1, Timestamp.from(clock.instant().truncatedTo(ChronoUnit.MICROS)));
      ps.setString(2, truncate(reason, 1000));
      ps.setString(3, r.id());
      ps.setTimestamp(4, r.claimedAt());
      if (ps.executeUpdate() > 0) {
        deliveries.labels(r.type(), "dead_letter").inc();
        LOG.warn("outbox-worker: dead-lettered row {} ({}): {}", r.id(), r.type(), truncate(reason, 200));
      } else {
        LOG.warn("outbox-worker: lease lost before dead-lettering row {}", r.id());
      }
    } catch (SQLException e) {
      LOG.error("outbox-worker: failed to dead-letter row {}", r.id(), e);
    }
  }

  private Duration backoffDelay(int attempt) {
    Duration d = baseBackoff;
    for (int i = 0; i < attempt && d.compareTo(maxBackoff) < 0; i++) {
      d = d.multipliedBy(2);
    }
    return d.compareTo(maxBackoff) > 0 ? maxBackoff : d;
  }

  private static String extractEndpoint(String targetUrl) {
    try {
      URI u = URI.create(targetUrl);
      String p = u.getPath();
      if (p == null) {
        return "";
      }
      while (p.endsWith("/")) {
        p = p.substring(0, p.length() - 1);
      }
      int idx = p.lastIndexOf("/dispatch/");
      return idx >= 0 ? p.substring(idx + "/dispatch/".length()) : "";
    } catch (IllegalArgumentException e) {
      return "";
    }
  }

  private static boolean matchPattern(String pattern, String eventType) {
    if (pattern.equals("*")) {
      return true;
    }
    if (pattern.endsWith("*")) {
      return eventType.startsWith(pattern.substring(0, pattern.length() - 1));
    }
    return pattern.equals(eventType);
  }

  private static String firstNonEmpty(String a, String b) {
    return !a.isEmpty() ? a : b;
  }

  private static String truncate(String s, int maxLen) {
    return s.length() <= maxLen ? s : s.substring(0, maxLen);
  }
}
