package io.logres.seroni.metering;

import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Test support for an application's metering (Go {@code meteringtest}): a stand-in for the
 * platform's quota check, with the answers a test sets, and a reader of the {@code USAGE} rows a use
 * case wrote to the outbox ({@link #recorded}). In production the platform answers checks and its
 * outbox processor delivers the rows.
 *
 * <pre>{@code
 * MeteringTestPlatform platform = new MeteringTestPlatform("orders");
 * platform.answer("acme", SHIPMENTS_DISPATCHED.code(),
 *     MeteringPlatform.Reply.exceeded(100, 100, Window.MONTH, monthEnd));
 * App.builder()...module(MeteringModule.builder().meter(SHIPMENTS_DISPATCHED).platform(platform.factory()).build())
 * // ... run the use case ...
 * List<MeteringTestPlatform.Usage> usage = MeteringTestPlatform.recorded(dataSource);
 * }</pre>
 *
 * <p>Every check is allowed with no quota unless the test set an answer for the client and meter,
 * or made every check fail. Thread-safe.
 */
public final class MeteringTestPlatform implements MeteringPlatform {

  private static final JsonMapper JSON = JsonMapper.builder().build();

  private final String application;
  private final Map<List<String>, Reply> answers = new HashMap<>();
  private final List<Question> questions = new ArrayList<>();
  private boolean disabled;
  private @Nullable Exception failure;

  /**
   * A stand-in for the platform of the application with this code (the first segment of its
   * meters).
   *
   * @param application the application's code
   */
  public MeteringTestPlatform(String application) {
    this.application = application;
  }

  /**
   * This stand-in as the module's platform factory.
   *
   * @return the factory
   */
  public Meters.PlatformFactory factory() {
    return boot -> this;
  }

  @Override
  public String application() {
    return application;
  }

  @Override
  public synchronized boolean enabled() {
    return !disabled;
  }

  /** Makes the stand-in a disabled FlowCatalyst module, which the platform driver refuses. */
  public synchronized void disable() {
    disabled = true;
  }

  /**
   * Sets the reply to every later check for the client (its code) and the meter.
   *
   * @param client the client's code
   * @param meter the meter's code
   * @param reply the reply
   */
  public synchronized void answer(String client, String meter, Reply reply) {
    answers.put(List.of(client, meter), reply);
  }

  /**
   * Makes every later check fail with {@code failure}, as a platform that cannot be asked (a {@link
   * CheckRefusedException} for one that refuses the check); null answers again.
   *
   * @param failure the failure, or null
   */
  public synchronized void fail(@Nullable Exception failure) {
    this.failure = failure;
  }

  /**
   * The checks the platform was asked, in order (a cached answer asks nothing).
   *
   * @return the questions
   */
  public synchronized List<Question> questions() {
    return List.copyOf(questions);
  }

  @Override
  public synchronized Reply check(Question question, Duration timeout) throws Exception {
    questions.add(question);
    Exception f = failure;
    if (f != null) {
      throw f;
    }
    Reply reply = answers.get(List.of(question.clientCode(), question.meter()));
    return reply == null ? Reply.unlimited() : reply;
  }

  /**
   * A {@code USAGE} row of the outbox.
   *
   * @param id the row's id, the entry's id on the platform
   * @param meter the payload's meter
   * @param quantity the payload's quantity
   * @param occurredAt the payload's instant
   * @param clientCode the payload's client
   * @param correlationId the payload's correlation id
   * @param reference the payload's reference, or null
   * @param client the row's {@code client_id} column
   * @param payload the payload as it lies in the row: the platform's batch item, byte for byte
   */
  public record Usage(
      String id,
      String meter,
      long quantity,
      Instant occurredAt,
      String clientCode,
      String correlationId,
      @Nullable String reference,
      String client,
      String payload) {}

  /**
   * Every {@code USAGE} row of the outbox, delivered or not, in the order written.
   *
   * @param dataSource the default database
   * @return the rows
   * @throws SQLException on a database error
   */
  public static List<Usage> recorded(DataSource dataSource) throws SQLException {
    List<Usage> out = new ArrayList<>();
    try (Connection c = dataSource.getConnection();
        Statement s = c.createStatement();
        ResultSet rows =
            s.executeQuery(
                "SELECT id, coalesce(client_id, ''), payload FROM outbox_messages WHERE type = 'USAGE' ORDER BY created_at, id")) {
      while (rows.next()) {
        String payload = rows.getString(3);
        JsonNode item = JSON.readTree(payload);
        JsonNode reference = item.get("reference");
        out.add(
            new Usage(
                rows.getString(1),
                item.path("meter").asString(""),
                item.path("quantity").asLong(0),
                Instant.parse(item.path("occurredAt").asString("")),
                item.path("clientCode").asString(""),
                item.path("correlationId").asString(""),
                reference == null ? null : reference.asString(),
                rows.getString(2),
                payload));
      }
    }
    return out;
  }
}
