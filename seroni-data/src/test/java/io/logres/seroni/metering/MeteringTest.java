package io.logres.seroni.metering;

import static io.logres.seroni.metering.Rig.DISPATCHED;
import static io.logres.seroni.metering.Rig.MONTH_END;
import static io.logres.seroni.metering.Rig.NOW;
import static io.logres.seroni.metering.Rig.RENDERED;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.core.Unavailability;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.http.Response;
import io.logres.seroni.usecase.Appender;
import io.logres.seroni.usecase.ErrorKind;
import io.logres.seroni.usecase.Plan;
import io.logres.seroni.usecase.UseCaseError;
import io.logres.seroni.usecase.UseCaseResult;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * Recording usage and checking quotas (metering contract sections 3 to 5 and 8; section 15 for what
 * the build settled), the module's start-up problems and the log driver.
 */
class MeteringTest {

  static PostgresFixture pg;

  @TempDir Path dir;

  MeteringTestPlatform platform;
  Rig rig;

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stopPostgres() {
    pg.close();
  }

  @BeforeEach
  void start() throws Exception {
    pg.reset();
    platform = new MeteringTestPlatform("orders");
    rig = Rig.start(pg, dir, Map.of(), Rig.module(platform));
  }

  @AfterEach
  void stop() {
    if (rig != null) {
      rig.close();
    }
  }

  static UseCaseError error(UseCaseResult<?> result) {
    assertThat(result).isInstanceOf(UseCaseResult.Failed.class);
    return ((UseCaseResult.Failed<?>) result).error();
  }

  // ---- recording ---------------------------------------------------------------------------

  @Test
  void recordWritesOneUsageRowWithTheChange() throws Exception {
    assertThat(rig.record(DISPATCHED, "shp_1", 3)).isInstanceOf(UseCaseResult.Committed.class);

    List<MeteringTestPlatform.Usage> usage = MeteringTestPlatform.recorded(rig.dataSource);
    assertThat(usage).hasSize(1);
    MeteringTestPlatform.Usage u = usage.getFirst();
    assertThat(u.id()).hasSize(13);
    assertThat(u.payload())
        .isEqualTo(
            "{\"id\":\""
                + u.id()
                + "\",\"meter\":\"orders:fulfilment:shipment:dispatched\",\"quantity\":3,\"occurredAt\":\"2026-12-04T10:15:30.120Z\",\"clientCode\":\"acme\",\"correlationId\":\""
                + u.correlationId()
                + "\",\"reference\":\"ref-shp_1\"}");
    assertThat(u.client()).isEqualTo("acme");
    assertThat(u.occurredAt()).isEqualTo(NOW);
    assertThat(pg.query("SELECT coalesce(message_group, '<null>') || '|' || status FROM outbox_messages WHERE type = 'USAGE'"))
        .isEqualTo("<null>|0");
    assertThat(rig.metric("fw_usage_recorded_total", DISPATCHED.code())).isEqualTo(1);
    // the plan's event is written beside it, and the audit row names the event's subject
    assertThat(pg.query("SELECT count(*) FROM outbox_messages WHERE type = 'EVENT'")).isEqualTo("1");
  }

  @Test
  void aRecordWithoutAReferenceLeavesItOut() throws Exception {
    rig.run(rig.cx, "shp_2", (c, s) -> Plan.emit(rig.dispatched(c, s)).andStep(rig.meters.record(c, RENDERED, 12)));
    MeteringTestPlatform.Usage u = MeteringTestPlatform.recorded(rig.dataSource).getFirst();
    assertThat(u.reference()).isNull();
    assertThat(u.payload()).doesNotContain("reference").contains("\"quantity\":12");
  }

  @Test
  void aFailedAttemptWritesAndCountsNothing() throws Exception {
    Appender<String> fails =
        (tx, row) -> {
          throw new SQLException("boom");
        };
    UseCaseError error =
        error(
            rig.run(
                rig.cx,
                "shp_1",
                (c, s) -> Plan.emit(rig.dispatched(c, s)).andStep(rig.meters.record(c, DISPATCHED, 1)).andAppend("x", fails)));
    assertThat(error.code()).isEqualTo("PERSIST");
    assertThat(MeteringTestPlatform.recorded(rig.dataSource)).isEmpty();
    assertThat(rig.metric("fw_usage_recorded_total", DISPATCHED.code())).isZero();
  }

