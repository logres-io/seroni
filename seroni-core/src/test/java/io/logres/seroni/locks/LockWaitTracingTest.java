package io.logres.seroni.locks;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Origin;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.SpanData;
import io.logres.seroni.trace.Status;
import io.logres.seroni.trace.Tracer;
import java.time.Duration;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.OptionalLong;
import org.junit.jupiter.api.Test;

/**
 * An acquire that waits is a span; one that gets the key at once makes none (tracing contract,
 * section 6.1): the port of {@code go/locks/tracing_test.go}.
 */
class LockWaitTracingTest {

  private final List<SpanData> spans = Collections.synchronizedList(new ArrayList<>());
  private final Tracer tracer = Tracer.builder(InstantSource.system()).ratio(1).sink(spans::addAll).build();

  private static LockStore memory() {
    return new LockStore(new MemoryLockDriver(System::nanoTime), System::nanoTime);
  }

  private List<SpanData> named(String name) {
    return spans.stream().filter(s -> s.name().equals(name)).toList();
  }

  @Test
  void onlyAnAcquireThatWaitsIsASpan() throws Exception {
    LockStore store = memory();
    LockKey key = LockKey.client(new ClientId("acme"), "invoice-run");
    Span root = tracer.root(Kind.INTERNAL, "loop invoices", Origin.none());
    root.run(
        () -> {
          // free: taken at once
          assertThat(store.acquire(key, Duration.ofMinutes(1), Duration.ofSeconds(1))).isInstanceOf(AcquireResult.Acquired.class);
          // held: waits, then gives up
          assertThat(store.acquire(key, Duration.ofMinutes(1), Duration.ofMillis(30))).isInstanceOf(AcquireResult.Busy.class);
          // held, and no wait is allowed: refused at once, without a span
          assertThat(store.acquire(key, Duration.ofMinutes(1), Duration.ZERO)).isInstanceOf(AcquireResult.Busy.class);
        });
    root.end();
    List<SpanData> waits = named("lock client");
    assertThat(waits).as("one span, for the acquire that waited").hasSize(1);
    assertThat(spans).hasSize(2);
    SpanData wait = waits.get(0);
    assertThat(wait.kind()).isEqualTo(Kind.INTERNAL);
    assertThat(wait.attrs()).contains(Attr.string("fw.lock.key", "invoice-run"), Attr.bool("fw.lock.acquired", false));
    assertThat(wait.status()).isEqualTo(Status.UNSET);
    assertThat(Duration.between(wait.start(), wait.end())).isGreaterThanOrEqualTo(Duration.ofMillis(20));
    assertThat(wait.toString()).as("the client's id is not on the span").doesNotContain("acme");
  }

  @Test
  void aWaitThatGetsTheKeySaysSoAndAServiceKeyIsNamedForItsScope() throws Exception {
    LockStore store = memory();
    LockKey key = LockKey.service("nightly");
    Lease held = ((AcquireResult.Acquired) store.tryAcquire(key, Duration.ofMillis(150))).lease();
    assertThat(held).isNotNull();
    Span root = tracer.root(Kind.INTERNAL, "loop nightly", Origin.none());
    root.run(
        () ->
            assertThat(store.acquire(key, Duration.ofMinutes(1), Duration.ofSeconds(5)))
                .as("the first lease runs out while the second acquire waits")
                .isInstanceOf(AcquireResult.Acquired.class));
    root.end();
    List<SpanData> waits = named("lock service");
    assertThat(waits).hasSize(1);
    assertThat(waits.get(0).attrs()).contains(Attr.string("fw.lock.key", "nightly"), Attr.bool("fw.lock.acquired", true));
  }

  @Test
  void aStoreThatFailsWhileAnAcquireWaitsIsAnErrorInFixedWords() {
    int[] calls = {0};
    LockDriver failing =
        new LockDriver() {
          @Override
          public OptionalLong tryAcquire(String key, String ownerToken, long leaseMillis) {
            if (++calls[0] == 1) {
              return OptionalLong.empty(); // held: the acquire starts to wait
            }
            throw new LockStoreUnavailableException("redis at 10.1.2.3 is gone", null);
          }

          @Override
          public boolean refresh(String key, String ownerToken, long fencingToken, long leaseMillis) {
            return false;
          }

          @Override
          public boolean release(String key, String ownerToken, long fencingToken) {
            return false;
          }
        };
    LockStore store = new LockStore(failing, System::nanoTime);
    Span root = tracer.root(Kind.INTERNAL, "loop invoices", Origin.none());
    assertThatThrownBy(
            () ->
                root.call(
                    () ->
                        store.acquire(
                            LockKey.service("nightly"),
                            Duration.ofMinutes(1),
                            Duration.ofSeconds(5))))
        .isInstanceOf(LockStoreUnavailableException.class);
    root.end();
    SpanData wait = named("lock service").get(0);
    assertThat(wait.status()).isEqualTo(Status.ERROR);
    assertThat(wait.message()).isEqualTo("the lock store failed");
    assertThat(wait.toString()).doesNotContain("10.1.2.3");
  }

  @Test
  void outsideATraceAnAcquireWaitsAsBefore() throws Exception {
    LockStore store = memory();
    LockKey key = LockKey.service("nightly");
    assertThat(store.tryAcquire(key, Duration.ofMinutes(1))).isInstanceOf(AcquireResult.Acquired.class);
    assertThat(store.acquire(key, Duration.ofMinutes(1), Duration.ofMillis(20))).isInstanceOf(AcquireResult.Busy.class);
    assertThat(spans).isEmpty();
  }
}
