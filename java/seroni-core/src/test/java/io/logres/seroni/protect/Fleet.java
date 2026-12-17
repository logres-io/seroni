package io.logres.seroni.protect;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.config.Secret;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.core.Running;
import io.logres.seroni.locks.LockDriver;
import io.logres.seroni.locks.LockStore;
import io.logres.seroni.locks.LockStoreUnavailableException;
import io.logres.seroni.locks.Locks;
import io.logres.seroni.locks.MemoryLockDriver;
import io.logres.seroni.metrics.MetricsSnapshot;
import io.logres.seroni.secrets.CachePolicy;
import io.logres.seroni.secrets.MemorySecretStore;
import io.logres.seroni.secrets.SecretResolver;
import io.logres.seroni.secrets.SecretResult;
import io.logres.seroni.secrets.SecretStore;
import io.logres.seroni.secrets.SecretStoreException;
import io.logres.seroni.secrets.SecretStores;
import io.logres.seroni.secrets.SecretWriter;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.OptionalLong;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.UnaryOperator;

/**
 * What the replicas of one service share in the tests: the secret store, the lock store and the
 * time. Each replica is an application with secrets, locks and protect capabilities.
 */
final class Fleet implements AutoCloseable {

  /** The protected fields of the tests' application: declared once, as constants. */
  static final ProtectedField IDENTITY_NUMBER = ProtectedField.of("customer.identity-number", String::strip);

  static final ProtectedField EMAIL = ProtectedField.of("customer.email", v -> v.strip().toLowerCase(java.util.Locale.ROOT));
  static final ProtectedField NAME = ProtectedField.of("customer.name");

  static final ClientId ACME = new ClientId("acme");
  static final ClientId GLOBEX = new ClientId("globex");

  /** The secret a client's key ring lies in. */
  static final String KEY_NAME = Protector.DEFAULT_KEY_NAME;

  /** The test keys of conformance/protect: obviously not random, never configured anywhere real. */
  static final String TEST_KEY_1 = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"; // 0x00 to 0x1f

  static final String TEST_KEY_0 = "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8"; // 0x20 to 0x3f
  static final String TEST_KEY_2 = "QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8"; // 0x40 to 0x5f

  static final Instant START = Instant.parse("2026-12-03T10:15:30.250Z");

  final KeyStore keys = new KeyStore();
  final AtomicReference<Instant> now = new AtomicReference<>(START);
  final InstantSource clock = now::get;
  final AtomicLong offset = new AtomicLong();
  final MonotonicClock monotonic = () -> System.nanoTime() + offset.get();
  final FailingLockDriver lockDriver = new FailingLockDriver(new MemoryLockDriver(monotonic::nanos));
  final LockStore locks = new LockStore(lockDriver, monotonic);
  private final Path dir;
  private final List<Running<Protector>> apps = new ArrayList<>();

  Fleet(Path dir) {
    this.dir = dir;
  }

  void advance(Duration by) {
    now.updateAndGet(i -> i.plus(by));
    offset.addAndGet(by.toNanos());
  }

  /** The secret store of the tests: the memory store, counting its calls, failing or refusing on request. */
  static final class KeyStore implements SecretStore, SecretWriter {
    final MemorySecretStore memory = new MemorySecretStore();
    final AtomicLong finds = new AtomicLong();
    final AtomicLong puts = new AtomicLong();
    final AtomicBoolean failFind = new AtomicBoolean();
    final AtomicBoolean failPut = new AtomicBoolean();
    final AtomicBoolean refuse = new AtomicBoolean();

    @Override
    public SecretResult find(ClientId client, String name) {
      finds.incrementAndGet();
      if (failFind.get()) {
        throw new SecretStoreException("secret store 'keys' (test): could not be read", null);
      }
      if (refuse.get()) {
        return new SecretResult.Refused("the platform property is not a secret");
      }
      return memory.find(client, name);
    }

    @Override
    public void put(ClientId client, String name, Secret value) {
      puts.incrementAndGet();
      if (failPut.get()) {
        throw new SecretStoreException("secret store 'keys' (test): could not be written", null);
      }
      memory.put(client, name, value);
    }

    void set(ClientId client, String value) {
      memory.set(client, KEY_NAME, value);
    }

    /** What the store holds for a client, "" for nothing. */
    String ring(ClientId client) {
      return memory.lookup(client, KEY_NAME).map(Secret::reveal).orElse("");
    }