  @Test
  void aRecordRetriedAfterAConflictIsWrittenAndCountedOnce() throws Exception {
    AtomicInteger attempts = new AtomicInteger();
    Appender<String> conflictOnce =
        (tx, row) -> {
          if (attempts.incrementAndGet() == 1) {
            throw new SQLException("could not serialize access", "40001");
          }
        };
    UseCaseResult<Rig.Dispatched> result =
        rig.run(
            rig.cx,
            "shp_1",
            (c, s) ->
                Plan.emit(rig.dispatched(c, s))
                    .andStep(rig.meters.record(c, DISPATCHED, 1))
                    .andEmit(rig.dispatched(c, s + "-b"))
                    .andAppend("x", conflictOnce));
    assertThat(result).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(attempts).hasValue(2);
    assertThat(MeteringTestPlatform.recorded(rig.dataSource)).hasSize(1);
    assertThat(rig.metric("fw_usage_recorded_total", DISPATCHED.code())).isEqualTo(1);
  }

  @Test
  void recordRefusesWhatIsABug() {
    Meters m = rig.meters;
    Context cx = rig.cx;
    assertThatIllegalArgumentException()
        .isThrownBy(() -> m.record(Context.of(ClientId.PLATFORM), DISPATCHED, 1))
        .withMessageContaining("always for a client");
    assertThatIllegalArgumentException()
        .isThrownBy(() -> m.record(cx, new Meter("orders:a:b:c", "count", "C", ""), 1))
        .withMessageContaining("not given");
    assertThatIllegalArgumentException()
        .as("a meter with a declared code but another unit is not the declared meter")
        .isThrownBy(() -> m.record(cx, new Meter(DISPATCHED.code(), "bytes", DISPATCHED.name(), DISPATCHED.description()), 1))
        .withMessageContaining("not given");
    assertThatIllegalArgumentException().isThrownBy(() -> m.record(cx, DISPATCHED, 0)).withMessageContaining("from 1 to");
    assertThatIllegalArgumentException().isThrownBy(() -> m.record(cx, DISPATCHED, -5)).withMessageContaining("from 1 to");
    assertThatIllegalArgumentException()
        .isThrownBy(() -> m.record(cx, DISPATCHED, Meters.MAX_QUANTITY + 1))
        .withMessageContaining("from 1 to");
    assertThatIllegalArgumentException()
        .isThrownBy(() -> m.record(cx, DISPATCHED, 1, "r".repeat(201)))
        .withMessageContaining("at most 200");
    assertThatIllegalArgumentException().isThrownBy(() -> m.record(cx, DISPATCHED, 1, "")).withMessageContaining("empty reference");
    // the bounds themselves are taken
    m.record(cx, DISPATCHED, Meters.MAX_QUANTITY, "r".repeat(200));
  }

  @Test
  void aRecordRefusedInExecuteFailsTheRunAsInternal() {
    UseCaseError error = error(rig.run(rig.cx, "shp_1", (c, s) -> Plan.emit(rig.dispatched(c, s)).andStep(rig.meters.record(c, DISPATCHED, 0))));
    assertThat(error.kind()).isEqualTo(ErrorKind.INTERNAL);
    assertThat(error.code()).isEqualTo("EXECUTE");
  }

  // ---- checking ----------------------------------------------------------------------------

  Answer check(Meter meter, long quantity, WhenUnavailable when) {
    return rig.meters.check(rig.cx, meter, quantity, when);
  }

  static String body(Response response) throws Exception {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    response.writeBody(out);
    return out.toString(StandardCharsets.UTF_8);
  }

  @Test
  void aCheckWithoutAQuotaIsAllowed() {
    Answer a = check(DISPATCHED, 2, WhenUnavailable.REFUSE);
    assertThat(a).isEqualTo(new Answer.Allowed(false, 0, null, null, false, false));
    assertThat(a.refusal()).isEmpty();
    assertThat(platform.questions()).containsExactly(new MeteringPlatform.Question(DISPATCHED.code(), 2, "acme"));
    assertThat(rig.metric("fw_usage_checks_total", DISPATCHED.code(), "allowed")).isEqualTo(1);
  }

