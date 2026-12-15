package io.logres.seroni.locks;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;

import java.time.Duration;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;

/** The memory driver against the shared contract suite, plus its own clock behaviour. */
class MemoryLockStoreTest extends LockStoreContract {

  private final AdjustableClock clock = new AdjustableClock();
  private MemoryLockDriver driver;

  @Override
  protected LockStore newStore() {
    MemoryLockDriver d = new MemoryLockDriver(clock::nanos);
    if (store == null) {
      driver = d;
    }
    return new LockStore(d, clock);
  }

  @Override
  protected void letTimePass(Duration d) {
    clock.advance(d);
  }

  @Override
  protected void expireNow(LockKey key) {
    driver.expireNow(key.stored());
  }

  @Test
  void expiryFollowsTheInjectedClockExactlyWithoutSleeping() {
    long[] now = {1_000_000_000L};
    MemoryLockDriver d = new MemoryLockDriver(() -> now[0]);
    LockStore s = new LockStore(d, () -> now[0]);
    LockKey key = LockKey.service("clock");
    Lease lease = ((AcquireResult.Acquired) s.tryAcquire(key, Duration.ofSeconds(1))).lease();
    now[0] += 999_999_999L; // one nanosecond before expiry
    assertThat(s.tryAcquire(key, Duration.ofSeconds(1))).isInstanceOf(AcquireResult.Busy.class);
    assertThat(s.refresh(lease, Duration.ofSeconds(1))).isInstanceOf(RefreshResult.Refreshed.class);
    now[0] += 1_000_000_000L; // exactly at the new expiry: expired
    assertThat(s.release(lease)).isInstanceOf(ReleaseResult.NotHeld.class);
    assertThat(s.tryAcquire(key, Duration.ofSeconds(1))).isInstanceOf(AcquireResult.Acquired.class);
  }

  @Test
  void tokensComeFromOneCounterPerStoreInstance() {
    LockStore one = new LockStore(new MemoryLockDriver(System::nanoTime), System::nanoTime);
    LockStore two = new LockStore(new MemoryLockDriver(System::nanoTime), System::nanoTime);
    assertThat(token(one, "a")).isEqualTo(1);
    assertThat(token(one, "b")).isEqualTo(2);
    assertThat(token(two, "a")).isEqualTo(1);
  }

  private static long token(LockStore s, String name) {
    return ((AcquireResult.Acquired) s.tryAcquire(LockKey.service(name), Duration.ofSeconds(5)))
        .lease()
        .fencingToken();
  }

  @Test
  void funnelRandomStartSpreadsAcrossSlots() {
    LockStore s = new LockStore(new MemoryLockDriver(System::nanoTime), System::nanoTime);
    LockKey key = LockKey.service("spread");
    Set<String> seen = new HashSet<>();
    for (int i = 0; i < 200; i++) {
      Lease lease = ((AcquireResult.Acquired) s.tryAcquireFunnel(key, 10, Duration.ofSeconds(1))).lease();
      seen.add(lease.key().stored());
      s.release(lease);
    }
    // a fixed start would always be one slot; 200 draws over 10 leave a vanishing chance of < 5
    assertThat(seen.size()).isGreaterThanOrEqualTo(5);
  }

  @Test
  void manyVirtualThreadsNeverExceedTheSlotsAndReachMoreThanOne() throws Exception {
    LockStore s = new LockStore(new MemoryLockDriver(System::nanoTime), System::nanoTime);
    LockKey key = LockKey.service("cap");
    int slots = 4;
    AtomicInteger inside = new AtomicInteger();
    AtomicInteger peak = new AtomicInteger();
    AtomicInteger completed = new AtomicInteger();
    List<Thread> threads = new ArrayList<>();
    for (int i = 0; i < 40; i++) {
      threads.add(
          Thread.ofVirtual()
              .start(
                  () -> {
                    try {
                      WithLockResult<Integer> r =
                          s.withFunnel(
                              key,
                              slots,
                              Duration.ofSeconds(5),
                              Duration.ofSeconds(30),
                              lease -> {
                                peak.accumulateAndGet(inside.incrementAndGet(), Math::max);
                                Thread.sleep(10);
                                inside.decrementAndGet();
                                return 0;
                              });
                      if (r instanceof WithLockResult.Completed<Integer>) {
                        completed.incrementAndGet();
                      }
                    } catch (InterruptedException e) {
                      Thread.currentThread().interrupt();
                    }
                  }));
    }
    for (Thread t : threads) {
      t.join();
    }
    assertThat(completed).hasValue(40);
    assertThat(peak.get()).isBetween(2, slots);
    assertThat(s.activeRefreshers()).isZero();
  }

  @Test
  void slotKeyAndSlotLimits() {
    LockKey k = LockKey.service("x");
    assertThat(k.funnelSlot(7).stored()).isEqualTo("svc:x:slot:7");
    assertThatIllegalArgumentException().isThrownBy(() -> LockKey.service("a".repeat(194)).funnelSlot(0));
    assertThat(LockKey.service("a".repeat(193)).funnelSlot(0).name()).hasSize(200);
    assertThat(LockStore.MIN_FUNNEL_SLOTS).isEqualTo(1);
    assertThat(LockStore.MAX_FUNNEL_SLOTS).isEqualTo(100);
  }

  @Test
  void withFunnelReportsLostLikeWithLock() throws Exception {
    MemoryLockDriver d = new MemoryLockDriver(System::nanoTime);
    LockStore s = new LockStore(d, System::nanoTime);
    LockKey key = LockKey.service("lost");
    long t0 = System.nanoTime();
    WithLockResult<String> r =
        s.withFunnel(
            key,
            1,
            Duration.ofMillis(300),
            Duration.ZERO,
            lease -> {
              d.expireNow(lease.key().stored());
              Thread.sleep(30_000);
              return "never";
            });
    assertThat(r).isInstanceOf(WithLockResult.Lost.class);
    assertThat((System.nanoTime() - t0) / 1_000_000).isLessThan(5_000);
    assertThat(Thread.currentThread().isInterrupted()).isFalse();
    assertThat(s.activeRefreshers()).isZero();
  }
}
