package io.logres.seroni.secrets;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.config.Secret;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.App;
import io.logres.seroni.core.LogCapture;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Function;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** Writing a secret (secrets contract section 4, "Writing a secret"): the optional capability of a store. */
class SecretWriteTest {

  static final String VALUE = "s3cr3t-Value-42";
  static final SecretRef KEY = SecretRef.of("data-key");

  @TempDir Path dir;

  final ClientId acme = new ClientId("acme");
  final ClientId globex = new ClientId("globex");

  private Running<SecretResolver> start(Function<Boot, SecretResolver> build, Map<String, String> env) {
    App app =
        App.create("secret-write", AppOptions.builder().configDirectory(dir).environment(env).build());
    SecretResolver.declare(app);
    return app.start(build::apply);
  }

  private Running<SecretResolver> start(Function<Boot, SecretResolver> build) {
    return start(build, Map.of("APP_ENV", "test"));
  }

  @Test
  void aMemoryStoreIsWrittenThroughTheResolver() {
    MemorySecretStore store = new MemorySecretStore();
    try (LogCapture logs = LogCapture.start();
        Running<SecretResolver> running =
            start(b -> SecretResolver.builder(b).store("keys", SecretStores.memory(store)).build())) {
      SecretResolver r = running.services();
      assertThat(r.writable(KEY)).isTrue();
      assertThat(r.resolve(acme, KEY)).isInstanceOf(SecretResult.NotFound.class);

      r.put(acme, KEY, Secret.of(VALUE));

      assertThat(r.require(acme, KEY).reveal()).isEqualTo(VALUE);
      // the client comes from the caller: another client has nothing
      assertThat(r.resolve(globex, KEY)).isInstanceOf(SecretResult.NotFound.class);
      assertThat(store.lookup(acme, "data-key")).map(Secret::reveal).contains(VALUE);
      assertThat(logs.text()).doesNotContain(VALUE);
    }
  }

  @Test
  void putRefusesWhatCannotBeStored() {
    MemorySecretStore store = new MemorySecretStore();
    try (Running<SecretResolver> running =
        start(
            b ->
                SecretResolver.builder(b)
                    .store("keys", SecretStores.memory(store))
                    .store("env", SecretStores.env("CLIENT_SECRET_"))
                    .defaultStore("keys")
                    .build(),
            Map.of("APP_ENV", "test", "CLIENT_SECRET_ACME__DATA_KEY", VALUE))) {
      SecretResolver r = running.services();
      // the env store cannot be written to, through its cache or not
      SecretRef env = SecretRef.parse("env:data-key");
      assertThat(r.writable(env)).isFalse();
      assertThatThrownBy(() -> r.put(acme, env, Secret.of("other")))
          .isInstanceOf(SecretReadOnlyException.class)
          .hasMessageContaining("'env'");
      assertThat(r.require(acme, env).reveal()).isEqualTo(VALUE);

      assertThatIllegalArgumentException().isThrownBy(() -> r.put(acme, KEY, Secret.of("")));
      SecretRef nowhere = SecretRef.parse("nowhere:data-key");
      assertThatIllegalArgumentException().isThrownBy(() -> r.put(acme, nowhere, Secret.of(VALUE)));
      assertThatIllegalArgumentException().isThrownBy(() -> r.writable(nowhere));
      assertThat(store.lookup(acme, "data-key")).isEmpty();
    }
  }

  @Test
  void putDropsTheCachedValueOfThisProcessOnly() {
    MemorySecretStore store = new MemorySecretStore();
    AtomicLong nanos = new AtomicLong();
    SecretStores.MemoryStore cached = SecretStores.memory(store).withCache(CachePolicy.defaults());
    AppOptions opts =
        AppOptions.builder()
            .configDirectory(dir)
            .environment(Map.of("APP_ENV", "test"))
            .monotonicClock(nanos::get)
            .build();
    App hereApp = App.create("here", opts);
    SecretResolver.declare(hereApp);
    App thereApp = App.create("there", opts);
    SecretResolver.declare(thereApp);
    try (Running<SecretResolver> here =
            hereApp.start(b -> SecretResolver.builder(b).store("keys", cached).build());
        Running<SecretResolver> there =
            thereApp.start(b -> SecretResolver.builder(b).store("keys", cached).build())) {
      SecretResolver h = here.services();
      SecretResolver t = there.services();
      store.set(acme, "data-key", "first");
      assertThat(h.require(acme, KEY).reveal()).isEqualTo("first");
      assertThat(t.require(acme, KEY).reveal()).isEqualTo("first");

      h.put(acme, KEY, Secret.of("second"));

      assertThat(h.require(acme, KEY).reveal()).as("the writer still serves the old value").isEqualTo("second");
      // the other replica keeps its cached value until the cache lets go of it
      assertThat(t.require(acme, KEY).reveal()).isEqualTo("first");
      nanos.addAndGet(Duration.ofMinutes(5).plusSeconds(1).toNanos());
      assertThat(t.require(acme, KEY).reveal()).isEqualTo("second");
    }
  }

  @Test
  void theMemoryStoreIsForLocalAndTestOnly() {
    Function<Boot, SecretResolver> build =
        b -> SecretResolver.builder(b).store("keys", SecretStores.memory(new MemorySecretStore())).build();
    assertThatThrownBy(() -> start(build, Map.of("APP_ENV", "production")))
        .isInstanceOf(StartupException.class)
        .hasMessageContaining("for tests and local development");
    try (Running<SecretResolver> running = start(build, Map.of("APP_ENV", "local"))) {
      assertThat(running.services().writable(KEY)).isTrue();
    }
    // delete, and a store used directly
    MemorySecretStore store = new MemorySecretStore();
    store.set(acme, "data-key", VALUE);
    store.delete(acme, "data-key");
    assertThat(store.find(acme, "data-key")).isInstanceOf(SecretResult.NotFound.class);
    assertThatIllegalArgumentException().isThrownBy(() -> store.put(acme, "Not A Name", Secret.of(VALUE)));
    assertThat(store.toString()).isEqualTo("MemorySecretStore");
  }
}