  @Test
  void aCheckWithAQuotaReportsWhatRemains() {
    platform.answer("acme", DISPATCHED.code(), MeteringPlatform.Reply.allowed(259, Window.MONTH, MONTH_END));
    assertThat(check(DISPATCHED, 1, WhenUnavailable.REFUSE)).isEqualTo(new Answer.Allowed(true, 259, Window.MONTH, MONTH_END, false, false));
  }

  @Test
  void exceededIsA429WithRetryAfterToTheWindowsEnd() throws Exception {
    Instant hourEnd = Instant.parse("2026-12-04T11:00:00Z"); // 44m29.88s after the check
    platform.answer("acme", DISPATCHED.code(), MeteringPlatform.Reply.exceeded(1000, 1000, Window.HOUR, hourEnd));
    try (LogCapture logs = LogCapture.start()) {
      Answer a = check(DISPATCHED, 1, WhenUnavailable.ALLOW);
      assertThat(a).isEqualTo(new Answer.Exceeded(DISPATCHED.code(), 1000, 1000, Window.HOUR, hourEnd, Duration.between(NOW, hourEnd), false));
      RuntimeException refusal = a.refusal().orElseThrow();
      assertThat(refusal).isInstanceOf(QuotaExceededException.class);
      Response response = ((QuotaExceededException) refusal).toResponse();
      assertThat(response.status()).isEqualTo(429);
      assertThat(response.header("Retry-After")).isEqualTo("2670");
      assertThat(body(response))
          .contains("\"error\":\"QUOTA_EXCEEDED\"")
          .contains("\"meter\":\"orders:fulfilment:shipment:dispatched\"")
          .contains("\"window\":\"HOUR\"")
          .contains("\"windowEndsAt\":\"2026-12-04T11:00:00Z\"")
          .as("neither the quota nor the use is shown")
          .doesNotContain("1000");
      assertThatThrownBy(a::throwIfRefused).isInstanceOf(QuotaExceededException.class);
      assertThat(logs.text()).contains("usage check: quota exceeded").contains("window=HOUR");
    }
  }

  @Test
  void theAnswerIsCachedPerClientAndMeter() {
    platform.answer("acme", DISPATCHED.code(), MeteringPlatform.Reply.allowed(9, Window.DAY, MONTH_END));
    check(DISPATCHED, 1, WhenUnavailable.REFUSE); // headroom 10
    assertThat(check(DISPATCHED, 4, WhenUnavailable.REFUSE)).isEqualTo(new Answer.Allowed(true, 6, Window.DAY, MONTH_END, false, true));
    assertThat(platform.questions()).hasSize(1);
    check(DISPATCHED, 11, WhenUnavailable.REFUSE); // more than the headroom: asked again
    rig.meters.check(Context.of(new ClientId("globex")), DISPATCHED, 1, WhenUnavailable.REFUSE);
    check(RENDERED, 1, WhenUnavailable.REFUSE);
    assertThat(platform.questions()).hasSize(4);
    rig.now.set(NOW.plusSeconds(10)); // metering.check.cache-ttl has passed
    check(RENDERED, 1, WhenUnavailable.REFUSE);
    assertThat(platform.questions()).hasSize(5);
    assertThat(rig.metric("fw_usage_checks_total", DISPATCHED.code(), "allowed_cached")).isEqualTo(1);
  }

  @Test
  void anExceededAnswerIsCachedAtMostUntilItsWindowEnds() {
    Instant ends = NOW.plusSeconds(3);
    platform.answer("acme", DISPATCHED.code(), MeteringPlatform.Reply.exceeded(10, 8, Window.HOUR, ends));
    check(DISPATCHED, 5, WhenUnavailable.REFUSE);
    assertThat(check(DISPATCHED, 3, WhenUnavailable.REFUSE)).isInstanceOfSatisfying(Answer.Exceeded.class, e -> assertThat(e.cached()).isTrue());
    check(DISPATCHED, 2, WhenUnavailable.REFUSE); // 8 + 2 fits the window: asked
    assertThat(platform.questions()).hasSize(2);
    rig.now.set(ends); // the window has ended, well before the TTL
    check(DISPATCHED, 5, WhenUnavailable.REFUSE);
    assertThat(platform.questions()).hasSize(3);
    assertThat(rig.metric("fw_usage_checks_total", DISPATCHED.code(), "exceeded_cached")).isEqualTo(1);
  }

