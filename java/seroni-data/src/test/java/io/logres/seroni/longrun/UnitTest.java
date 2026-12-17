package io.logres.seroni.longrun;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.conformance.Conformance;
import io.logres.seroni.context.ClientId;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import org.junit.jupiter.api.Test;

/** What needs no database: the payloads, the dispositions, the backoff, the kinds, the migration. */
class UnitTest {

  @Test
  void aJobsPayloadIsTheGoBuildsByteForByteAndReadsBack() {
    assertThat(Delivery.work("run_1", 3).toJson()).isEqualTo("{\"run\":\"run_1\",\"seq\":3}");
    assertThat(Delivery.deadline("run_1").toJson()).isEqualTo("{\"run\":\"run_1\",\"deadline\":true}");
    assertThat(Delivery.fromJson("{\"run\":\"run_1\",\"seq\":3}")).isEqualTo(Delivery.work("run_1", 3));
    assertThat(Delivery.fromJson("{\"run\":\"run_1\",\"deadline\":true}")).isEqualTo(Delivery.deadline("run_1"));
    assertThat(Delivery.fromJson("{}")).isEqualTo(new Delivery("", 0, false));
  }

  @Test
  void aRetryIsClampedToOneSecondToFiveMinutes() {
    assertThat(Disposition.retryIn(Duration.ofMillis(10))).isEqualTo(new Disposition.Retry(Duration.ofSeconds(1)));
    assertThat(Disposition.retryIn(Duration.ofHours(1))).isEqualTo(new Disposition.Retry(Duration.ofMinutes(5)));
    assertThat(Disposition.retryIn(Duration.ofSeconds(7))).isEqualTo(new Disposition.Retry(Duration.ofSeconds(7)));
  }

  @Test
  void theBackoffDoublesPerFailureAndStopsAtFiveMinutes() {
    Duration base = Duration.ofSeconds(5);
    assertThat(LongRuns.backoffFor(base, 0)).isEqualTo(Duration.ofSeconds(5));
    assertThat(LongRuns.backoffFor(base, 1)).isEqualTo(Duration.ofSeconds(10));
    assertThat(LongRuns.backoffFor(base, 3)).isEqualTo(Duration.ofSeconds(40));
    assertThat(LongRuns.backoffFor(base, 30)).isEqualTo(Duration.ofMinutes(5));
    assertThat(LongRuns.backoffFor(Duration.ZERO, 4)).isEqualTo(Duration.ZERO);
  }

  @Test
  void aKindStatesItsProblems() {
    Kind<String, String, String> k = Kind.of("orders-export", String.class, String.class, String.class);
    assertThat(k.problems()).isEmpty();
    assertThat(k.maxActive()).isEqualTo(Kind.DEFAULT_MAX_ACTIVE);
    assertThat(k.timeLimit()).isEqualTo(Kind.DEFAULT_TIME_LIMIT);
    assertThat(k.stepAttempts()).isEqualTo(Kind.DEFAULT_STEP_ATTEMPTS);
    assertThat(Kind.of("Orders", String.class, String.class, String.class).problems()).singleElement().asString().contains("must match");
    assertThat(k.timeLimit(Duration.ofSeconds(30)).problems()).singleElement().asString().contains("timeLimit must be 1m to 24h");
    assertThat(k.maxActive(1001).problems()).singleElement().asString().contains("maxActive must be 1 to 1000");
  }

  @Test
  void aResultObjectsKeyAndFileNameFollowTheRules() {
    assertThat(ResultObject.key(new ClientId("acme"), "run_1", "orders.csv")).isEqualTo("long-runs/acme/run_1/orders.csv");
    assertThat(ResultObject.prefix(new ClientId("acme"))).isEqualTo("long-runs/acme/");
    // the prefix ends with "/": client c1's prefix is not a prefix of client c10's keys
    assertThat(ResultObject.key(new ClientId("c10"), "run_1", "a.csv")).doesNotStartWith(ResultObject.prefix(new ClientId("c1")));
    assertThat(new ResultObject("reports", "long-runs/run_1/orders.csv", "text/csv", "orders.csv", 28).problem()).isNull();
    assertThat(new ResultObject("reports", "k", null, "a\"b.csv", 1).problem()).isNotNull();
    assertThat(new ResultObject("reports", "k", null, null, -1).problem()).isNotNull();
  }

  @Test
  void theMigrationIsTheGoBuildsByteForByte() throws Exception {
    Path go = Conformance.root().getParent().resolve("go/longrun/migrations");
    String file = "V0001__create_long_runs.sql";
    try (InputStream in = LongRuns.class.getResourceAsStream("/db/migration/longrun/" + file)) {
      assertThat(in).isNotNull();
      assertThat(in.readAllBytes()).isEqualTo(Files.readAllBytes(go.resolve(file)));
    }
  }

  @Test
  void theEndEventsTypeIsTheApplications() {
    assertThat(Ended.type("orders")).isEqualTo("orders:long-run:run:ended");
    assertThat(LongRuns.jobCodePattern("orders")).isEqualTo("orders:long-run:*");
    assertThat(LongRuns.ownTopicPattern("orders")).isEqualTo("orders:long-run:{principal}:{run}");
    assertThat(LongRuns.anyTopicPattern("orders")).isEqualTo("orders:long-run:{owner}:{run}");
  }
}
