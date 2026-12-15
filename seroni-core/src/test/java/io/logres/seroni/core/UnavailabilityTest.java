package io.logres.seroni.core;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Duration;
import org.junit.jupiter.api.Test;

/** The registry of detectors that tell an unavailable service from any other failure. */
class UnavailabilityTest {

  static final class Gone extends RuntimeException {
    private static final long serialVersionUID = 1L;
    final transient Duration wait;

    Gone(Duration wait, Throwable cause) {
      super("gone", cause);
      this.wait = wait;
    }
  }

  static Unavailability.Result detectGone(Throwable t) {
    return t instanceof Gone g ? new Unavailability.Result(g.wait) : null;
  }

  @Test
  void aRegistryWithNoDetectorFindsNothing() {
    assertThat(Unavailability.create().find(new RuntimeException())).isNull();
  }

  @Test
  void findsADetectedFailureAnywhereInTheCauseChainOutermostFirst() {
    Unavailability u = Unavailability.create();
    u.add(UnavailabilityTest::detectGone);
    Gone inner = new Gone(Duration.ofSeconds(9), null);
    Gone outer = new Gone(Duration.ofSeconds(2), inner);

    assertThat(u.find(outer)).isEqualTo(new Unavailability.Result(Duration.ofSeconds(2)));
    assertThat(u.find(new RuntimeException("wrapped", new IllegalStateException(inner)))).isEqualTo(new Unavailability.Result(Duration.ofSeconds(9)));
    assertThat(u.find(new RuntimeException("other"))).isNull();
  }

  @Test
  void theFirstDetectorToSayYesWins() {
    Unavailability u = Unavailability.create();
    u.add(t -> t instanceof IllegalStateException ? new Unavailability.Result(null) : null);
    u.add(UnavailabilityTest::detectGone);
    assertThat(u.find(new IllegalStateException())).isEqualTo(new Unavailability.Result(null));
    assertThat(u.find(new Gone(Duration.ofSeconds(1), null))).isEqualTo(new Unavailability.Result(Duration.ofSeconds(1)));
  }

  @Test
  void aCauseCycleAndAVeryLongChainEndTheSearch() {
    Unavailability u = Unavailability.create();
    u.add(UnavailabilityTest::detectGone);
    Throwable self =
        new RuntimeException("self") {
          private static final long serialVersionUID = 1L;

          @Override
          public synchronized Throwable getCause() {
            return this;
          }
        };
    assertThat(u.find(self)).isNull();
    Throwable chain = new Gone(Duration.ofSeconds(1), null);
    for (int i = 0; i < 20; i++) {
      chain = new RuntimeException("layer " + i, chain);
    }
    assertThat(u.find(chain)).as("deeper than ten layers is not searched").isNull();
  }

  @Test
  void theApplicationProvidesOneForCapabilitiesToRegisterIn() {
    App app = App.create("unavail-test", AppOptions.builder().environment(java.util.Map.of()).build());
    try (Running<Unavailability> running = app.start(Boot::unavailability)) {
      Unavailability u = running.services();
      u.add(UnavailabilityTest::detectGone);
      assertThat(running.services().find(new Gone(Duration.ofSeconds(1), null))).isNotNull();
    }
  }
}