  @Test
  void aCacheTtlOfZeroKeepsNothing() throws Exception {
    rig.close();
    rig = Rig.start(pg, dir, Map.of("METERING_CHECK_CACHE_TTL", "0s"), Rig.module(platform));
    check(DISPATCHED, 1, WhenUnavailable.REFUSE);
    check(DISPATCHED, 1, WhenUnavailable.REFUSE);
    assertThat(platform.questions()).hasSize(2);
  }

  @Test
  void unavailableIsDecidedByEachCheck() {
    platform.fail(new java.io.IOException("connection refused"));
    try (LogCapture logs = LogCapture.start()) {
      Answer allowed = check(DISPATCHED, 1, WhenUnavailable.ALLOW);
      assertThat(allowed).isEqualTo(new Answer.Allowed(false, 0, null, null, true, false));
      assertThat(allowed.refusal()).isEmpty();
      Answer refused = check(DISPATCHED, 1, WhenUnavailable.REFUSE);
      assertThat(refused).isEqualTo(new Answer.Unavailable(DISPATCHED.code()));
      RuntimeException refusal = refused.refusal().orElseThrow();
      assertThat(refusal).isInstanceOf(QuotaUnavailableException.class);
      // the module registered it: a route that throws it is answered 503 with Retry-After
      Unavailability.Result found = rig.unavailability.find(refusal);
      assertThat(found).isNotNull();
      assertThat(rig.metric("fw_usage_checks_total", DISPATCHED.code(), "unavailable")).isEqualTo(2);
      assertThat(logs.text()).contains("WARN").contains("usage check unavailable");
    }
    // an unavailable answer is not cached
    platform.fail(null);
    assertThat(check(DISPATCHED, 1, WhenUnavailable.REFUSE)).isEqualTo(new Answer.Allowed(false, 0, null, null, false, false));
  }

  @Test
  void aRefusalByThePlatformIsUnavailableAndLoggedAsABug() {
    platform.fail(new CheckRefusedException(404, "METER_NOT_FOUND"));
    try (LogCapture logs = LogCapture.start()) {
      assertThat(check(DISPATCHED, 1, WhenUnavailable.ALLOW)).isEqualTo(new Answer.Allowed(false, 0, null, null, true, false));
      assertThat(logs.text()).contains("ERROR").contains("code=METER_NOT_FOUND");
    }
  }

  @Test
  void anAnswerThatNamesNoWindowIsUnavailable() {
    platform.answer("acme", DISPATCHED.code(), new MeteringPlatform.Reply(true, false, 0, 10, 10, null, null));
    assertThat(check(DISPATCHED, 1, WhenUnavailable.REFUSE)).isEqualTo(new Answer.Unavailable(DISPATCHED.code()));
  }

  @Test
  void checkRefusesWhatIsABug() {
    Meters m = rig.meters;
    assertThatIllegalArgumentException()
        .isThrownBy(() -> m.check(Context.of(ClientId.PLATFORM), DISPATCHED, 1, WhenUnavailable.ALLOW))
        .withMessageContaining("always for a client");
    assertThatIllegalArgumentException().isThrownBy(() -> m.check(rig.cx, DISPATCHED, 0, WhenUnavailable.ALLOW)).withMessageContaining("from 1 to");
    assertThatIllegalArgumentException()
        .isThrownBy(() -> m.check(rig.cx, new Meter("orders:a:b:c", "count", "C", ""), 1, WhenUnavailable.ALLOW))
        .withMessageContaining("not given");
    assertThat(platform.questions()).isEmpty();
  }

  @Test
  void retryAfterIsWholeSecondsRoundedUpAndAtLeastOne() {
    assertThat(QuotaExceededException.retryAfterSeconds(Duration.ZERO)).isEqualTo(1);
    assertThat(QuotaExceededException.retryAfterSeconds(Duration.ofMillis(1))).isEqualTo(1);
    assertThat(QuotaExceededException.retryAfterSeconds(Duration.ofMillis(1001))).isEqualTo(2);
    assertThat(QuotaExceededException.retryAfterSeconds(Duration.ofSeconds(60))).isEqualTo(60);
  }

  // ---- the module --------------------------------------------------------------------------

  List<String> refused(Map<String, String> env, Rig.Spec spec) {
    try {
      Rig.boot(pg, dir, env, spec, () -> NOW).close();
    } catch (StartupException e) {
      return e.problems().stream().map(p -> p.key() + ": " + p.message()).toList();
    } catch (Exception e) {
      throw new AssertionError(e);
    }
    throw new AssertionError("start-up was not refused");
  }

