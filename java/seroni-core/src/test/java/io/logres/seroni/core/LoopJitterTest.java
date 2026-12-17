package io.logres.seroni.core;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PerClient;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * Loop jitter, and what a failed run and a failed turn of {@link PerClient#each} log
 * (background-and-metrics contract, section 1; tracing contract, section 9 rule 7).
 */
class LoopJitterTest {

  @TempDir Path dir;

  private Running<?> start(App.BuildAction build) {
    return App.create(
            "jitter-test",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(Map.of("APP_SHUTDOWN_DRAIN", "300ms"))
                .build())
        .startAction(build);
  }

  private static void await(BooleanSupplier condition) throws InterruptedException {
    long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
    while (!condition.getAsBoolean()) {
      if (System.nanoTime() > deadline) {
        throw new AssertionError("condition not met within 5s");
      }
      Thread.sleep(5);
    }
  }

  @Test
  void jitterIsZeroOrMoreAndLessThanTheInterval() {
    LoopOptions every = LoopOptions.every(Duration.ofSeconds(1));
    String want = "loop jitter must be zero or more and less than the interval";

    assertThat(every.jitter()).isEqualTo(Duration.ZERO);
    assertThatIllegalArgumentException().isThrownBy(() -> every.jitter(Duration.ofSeconds(1))).withMessage(want);
    assertThatIllegalArgumentException().isThrownBy(() -> every.jitter(Duration.ofNanos(-1))).withMessage(want);
    assertThat(every.jitter(Duration.ofSeconds(1).minusNanos(1)).jitter())
        .isEqualTo(Duration.ofSeconds(1).minusNanos(1));
    // the other options keep it, and the constructor from before jitter means none
    assertThat(every.jitter(Duration.ofMillis(200)).critical().downAfterFailures(5).jitter())
        .isEqualTo(Duration.ofMillis(200));
    assertThat(new LoopOptions(Duration.ofSeconds(1), Duration.ZERO, null, 3, null, Criticality.INFORMATIONAL))
        .isEqualTo(every);
  }

  @Test
  void eachWaitIsTheIntervalLengthenedOrShortenedByUpToTheJitter() {
    Duration interval = Duration.ofMinutes(1);
    Duration jitter = Duration.ofSeconds(20);
    Set<Duration> distinct = new HashSet<>();
    boolean shorter = false;
    boolean longer = false;
    for (int i = 0; i < 1000; i++) {
      Duration wait = Background.spread(interval, jitter);
      assertThat(wait).isBetween(interval.minus(jitter), interval.plus(jitter));
      distinct.add(wait);
      shorter |= wait.compareTo(interval) < 0;
      longer |= wait.compareTo(interval) > 0;
    }
    assertThat(distinct.size()).isGreaterThan(900);
    assertThat(shorter).isTrue();
    assertThat(longer).isTrue();
    // without jitter every wait is the interval
    assertThat(Background.spread(interval, Duration.ZERO)).isEqualTo(interval);
  }

  @Test
  void aLoopWithJitterWaitsAtLeastTheIntervalLessTheJitterAndTheInitialDelayIsNotSpread()
      throws Exception {
    Duration interval = Duration.ofMillis(60);
    Duration jitter = Duration.ofMillis(40);
    Duration initialDelay = Duration.ofMillis(150);
    List<Long> starts = Collections.synchronizedList(new ArrayList<>());
    long begun = System.nanoTime();
    try (Running<?> running =
        start(
            b ->
                b.background()
                    .loop(
                        "spread",
                        LoopOptions.every(interval).jitter(jitter).initialDelay(initialDelay),
                        tick -> starts.add(System.nanoTime())))) {
      await(() -> starts.size() >= 12);
    }
    // jitter never shortens the wait before the first run
    assertThat(starts.get(0) - begun).isGreaterThanOrEqualTo(initialDelay.toNanos());
    Set<Long> gapsInMillis = new HashSet<>();
    for (int i = 1; i < starts.size(); i++) {
      long gap = starts.get(i) - starts.get(i - 1);
      assertThat(gap).isGreaterThanOrEqualTo(interval.minus(jitter).toNanos());
      gapsInMillis.add(gap / 10_000_000);
    }
    // waits of 20 to 100 ms do not all fall in the same 10 ms
    assertThat(gapsInMillis.size()).isGreaterThan(1);
  }

  static final class ImportException extends Exception {
    private static final long serialVersionUID = 1L;

    ImportException(String file) {
      super("import of " + file + " failed");
    }
  }

  @Test
  void aFailedRunIsLoggedWithTheErrorsTextAndItsTypeBeneathItsContext() throws Exception {
    List<String> lines;
    try (LogCapture capture = LogCapture.start()) {
      try (Running<?> running =
          start(
              b ->
                  b.background()
                      .loop(
                          "importer",
                          LoopOptions.every(Duration.ofHours(1)),
                          tick -> {
                            throw new RuntimeException("nightly import", new ImportException("rates.csv"));
                          }))) {
        await(() -> !capture.lines("loop importer run 1 failed").isEmpty());
      }
      lines = capture.lines("loop importer run 1 failed");
    }
    assertThat(lines).hasSize(1);
    assertThat(lines.get(0))
        .contains("ERROR")
        .contains("error=nightly import: import of rates.csv failed")
        .contains("error_type=" + ImportException.class.getName());
  }

  @Test
  void aFailedTurnOfEachClientIsLoggedWithTheSameFields() {
    ClientId acme = new ClientId("acme");
    ClientId globex = new ClientId("globex");
    List<String> lines;
    Map<ClientId, PerClient.Outcome<String>> outcomes;
    try (LogCapture capture = LogCapture.start()) {
      outcomes =
          PerClient.each(
              Context.of(acme),
              List.of(acme, globex),
              context -> {
                if (context.client().equals(acme)) {
                  throw new RuntimeException("closing the day", new ImportException("rates.csv"));
                }
                return "done";
              });
      lines = capture.lines("work for client acme failed");
    }
    assertThat(outcomes.get(acme)).isInstanceOf(PerClient.Outcome.Failed.class);
    assertThat(outcomes.get(globex)).isEqualTo(new PerClient.Outcome.Done<>("done"));
    assertThat(lines).hasSize(1);
    assertThat(lines.get(0))
        .contains("ERROR")
        .contains("error=closing the day: import of rates.csv failed")
        .contains("error_type=" + ImportException.class.getName());
  }
}
