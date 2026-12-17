package io.logres.seroni.metering;

import static io.logres.seroni.metering.Rig.DISPATCHED;
import static io.logres.seroni.metering.Rig.RENDERED;
import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.database.PostgresFixture;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * Refused USAGE rows (metering contract section 4, owner ruling 2026-12-04): the platform driver
 * reads its own outbox for the rows the platform's outbox processor kept as refused, counts each once
 * in {@code fw_usage_refused_total{meter,code}} and logs one ERROR line for it, without changing what
 * the platform wrote.
 */
class RefusalsTest {

  static PostgresFixture pg;

  @TempDir Path dir;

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
    rig = Rig.start(pg, dir, Map.of(), Rig.module(new MeteringTestPlatform("orders")));
  }

  @AfterEach
  void stop() {
    rig.close();
  }

  /** Records on {@code meter} for shipment {@code id}; the USAGE row's id. */
  String recordUsage(Meter meter, String id) {
    rig.record(meter, id, 3);
    return pg.query("SELECT id FROM outbox_messages WHERE type = 'USAGE' AND payload LIKE '%\"reference\":\"ref-" + id + "\"%'");
  }

  /** Marks a row as the platform's outbox processor marks a terminal refusal. */
  static void refuse(String id, int status, String message) {
    pg.execute(
        "UPDATE outbox_messages SET status = "
            + status
            + ", error_message = '"
            + message.replace("'", "''")
            + "', retry_count = retry_count + 1, updated_at = '2026-12-04T10:16:30Z' WHERE id = '"
            + id
            + "'");
  }

  static String state(String id) {
    return pg.query(
        "SELECT status || '|' || retry_count || '|' || coalesce(error_message, '') || '|' || (updated_at = '2026-12-04T10:16:30Z'::timestamptz) FROM outbox_messages WHERE id = '"
            + id
            + "'");
  }

  int pass() throws Exception {
    return rig.meters.refusalsPass(rig.dataSource);
  }

  @Test
  void aRefusedRowIsCountedAndLoggedOnceAndTheRowIsLeftAsThePlatformWroteIt() throws Exception {
    String notFound = recordUsage(DISPATCHED, "shp_1");
    String forbidden = recordUsage(RENDERED, "shp_2");
    String pending = recordUsage(DISPATCHED, "shp_3");
    pg.execute(
        "UPDATE outbox_messages SET headers = '{\"traceparent\":\"00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01\"}' WHERE id = '"
            + notFound
            + "'");
    refuse(notFound, 2, "[blocking] METER_NOT_FOUND: no meter orders:fulfilment:shipment:dispatched");
    refuse(forbidden, 5, "[blocking] CLIENT_FORBIDDEN: the application does not serve the client acme");
    String before = state(notFound);

    try (LogCapture logs = LogCapture.start()) {
      assertThat(pass()).isEqualTo(2);
      assertThat(pass()).isZero();
      String text = logs.text();
      assertThat(text.split("usage refused by the platform", -1)).hasSize(3);
      assertThat(text)
          .contains("id=" + notFound + " meter=orders:fulfilment:shipment:dispatched code=METER_NOT_FOUND status=BAD_REQUEST client=acme")
          .contains("id=" + forbidden + " meter=orders:documents:document:pages-rendered code=CLIENT_FORBIDDEN status=FORBIDDEN client=acme");
      for (String never : List.of("ref-shp_", "no meter", "does not serve", pending)) {
        assertThat(text).doesNotContain(never);
      }
    }
    assertThat(rig.metric("fw_usage_refused_total", DISPATCHED.code(), "METER_NOT_FOUND")).isEqualTo(1);
    assertThat(rig.metric("fw_usage_refused_total", RENDERED.code(), "CLIENT_FORBIDDEN")).isEqualTo(1);
    assertThat(state(notFound)).as("the platform's columns are unchanged").isEqualTo(before);
    assertThat(pg.query("SELECT headers ->> 'traceparent' FROM outbox_messages WHERE id = '" + notFound + "'"))
        .isEqualTo("00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01");
    assertThat(pg.query("SELECT headers ->> '" + Meters.REFUSAL_COUNTED_KEY + "' FROM outbox_messages WHERE id = '" + notFound + "'"))
        .isEqualTo("2026-12-04T10:15:30.120Z");
    assertThat(pg.query("SELECT status || '|' || coalesce(headers::text, '<null>') FROM outbox_messages WHERE id = '" + pending + "'"))
        .isEqualTo("0|<null>");
  }

  @Test
  void onlyUncountedRefusedUsageRowsAreCounted() throws Exception {
    String gateway = recordUsage(DISPATCHED, "shp_1");
    refuse(gateway, 6, "GATEWAY_ERROR: 502"); // retryable: the processor puts it back to 0
    String counted = recordUsage(DISPATCHED, "shp_2");
    refuse(counted, 2, "[blocking] INVALID_ITEM: quantity");
    pg.execute("UPDATE outbox_messages SET headers = jsonb_build_object('" + Meters.REFUSAL_COUNTED_KEY + "', 'earlier') WHERE id = '" + counted + "'");
    pg.execute(
        "INSERT INTO outbox_messages (id, type, payload, status, error_message, client_id) VALUES ('evt1', 'EVENT', '{}', 2, '[blocking] INVALID: x', 'acme')");
    try (LogCapture logs = LogCapture.start()) {
      assertThat(pass()).isZero();
      assertThat(logs.text()).doesNotContain("usage refused");
    }
  }

  @Test
  void aSkippedRowIsCountedOnce() throws Exception {
    String first = recordUsage(DISPATCHED, "shp_1");
    refuse(first, 2, "[blocking] METER_NOT_FOUND: no meter");
    assertThat(pass()).isEqualTo(1);
    String skipped = recordUsage(DISPATCHED, "shp_2");
    refuse(skipped, 2, "[blocking] METER_NOT_FOUND: no meter");
    pg.execute(
        "UPDATE outbox_messages SET error_message = '[skipped by operator] ' || substr(error_message, char_length('[blocking] ') + 1),"
            + " updated_at = '2026-12-04T11:15:30Z' WHERE type = 'USAGE'");
    assertThat(pass()).as("the row not seen before").isEqualTo(1);
    assertThat(rig.metric("fw_usage_refused_total", DISPATCHED.code(), "METER_NOT_FOUND")).isEqualTo(2);
  }

  @Test
  void theLabelsAreBounded() throws Exception {
    pg.execute(
        """
        INSERT INTO outbox_messages (id, type, payload, status, error_message, client_id) VALUES
        ('u1', 'USAGE', '{"meter":"orders:old:thing:counted"}', 2, '[blocking] METER_NOT_FOUND: x', 'acme'),
        ('u2', 'USAGE', 'not json', 2, '[blocking] marshal: json: cannot', NULL)""");
    try (LogCapture logs = LogCapture.start()) {
      assertThat(pass()).isEqualTo(2);
      assertThat(logs.text()).contains("id=u2 meter=undeclared code=UNKNOWN status=BAD_REQUEST client=");
    }
    assertThat(rig.metric("fw_usage_refused_total", "undeclared", "METER_NOT_FOUND")).isEqualTo(1);
    assertThat(rig.metric("fw_usage_refused_total", "undeclared", "UNKNOWN")).isEqualTo(1);
  }

  @Test
  void aPassCountsAtMostRefusalsPerPassOldestFirst() throws Exception {
    int total = Meters.REFUSALS_PER_PASS + 7;
    pg.execute(
        "INSERT INTO outbox_messages (id, type, payload, status, error_message, client_id, created_at)"
            + " SELECT 'u' || lpad(g::text, 4, '0'), 'USAGE', '{\"meter\":\"orders:fulfilment:shipment:dispatched\"}', 2,"
            + " '[blocking] INVALID_ITEM: x', 'acme', '2026-12-04T10:15:30Z'::timestamptz + g * interval '1 second'"
            + " FROM generate_series(1, "
            + total
            + ") g");
    assertThat(pass()).isEqualTo(Meters.REFUSALS_PER_PASS);
    assertThat(pg.query("SELECT max(id) FROM outbox_messages WHERE headers -> '" + Meters.REFUSAL_COUNTED_KEY + "' IS NOT NULL"))
        .as("oldest first")
        .isEqualTo("u%04d".formatted(Meters.REFUSALS_PER_PASS));
    assertThat(pass()).isEqualTo(7);
    assertThat(rig.metric("fw_usage_refused_total", DISPATCHED.code(), "INVALID_ITEM")).isEqualTo(total);
  }

  @Test
  void passesAtOnceCountEachRowOnce() throws Exception {
    int rows = 150;
    pg.execute(
        "INSERT INTO outbox_messages (id, type, payload, status, error_message, client_id)"
            + " SELECT 'u' || g, 'USAGE', '{\"meter\":\"orders:fulfilment:shipment:dispatched\"}', 5, '[blocking] METER_NOT_OWNED: x', 'acme'"
            + " FROM generate_series(1, "
            + rows
            + ") g");
    try (ExecutorService pool = Executors.newFixedThreadPool(8)) {
      List<Callable<Integer>> passes = new ArrayList<>();
      for (int i = 0; i < 8; i++) {
        passes.add(
            () -> {
              int sum = 0;
              for (int n = pass(); n > 0; n = pass()) {
                sum += n;
              }
              return sum;
            });
      }
      int sum = 0;
      for (Future<Integer> f : pool.invokeAll(passes)) {
        sum += f.get();
      }
      assertThat(sum).isEqualTo(rows);
    }
    assertThat(rig.metric("fw_usage_refused_total", DISPATCHED.code(), "METER_NOT_OWNED")).isEqualTo(rows);
  }

  @Test
  void theCodeIsTheStoredMessagesLeadingCode() {
    assertThat(Meters.refusalCode("[blocking] METER_NOT_FOUND: no meter")).isEqualTo("METER_NOT_FOUND");
    assertThat(Meters.refusalCode("[skipped by operator] CLIENT_FORBIDDEN: x")).isEqualTo("CLIENT_FORBIDDEN");
    assertThat(Meters.refusalCode("[skipped before upgrade] [blocking] INVALID_ITEM: x")).isEqualTo("INVALID_ITEM");
    assertThat(Meters.refusalCode("PAYLOAD_TOO_LARGE: 300000 bytes")).isEqualTo("PAYLOAD_TOO_LARGE");
    assertThat(Meters.refusalCode("[blocking] marshal: json")).isEqualTo("UNKNOWN");
    assertThat(Meters.refusalCode("")).isEqualTo("UNKNOWN");
    assertThat(Meters.refusalCode("[blocking] " + "A".repeat(65) + ": x")).isEqualTo("UNKNOWN");
    assertThat(Meters.refusalCode("[unclosed METER_NOT_FOUND: x")).isEqualTo("UNKNOWN");
  }

  @Test
  void theLoopRunsOnlyWithThePlatformDriverAndAnInterval() throws Exception {
    assertThat(rig.app.health().check().results()).containsKey("background:" + Meters.REFUSALS_LOOP_NAME);
    rig.close();
    rig = Rig.start(pg, dir, Map.of("METERING_REFUSALS_INTERVAL", "0s"), Rig.module(new MeteringTestPlatform("orders")));
    assertThat(rig.app.health().check().results()).doesNotContainKey("background:" + Meters.REFUSALS_LOOP_NAME);
    rig.close();
    rig = Rig.start(pg, dir, Map.of("METERING_DRIVER", "log"), Rig.module(new MeteringTestPlatform("orders")));
    assertThat(rig.app.health().check().results())
        .doesNotContainKey("background:" + Meters.REFUSALS_LOOP_NAME)
        .containsKey("background:" + Meters.LOG_LOOP_NAME);
  }
}