  @Test
  void startUpReportsEveryMeterProblemTogether() {
    rig.close();
    rig = null;
    List<String> problems =
        refused(
            Map.of(),
            new Rig.Spec(
                List.of(
                    new Meter("orders:sales:placed", "count", "Three segments", ""),
                    new Meter("shop:sales:order:placed", "count", "Another application's", ""),
                    new Meter("orders:sales:order:placed", "Count", "", "d".repeat(1001)),
                    DISPATCHED,
                    DISPATCHED),
                platform));
    assertThat(String.join("\n", problems))
        .contains("meter orders:sales:placed: the code must be {application}:{subdomain}:{aggregate}:{meter}")
        .contains("meter shop:sales:order:placed: the code names the application 'shop', not this application's 'orders'")
        .contains("the unit \"Count\" must match")
        .contains("the name is 1 to 100 characters")
        .contains("the description is at most 1000 characters")
        .contains("two meters have the code 'orders:fulfilment:shipment:dispatched'");
  }

  @Test
  void thePlatformDriverNeedsAnEnabledPlatform() {
    rig.close();
    rig = null;
    assertThat(String.join("\n", refused(Map.of(), new Rig.Spec(List.of(DISPATCHED), null))))
        .contains("the platform driver needs the FlowCatalyst module, enabled");
    platform.disable();
    assertThat(String.join("\n", refused(Map.of(), Rig.module(platform)))).contains("the platform driver needs the FlowCatalyst module, enabled");
  }

  @Test
  void theSettingsAreChecked() {
    rig.close();
    rig = null;
    assertThat(
            String.join(
                "\n",
                refused(
                    Map.of("METERING_CHECK_CACHE_TTL", "6m", "METERING_CHECK_TIMEOUT", "10ms", "METERING_REFUSALS_INTERVAL", "5s"),
                    Rig.module(platform))))
        .contains("metering.check.cache-ttl: must be 0s to 5m")
        .contains("metering.check.timeout: must be 50ms to 5s")
        .contains("metering.refusals.interval: must be 0s (off) or from 10s to 1h");
  }

  @Test
  void theLogDriverIsForLocalAndTestOnly() {
    rig.close();
    rig = null;
    assertThat(String.join("\n", refused(Map.of("APP_ENV", "production", "METERING_DRIVER", "log"), Rig.module(platform))))
        .contains("the log driver is allowed only when APP_ENV is local or test (it is 'production')");
  }

  @Test
  void theLogDriverChecksTheMetersAgainstTheApplicationsName() {
    rig.close();
    rig = null;
    assertThat(
            String.join(
                "\n",
                refused(
                    Map.of("METERING_DRIVER", "log"),
                    new Rig.Spec(List.of(new Meter("shop:sales:order:placed", "count", "Placed", "")), null))))
        .contains("the code names the application 'shop', not this application's 'orders'");
  }

  @Test
  void theLogDriverLogsEachRowOnceAndAllowsEveryCheck() throws Exception {
    rig.close();
    try (LogCapture logs = LogCapture.start()) {
      rig = Rig.start(pg, dir, Map.of("METERING_DRIVER", "log"), Rig.module(platform));
      assertThat(rig.meters.driver()).isEqualTo(Meters.Driver.LOG);
      rig.record(DISPATCHED, "shp_1", 3);
      long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
      while (!logs.text().contains("usage recorded (log driver)") && System.nanoTime() < deadline) {
        Thread.sleep(50);
      }
      Thread.sleep(1500); // another pass of the loop logs nothing more
      String text = logs.text();
      assertThat(text.split("usage recorded \\(log driver\\)", -1)).hasSize(2);
      assertThat(text).contains("meter=orders:fulfilment:shipment:dispatched").contains("quantity=3").contains("client=acme");
      assertThat(pg.query("SELECT status FROM outbox_messages WHERE type = 'USAGE'")).isEqualTo("1");
      assertThat(rig.meters.check(rig.cx, DISPATCHED, 1, WhenUnavailable.REFUSE).refusal()).isEmpty();
      assertThat(platform.questions()).as("the log driver asks nothing").isEmpty();
    }
  }
}
