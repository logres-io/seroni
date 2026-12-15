package io.logres.seroni.metering;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.Unavailability;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.metrics.MetricsSnapshot;
import io.logres.seroni.usecase.AggregateId;
import io.logres.seroni.usecase.Authorize;
import io.logres.seroni.usecase.ConflictPolicy;
import io.logres.seroni.usecase.Decision;
import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.EventMetadata;
import io.logres.seroni.usecase.EventType;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.Plan;
import io.logres.seroni.usecase.UseCase;
import io.logres.seroni.usecase.UseCaseResult;
import io.logres.seroni.usecase.UseCases;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BiFunction;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;

/** One application with the metering module over a PostgreSQL of the test class's. */
final class Rig implements AutoCloseable {

  static final Instant NOW = Instant.parse("2026-12-04T10:15:30.120Z");
  static final Instant MONTH_END = Instant.parse("2027-01-01T00:00:00Z");

  static final Meter DISPATCHED =
      new Meter("orders:fulfilment:shipment:dispatched", "count", "Shipments dispatched", "One per shipment handed to a carrier.");
  static final Meter RENDERED = new Meter("orders:documents:document:pages-rendered", "pages", "Pages rendered", "");

  static final EventType SHIPMENT_DISPATCHED = new EventType("orders", "fulfilment", "shipment", "dispatched");

  record ShipmentId(String value) implements AggregateId {}

  record Dispatched(EventMetadata metadata, String shipmentId) implements DomainEvent {}

  record Spec(List<Meter> meters, @Nullable MeteringPlatform platform) {}

  record Services(
      Database db,
      Meters meters,
      UseCases useCases,
      Events events,
      Unavailability unavailability) {}

  final AtomicReference<Instant> now;
  final Running<Services> app;
  final Meters meters;
  final DataSource dataSource;
  final UseCases useCases;
  final Events events;
  final Unavailability unavailability;
  final Context cx = Context.of(new ClientId("acme")).withPrincipal(new PrincipalId("usr_1"));

  Rig(Running<Services> app, AtomicReference<Instant> now) {
    Services s = app.services();
    this.app = app;
    this.now = now;
    this.meters = s.meters();
    this.dataSource = s.db().dataSource();
    this.useCases = s.useCases();
    this.events = s.events();
    this.unavailability = s.unavailability();
  }

  /** Starts an application; the meters built from {@code spec}. */
  static Rig start(PostgresFixture pg, Path dir, Map<String, String> env, Spec spec) throws IOException {
    AtomicReference<Instant> now = new AtomicReference<>(NOW);
    return start(pg, dir, env, spec, now);
  }

  static Rig start(PostgresFixture pg, Path dir, Map<String, String> env, Spec spec, AtomicReference<Instant> now)
      throws IOException {
    return new Rig(boot(pg, dir, env, spec, () -> now.get()), now);
  }

  static Running<Services> boot(
      PostgresFixture pg, Path dir, Map<String, String> env, Spec spec, InstantSource clock)
      throws IOException {
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(pg.jdbcUrl(), pg.username(), pg.password()));
    Map<String, String> all = new HashMap<>(Map.of("APP_ENV", "test"));
    all.putAll(env);
    App fw =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(all)
                .instantSource(clock)
                .build());
    Databases.declare(fw);
    UseCases.declare(fw);
    Meters.Declared md = Meters.declare(fw, spec.meters());
    return fw.start(
        b -> {
          Database db = Databases.build(b).defaultInstance();
          UseCases useCases = UseCases.build(b, db);
          Events events = Events.create(b);
          Meters meters = Meters.builder(b, md, db).platform(spec.platform()).build();
          return new Services(db, meters, useCases, events, b.unavailability());
        });
  }

  static Spec module(MeteringTestPlatform platform) {
    return new Spec(List.of(DISPATCHED, RENDERED), platform);
  }

  Dispatched dispatched(Context c, String id) {
    return new Dispatched(events.metadata(c, SHIPMENT_DISPATCHED, new ShipmentId(id)), id);
  }

  /** Runs a use case whose plan {@code plan} makes from the context and the shipment id. */
  UseCaseResult<Dispatched> run(Context c, String id, BiFunction<Context, String, Decision<Dispatched>> plan) {
    UseCase<String, Dispatched> uc =
        UseCase.named("dispatch-shipment", String.class, Dispatched.class)
            .authorize(Authorize.PUBLIC)
            .conflict(ConflictPolicy.retry(3, Duration.ofMillis(1)))
            .execute(plan::apply);
    return useCases.run(uc, c, id);
  }

  /** Records {@code quantity} on {@code meter} for shipment {@code id}, with the reference {@code ref-{id}}. */
  UseCaseResult<Dispatched> record(Meter meter, String id, long quantity) {
    return run(cx, id, (c, s) -> Plan.emit(dispatched(c, s)).andStep(meters.record(c, meter, quantity, "ref-" + s)));
  }

  /** The value of one series of the application's metrics; 0 when there is none. */
  double metric(String name, String... labels) {
    MetricsSnapshot snapshot = app.metrics().snapshot();
    for (MetricsSnapshot.Family f : snapshot.families()) {
      if (!f.name().equals(name)) {
        continue;
      }
      for (MetricsSnapshot.Sample s : f.samples()) {
        if (s.labelValues().equals(List.of(labels))) {
          return s.value();
        }
      }
    }
    return 0;
  }

  @Override
  public void close() {
    app.close();
  }
}
