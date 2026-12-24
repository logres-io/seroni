package io.logres.seroni.flags.redis;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.flags.FlagDefinition;
import io.logres.seroni.flags.FlagDefinition.Governance;
import io.logres.seroni.flags.FlagDefinition.Lifecycle;
import io.logres.seroni.flags.FlagDefinition.ValueType;
import io.logres.seroni.flags.FlagException;
import io.logres.seroni.flags.FlagModel.ClientOverrideInput;
import io.logres.seroni.flags.FlagModel.ManagedFlag;
import io.logres.seroni.flags.FlagModel.UpdateFlagInput;
import io.logres.seroni.redis.RedisFixture;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import redis.clients.jedis.RedisClient;

class RedisFlagStoreTest {

  static final Context OPERATOR = Context.of(new ClientId("acme"));
  static final ClientOverrideInput OVERRIDE = new ClientOverrideInput(null, true, true, false, List.of(), false, null);
  static final UpdateFlagInput KILL = new UpdateFlagInput(true, null, false, false, List.of(), false);
  static RedisFixture redis;
  static RedisClient client;

  @BeforeAll
  static void start() {
    redis = RedisFixture.start();
    client = RedisClient.create(redis.host(), redis.port());
  }

  @AfterAll
  static void stop() {
    client.close();
    redis.close();
  }

  private static FlagDefinition flag(String key) {
    return new FlagDefinition(
        key, ValueType.BOOL, List.of(), false, "", "", Lifecycle.RELEASE, Governance.OPERATORS_ONLY, false, null);
  }

  private static RedisFlagStore store(String app) {
    return new RedisFlagStore(client, RedisFlagStores.prefixFor(app), InstantSource.system());
  }

  @Test
  void writersAtTheSameMomentLoseNothing() throws Exception {
    RedisFlagStore store = store("race");
    List<FlagDefinition> code = List.of(flag("orders.archive"));
    store.syncDefinitions(code);
    int writers = 20;
    List<Future<?>> work = new ArrayList<>();
    try (var threads = Executors.newVirtualThreadPerTaskExecutor()) {
      for (int i = 0; i < writers; i++) {
        String clientId = "clt_" + i;
        work.add(threads.submit(() -> store.setClientOverride(OPERATOR, "orders.archive", clientId, OVERRIDE)));
        if (i % 5 == 0) {
          work.add(threads.submit(() -> store.syncDefinitions(code)));
        }
      }
    }
    for (Future<?> f : work) {
      f.get(); // fails the test with the writer's own error
    }
    ManagedFlag kept = store.getFlag("orders.archive");
    assertThat(kept.state().clientOverrides()).hasSize(writers);
    assertThat(kept.version()).isEqualTo(writers + 1L);
  }

  @Test
  void aChangeIsKeptByASyncAndGoneWithTheFlag() {
    RedisFlagStore store = store("life");
    store.syncDefinitions(List.of(flag("orders.a"), flag("orders.b")));
    store.updateFlag(OPERATOR, "orders.a", KILL);
    store.setClientOverride(OPERATOR, "orders.a", "clt_1", OVERRIDE);
    store.deleteClientOverride(OPERATOR, "orders.a", "clt_1");
    store.syncDefinitions(List.of(flag("orders.a")));

    ManagedFlag a = store.getFlag("orders.a");
    assertThat(a.state().killed()).isTrue();
    assertThat(a.state().clientOverrides()).isEmpty();
    assertThat(store.getFlag("orders.b").inCode()).isFalse();
    assertThatThrownBy(() -> store.deleteOrphan(OPERATOR, "orders.a")).isInstanceOf(FlagException.class);
    store.deleteOrphan(OPERATOR, "orders.b");
    assertThat(store.listFlags()).hasSize(1);
    assertThat(store.load(null).orElseThrow().revision()).isEqualTo("6");
  }

  @Test
  void anApplicationDoesNotTouchTheFlagsOfAnother() {
    store("one").syncDefinitions(List.of(flag("one.flag")));
    store("two").syncDefinitions(List.of(flag("two.flag")));
    assertThat(store("one").getFlag("one.flag").inCode()).isTrue();
    assertThat(client.exists("fw:flags:one:flags")).isTrue();
  }
}