    @Override
    public String toString() {
      return "KeyStore";
    }
  }

  /** The fleet's lock driver: the memory driver, failing on request. */
  static final class FailingLockDriver implements LockDriver {
    final LockDriver inner;
    final AtomicBoolean fail = new AtomicBoolean();

    FailingLockDriver(LockDriver inner) {
      this.inner = inner;
    }

    @Override
    public OptionalLong tryAcquire(String key, String ownerToken, long leaseMillis) {
      if (fail.get()) {
        throw new LockStoreUnavailableException("lock store (test) is down", new IllegalStateException("down"));
      }
      return inner.tryAcquire(key, ownerToken, leaseMillis);
    }

    @Override
    public boolean refresh(String key, String ownerToken, long fencingToken, long leaseMillis) {
      return inner.refresh(key, ownerToken, fencingToken, leaseMillis);
    }

    @Override
    public boolean release(String key, String ownerToken, long fencingToken) {
      return inner.release(key, ownerToken, fencingToken);
    }
  }

  /** How a replica is built; the defaults are a replica over the fleet's stores, without a secret cache. */
  static final class Setup {
    Map<String, String> env = new HashMap<>(Map.of("APP_ENV", "test"));
    List<ProtectedField> fields = List.of(IDENTITY_NUMBER, EMAIL, NAME);
    SecretResolver.BootFactory store;
    CachePolicy cache = CachePolicy.none();
    boolean lock = true;
    UnaryOperator<Protector.Builder> options = b -> b;
    boolean secrets = true;
  }

  Running<Protector> start(Setup s) {
    SecretResolver.BootFactory store =
        s.store != null ? s.store : (name, boot) -> SecretStores.cached(keys, s.cache, boot);
    App app =
        App.create(
            "protect-test",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(s.env)
                .instantSource(clock)
                .monotonicClock(monotonic)
                .build());
    Locks.declare(app);
    SecretResolver.declare(app);
    Protector.declare(app);

    Running<Protector> running =
        app.start(
            b -> {
              Locks builtLocks = Locks.builder().store("main", locks).build();
              SecretResolver resolver =
                  s.secrets
                      ? SecretResolver.builder(b).storeFactory("keys", store).build()
                      : SecretResolver.builder(b).build();
              Protector.Builder pb =
                  Protector.builder(b, resolver).fields(s.fields.toArray(ProtectedField[]::new));
              if (s.lock) {
                pb.locks(builtLocks.defaultInstance());
              }
              return s.options.apply(pb).build();
            });
    apps.add(running);
    return running;
  }

  Replica replica(Setup s) {
    return new Replica(start(s));
  }

  Replica replica() {
    return replica(new Setup());
  }

  @Override
  public void close() {
    apps.forEach(Running::close);
  }

  /** One running application with the protector built. */
  static final class Replica {
    final Running<Protector> running;
    final Protector p;

    Replica(Running<Protector> running) {
      this.running = running;
      this.p = running.services();
    }

    String seal(ClientId client, ProtectedField f, String plaintext) {
      return p.seal(Context.of(client), f, ProtectedValue.of(plaintext));
    }

    /** "opened:&lt;plaintext&gt;" or "erased"; a failure is thrown. */
    String open(ClientId client, ProtectedField f, String sealed) {
      return switch (p.open(Context.of(client), f, sealed)) {
        case Opening.Opened o -> "opened:" + o.value().reveal();
        case Opening.Erased e -> "erased";
      };
    }

    void mustOpen(ClientId client, ProtectedField f, String sealed, String want) {
      assertThat(open(client, f, sealed)).isEqualTo(want);
    }

    /** fw_protect_operations_total{op,outcome}. */
    double count(String op, String outcome) {
      for (MetricsSnapshot.Family fam : running.metrics().snapshot().families()) {
        if (!fam.name().equals("fw_protect_operations_total")) {
          continue;
        }
        for (MetricsSnapshot.Sample s : fam.samples()) {
          if (s.labelValues().equals(List.of(op, outcome))) {
            return s.value();
          }
        }
      }
      return 0;
    }
  }

  /** The kid a sealed text or an index value names. */
  static String kidOf(String text) {
    String[] parts = text.split("\\.", -1);
    return switch (parts.length) {
      case 3 -> parts[1];
      case 2 -> parts[0];
      default -> throw new AssertionError("neither a sealed text nor an index value: " + parts.length + " parts");
    };
  }
}
