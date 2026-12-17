package io.logres.seroni.flags;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.flags.FlagDefinition.Governance;
import io.logres.seroni.flags.FlagDefinition.Lifecycle;
import io.logres.seroni.flags.FlagModel.FlagSnapshot;
import io.logres.seroni.flags.FlagModel.FlagState;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;

final class FlagsTest {

  enum Solver {
    STANDARD,
    INTEGRAL,
    VROOM
  }

  private static final BoolFlag FLAG_LOCATING =
      BoolFlag.of("locating.enabled", false)
          .description("Resolve order addresses via Pinpoint")
          .lifecycle(Lifecycle.PERMANENT)
          .governance(Governance.OPERATORS_ONLY);

  private static final EnumFlag<Solver> FLAG_SOLVER =
      EnumFlag.ofEnum("routing.solver", Solver.class, Solver.STANDARD, s -> s.name().toLowerCase())
          .lifecycle(Lifecycle.RELEASE)
          .reviewAfter("2027-06-01")
          .exposeToClient();

  @Test
  void fakeAndTypedEvaluatorsWork() {
    FakeFlags fake = new FakeFlags();
    fake.syncDefinitions(List.of(FLAG_LOCATING.definition(), FLAG_SOLVER.definition()));
    Flags flags =
        new Flags(
            List.of(FLAG_LOCATING.definition(), FLAG_SOLVER.definition()),
            fake,
            fake,
            "memory",
            InstantSource.system(),
            null,
            Flags.DEFAULT_POLL_INTERVAL,
            Flags.DEFAULT_STALE_THRESHOLD);
    flags.refresh();

    ClientId acme = new ClientId("acme");
    ClientId beta = new ClientId("beta");
    assertThat(flags.enabled(Context.of(acme), FLAG_LOCATING)).isFalse();
    assertThat(flags.variant(Context.of(acme), FLAG_SOLVER)).isEqualTo(Solver.STANDARD);

    fake.setBoolForClient(FLAG_LOCATING, acme, true);
    fake.setEnum(FLAG_SOLVER.definition(), "vroom");
    flags.refresh();

    assertThat(flags.enabled(Context.of(acme), FLAG_LOCATING)).isTrue();
    assertThat(flags.enabled(Context.of(beta), FLAG_LOCATING)).isFalse();
    assertThat(flags.variant(Context.of(beta), FLAG_SOLVER)).isEqualTo(Solver.VROOM);

    fake.kill(FLAG_LOCATING.key(), true);
    flags.refresh();
    EvalResult<Boolean> res = flags.evalBool(EvalContext.from(Context.of(acme)), FLAG_LOCATING);
    assertThat(res.value()).isFalse();
    assertThat(res.reason()).isEqualTo(EvalReason.KILLED);
  }

  @Test
  void staleIfErrorAndHealthCheckWork() {
    AtomicReference<Instant> now = new AtomicReference<>(Instant.parse("2026-12-01T10:00:00Z"));
    InstantSource clock = now::get;
    AtomicBoolean fail = new AtomicBoolean(false);
    FlagSnapshot snap =
        new FlagSnapshot(
            null,
            "1",
            List.of(new FlagState(FLAG_LOCATING.key(), FlagDefinition.ValueType.BOOL, false, true, "s1", List.of(), Map.of())));
    SnapshotSource src =
        since -> {
          if (fail.get()) {
            throw new IllegalStateException("platform down");
          }
          if ("1".equals(since)) {
            return Optional.empty();
          }
          return Optional.of(snap);
        };
    Flags flags =
        new Flags(
            List.of(FLAG_LOCATING.definition()),
            src,
            null,
            "platform",
            clock,
            null,
            Flags.DEFAULT_POLL_INTERVAL,
            Duration.ofMinutes(5));

    assertThatThrownBy(flags::healthCheck).isInstanceOf(IllegalStateException.class);
    flags.refresh();
    flags.healthCheck();
    assertThat(flags.enabled(Context.of(new ClientId("acme")), FLAG_LOCATING)).isTrue();

    fail.set(true);
    assertThatThrownBy(flags::refresh).isInstanceOf(IllegalStateException.class);
    // Stale snapshot continues serving true.
    assertThat(flags.enabled(Context.of(new ClientId("acme")), FLAG_LOCATING)).isTrue();

    now.set(now.get().plus(Duration.ofMinutes(6)));
    assertThatThrownBy(flags::healthCheck).isInstanceOf(IllegalStateException.class);
  }
}
