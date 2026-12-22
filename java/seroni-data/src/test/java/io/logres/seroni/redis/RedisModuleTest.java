package io.logres.seroni.redis;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;
import static org.assertj.core.api.Assertions.assertThatIllegalStateException;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.HealthResult;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import java.io.IOException;
import java.nio.file.Files;
import java.net.ServerSocket;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class RedisModuleTest {

  static RedisFixture plain;
  static RedisFixture secured;

  @TempDir Path dir;

  @BeforeAll
  static void start() {
    plain = RedisFixture.start();
    secured = RedisFixture.start("redis-server", "--requirepass", "s3cret-pw");
  }

  @AfterAll
  static void stop() {
    plain.close();
    secured.close();
  }

  /** The instances the application names in code; the first is the default. */
  private String[] names = {"main"};

  private void names(String... instances) {
    this.names = instances;
  }

  /** Writes {@code .env}. */
  private void env(String text) throws IOException {
    Files.writeString(dir.resolve(".env"), text);
  }

  /** Writes {@code .env.local}, where a secret goes. */
  private void local(String text) throws IOException {
    Files.writeString(dir.resolve(".env.local"), text);
  }

  private Running<RedisConnections> start(Map<String, String> env) {
    App app =
        App.create("app", AppOptions.builder().configDirectory(dir).environment(env).build());
    RedisConnections.declare(app, names);
    return app.start(RedisConnections::build);
  }

  private StartupException failure(Map<String, String> env) {
    Throwable t = catchThrowable(() -> start(env).close());
    assertThat(t).isInstanceOf(StartupException.class);
    return (StartupException) t;
  }

  @Test
  void startsPingsAndExposesAWorkingClient() throws IOException {
    names("default");
    env("REDIS_INSTANCES_DEFAULT_URL=" + plain.url() + "\nREDIS_INSTANCES_DEFAULT_TIMEOUT=2s\n");
    try (Running<RedisConnections> app = start(Map.of())) {
      RedisConnection c = app.services().defaultInstance();
      assertThat(c.name()).isEqualTo("default");
      c.client().set("k", "v");
      assertThat(c.client().get("k")).isEqualTo("v");
      assertThat(app.health().check().results()).containsEntry("redis:default", new HealthResult.Up());
    }
  }

  @Test
  void aSingleInstanceIsTheDefault() throws IOException {
    names("only");
    env("REDIS_INSTANCES_ONLY_URL=" + plain.url() + "\n");
    try (Running<RedisConnections> app = start(Map.of())) {
      assertThat(app.services().defaultInstance().name()).isEqualTo("only");
    }
  }

  @Test
  void databaseNumberComesFromTheUrlPath() throws IOException {
    names("a", "b");
    env(
        "REDIS_INSTANCES_A_URL=redis://%s:%d/1\nREDIS_INSTANCES_B_URL=redis://%s:%d/2\n"
            .formatted(plain.host(), plain.port(), plain.host(), plain.port()));
    try (Running<RedisConnections> app = start(Map.of())) {
      RedisConnections r = app.services();
      r.get("a").client().set("only-in-1", "x");
      assertThat(r.get("b").client().get("only-in-1")).isNull();
      assertThat(r.get("a").client().get("only-in-1")).isEqualTo("x");
    }
  }

  @Test
  void passwordInTheUrlWorks() throws IOException {
    names("s");
    env("REDIS_INSTANCES_S_URL=redis://:s3cret-pw@%s:%d/0\n".formatted(secured.host(), secured.port()));
    try (Running<RedisConnections> app = start(Map.of())) {
      assertThat(app.services().defaultInstance().client().ping()).isEqualTo("PONG");
    }
  }

  @Test
  void passwordKeyIsASecretAndWinsOverTheUrl() throws IOException {
    names("s");
    env("REDIS_INSTANCES_S_URL=redis://:wrong@%s:%d/0\n".formatted(secured.host(), secured.port()));
    local("REDIS_INSTANCES_S_PASSWORD=s3cret-pw\n");
    try (Running<RedisConnections> app = start(Map.of())) {
      assertThat(app.services().defaultInstance().client().ping()).isEqualTo("PONG");
    }
  }

  @Test
  void passwordCanComeFromTheEnvironment() throws IOException {
    names("s");
    env("REDIS_INSTANCES_S_URL=%s\n".formatted(secured.url()));
    try (Running<RedisConnections> app = start(Map.of("REDIS_INSTANCES_S_PASSWORD", "s3cret-pw"))) {
      assertThat(app.services().defaultInstance().client().ping()).isEqualTo("PONG");
    }
  }

  @Test
  void aWrongPasswordFailsStartUpNamingTheInstanceWithoutRepeatingIt() throws IOException {
    names("s");
    env("REDIS_INSTANCES_S_URL=%s\n".formatted(secured.url()));
    local("REDIS_INSTANCES_S_PASSWORD=not-the-password-123\n");
    StartupException e = failure(Map.of());
    assertThat(e.getMessage()).contains("module 'redis'").contains("redis.instances.s").contains("'s'");
    assertThat(e.getMessage()).doesNotContain("not-the-password-123");
  }

  @Test
  void anUnreachableServerFailsStartUpNamingTheInstance() throws IOException {
    names("gone");
    env("REDIS_INSTANCES_GONE_URL=redis://127.0.0.1:1/0\nREDIS_INSTANCES_GONE_TIMEOUT=500ms\n");
    assertThat(failure(Map.of()).getMessage()).contains("cannot reach redis instance 'gone'");
  }

  @Test
  void badUrlsAreReported() throws IOException {
    names("a", "b", "c", "d");
    env(
        """
        REDIS_INSTANCES_A_URL=http://localhost:6379
        REDIS_INSTANCES_B_URL=redis://localhost:6379/abc
        REDIS_INSTANCES_C_URL=redis:///0
        REDIS_INSTANCES_D_URL=redis://:pw@exa mple
        """);
    StartupException e = failure(Map.of());
    assertThat(e.problems()).hasSize(4);
    assertThat(e.getMessage())
        .contains("must start with redis://")
        .contains("database number")
        .contains("no host")
        .contains("not a valid URI")
        .doesNotContain("pw");
  }

  @Test
  void aMisspeltNameAndAMissingUrlAreReported() throws IOException {
    names("a", "b");
    env("REDIS_INSTANCES_A_TIMEOUT=1s\nREDIS_INSTANCES_B_URL=" + plain.url() + "\nREDIS_INSTANCES_B_TMEOUT=1s\n");
    StartupException e = failure(Map.of());
    assertThat(e.getMessage())
        .contains("redis.instances.a.url")
        .contains("REDIS_INSTANCES_A_URL")
        .contains("REDIS_INSTANCES_B_TMEOUT: unknown setting");
  }

  @Test
  void theInstanceNamedByDefaultIsMainAndItsUrlIsRequired() {
    StartupException e = failure(Map.of());
    assertThat(e.problems()).singleElement().satisfies(p -> {
      assertThat(p.key()).isEqualTo("redis.instances.main.url");
      assertThat(p.message()).contains("missing required setting").contains("REDIS_INSTANCES_MAIN_URL");
    });
  }

  @Test
  void aBadInstanceNameIsRefusedWhenDeclared() {
    assertThatIllegalArgumentException().isThrownBy(() -> RedisConnections.declare(App.create("app"), "Bad Name"));
    assertThatIllegalArgumentException().isThrownBy(() -> RedisConnections.declare(App.create("app"), "a", "a"));
  }

  @Test
  void anUnknownInstanceIsRefusedWhenAsked() throws IOException {
    names("a");
    env("REDIS_INSTANCES_A_URL=" + plain.url() + "\n");
    try (Running<RedisConnections> app = start(Map.of())) {
      assertThatIllegalArgumentException().isThrownBy(() -> app.services().get("x"));
      assertThat(app.services().names()).containsExactly("a");
    }
  }

  @Test
  void closingTheApplicationClosesThePool() throws IOException {
    names("a");
    env("REDIS_INSTANCES_A_URL=" + plain.url() + "\n");
    Running<RedisConnections> app = start(Map.of());
    RedisConnection c = app.services().defaultInstance();
    app.close();
    assertThat(catchThrowable(c::ping)).isNotNull();
  }

  // ---- an instance is a connection: configuration (config-and-code contract, section 3.3) ------

  private static Duration timeToFail(Runnable start) {
    long t0 = System.nanoTime();
    start.run();
    return Duration.ofNanos(System.nanoTime() - t0);
  }

  @Test
  void theTimeoutBoundsAServerThatNeverAnswersAndDefaultsToTwoSeconds() throws IOException {
    // A socket that accepts connections (in the backlog) and never answers: PING waits the timeout.
    try (ServerSocket silent = new ServerSocket(0)) {
      names("mute");
      env("REDIS_INSTANCES_MUTE_URL=redis://127.0.0.1:" + silent.getLocalPort() + "/0\n");
      Duration configured =
          timeToFail(() -> assertThat(failure(Map.of("REDIS_INSTANCES_MUTE_TIMEOUT", "300ms")).getMessage())
              .contains("cannot reach redis instance 'mute'"));
      assertThat(configured).isLessThan(Duration.ofMillis(1500));
      Duration oneSecond = timeToFail(() -> failure(Map.of("REDIS_INSTANCES_MUTE_TIMEOUT", "1s")));
      Duration byDefault = timeToFail(() -> failure(Map.of()));
      // the default (2s) waits clearly longer than an explicit 1s
      assertThat(byDefault).isGreaterThan(oneSecond.plusMillis(500)).isLessThan(Duration.ofSeconds(15));
    }
  }

  @Test
  void poolMaxBoundsConcurrentConnectionsPerInstance() throws Exception {
    names("a", "b");
    env(
        "REDIS_INSTANCES_A_URL=%s\nREDIS_INSTANCES_A_TIMEOUT=300ms\nREDIS_INSTANCES_A_POOL_MAX=1\nREDIS_INSTANCES_B_URL=%s\nREDIS_INSTANCES_B_POOL_MAX=2\n"
            .formatted(plain.url(), plain.url()));
    try (Running<RedisConnections> app = start(Map.of())) {
      for (String name : new String[] {"a", "b"}) {
        RedisConnection c = app.services().get(name);
        CompletableFuture<Object> holder =
            CompletableFuture.supplyAsync(() -> c.client().blpop(2, "nothing-" + name));
        Thread.sleep(300); // the holder has the connection
        Throwable second = catchThrowable(() -> c.client().ping());
        if (name.equals("a")) {
          assertThat(second).as("a pool of one is exhausted").isNotNull();
        } else {
          assertThat(second).as("a pool of two has room").isNull();
        }
        holder.get(5, TimeUnit.SECONDS);
      }
    }
  }

  @Test
  void theRangesAreCheckedAtStartUp() throws IOException {
    names("a");
    env("REDIS_INSTANCES_A_URL=" + plain.url() + "\n");
    start(Map.of("REDIS_INSTANCES_A_TIMEOUT", "5m", "REDIS_INSTANCES_A_POOL_MAX", "1")).close();
    assertInRange(Map.of("REDIS_INSTANCES_A_TIMEOUT", "1ms", "REDIS_INSTANCES_A_POOL_MAX", "1000"));
    assertOutOfRange("REDIS_INSTANCES_A_TIMEOUT", "0s", "redis.instances.a.timeout", "more than 0 and at most 5m");
    assertOutOfRange("REDIS_INSTANCES_A_TIMEOUT", "300001ms", "redis.instances.a.timeout", "more than 0 and at most 5m");
    assertOutOfRange("REDIS_INSTANCES_A_POOL_MAX", "0", "redis.instances.a.pool.max", "1 to 1000");
    assertOutOfRange("REDIS_INSTANCES_A_POOL_MAX", "1001", "redis.instances.a.pool.max", "1 to 1000");
  }

  /**
   * The settings are accepted. With a timeout as short as the range allows, the ping that start-up
   * makes can itself time out on a busy machine: that is a failure to reach the server, reported
   * for the instance, and not a refusal of the value, which is what this checks.
   */
  private void assertInRange(Map<String, String> env) {
    Throwable t = catchThrowable(() -> start(env).close());
    if (t == null) {
      return;
    }
    assertThat(t).isInstanceOf(StartupException.class);
    assertThat(((StartupException) t).problems()).singleElement().satisfies(p -> {
      assertThat(p.key()).isEqualTo("redis.instances.a");
      assertThat(p.message()).contains("cannot reach redis instance 'a'");
    });
  }

  private void assertOutOfRange(String variable, String value, String key, String message) {
    StartupException e = failure(Map.of(variable, value));
    assertThat(e.problems()).singleElement().satisfies(p -> {
      assertThat(p.module()).isEqualTo("redis");
      assertThat(p.key()).isEqualTo(key);
      assertThat(p.source()).isEqualTo("environment variable " + variable);
      assertThat(p.message()).contains(message);
    });
  }

  @Test
  void aDriverKeyFailsStartUp() throws IOException {
    names("a");
    env("REDIS_INSTANCES_A_URL=" + plain.url() + "\nREDIS_INSTANCES_A_DRIVER=redis\n");
    assertThat(failure(Map.of()).problems())
        .singleElement()
        .satisfies(p -> {
          assertThat(p.message()).startsWith("line 2: REDIS_INSTANCES_A_DRIVER: moved to code: nothing: one Redis driver");
        });
  }
}
