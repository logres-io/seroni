package io.logres.seroni.core;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import java.io.PrintStream;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * A launch that fails with an Error (a NoClassDefFoundError out of a sync, say) must still close the
 * services it built. An HTTP client's event loops are non-daemon threads: left running, they keep the
 * JVM alive after main has died. The service here holds such a thread.
 */
class FailedLaunchTest {

  @TempDir Path dir;

  /** A service owning a non-daemon thread, as the Vert.x client does; closing it ends the thread. */
  static final class EventLoop implements AutoCloseable {
    private final CountDownLatch stop = new CountDownLatch(1);
    private final Thread thread;

    EventLoop() {
      thread =
          new Thread(
              () -> {
                try {
                  stop.await();
                } catch (InterruptedException e) {
                  Thread.currentThread().interrupt();
                }
              },
              "test-event-loop");
      thread.setDaemon(false);
      thread.start();
    }

    boolean running() {
      return thread.isAlive();
    }

    @Override
    public void close() throws InterruptedException {
      stop.countDown();
      thread.join(5_000);
    }
  }

  private static final class Holder {
    volatile EventLoop loop;
  }

  private final Holder holder = new Holder();

  private App createApp() {
    return App.create("failed-launch", AppOptions.builder().configDirectory(dir).environment(Map.of()).build());
  }

  private interface Body {
    int run();
  }

  private static Boot.BootCommand bootCommand(String name, Body body) {
    return new Boot.BootCommand() {
      @Override
      public String name() {
        return name;
      }

      @Override
      public int run(List<String> args, PrintStream out) {
        return body.run();
      }
    };
  }

  @Test
  void aCommandThatThrowsAnErrorExitsWithOneAndClosesTheServices() {
    App app = createApp();
    App.LaunchResult<?> result =
        app.launchAction(
            new String[] {"sync"},
            b -> {
              holder.loop = b.onClose("loop", new EventLoop());
              b.command(
                  bootCommand(
                      "sync",
                      () -> {
                        throw new NoClassDefFoundError("io/example/Missing");
                      }));
            });

    assertThat(result).isEqualTo(new App.LaunchResult.Ran<>(1));
    assertThat(holder.loop.running()).isFalse();
  }

  @Test
  void aDeclarationCommandThatThrowsAnErrorExitsWithOne() {
    App app = createApp();
    app.module("m")
        .declarationCommand(
            new DeclarationCommand() {
              @Override
              public String name() {
                return "decl";
              }

              @Override
              public int run(Declarations declarations, List<String> args, PrintStream out) {
                throw new NoClassDefFoundError("io/example/Missing");
              }
            });

    assertThat(app.launchAction(new String[] {"decl"}, b -> {})).isEqualTo(new App.LaunchResult.Ran<>(1));
  }

  @Test
  void anErrorOutOfBuildClosesRegisteredResourcesAndPropagates() {
    App app = createApp();
    Throwable t =
        catchThrowable(
            () ->
                app.launchAction(
                    new String[0],
                    b -> {
                      holder.loop = b.onClose("loop", new EventLoop());
                      throw new NoClassDefFoundError("io/example/Missing");
                    }));

    assertThat(t).isInstanceOf(NoClassDefFoundError.class);
    assertThat(holder.loop.running()).isFalse();
  }

  @Test
  void anErrorOutOfStartedClosesTheServicesAndPropagates() {
    App app = createApp();
    Throwable t =
        catchThrowable(
            () ->
                app.startAction(
                    b -> {
                      holder.loop = b.onClose("loop", new EventLoop());
                      b.onStarted(
                          "m",
                          () -> {
                            throw new NoClassDefFoundError("io/example/Missing");
                          });
                    }));

    assertThat(t).isInstanceOf(NoClassDefFoundError.class);
    assertThat(holder.loop.running()).isFalse();
  }

  @Test
  void anErrorOutOfServeClosesTheServicesAndPropagates() {
    App app = createApp();
    Throwable t =
        catchThrowable(
            () ->
                app.startAction(
                    b -> {
                      holder.loop = b.onClose("loop", new EventLoop());
                      b.onServe(
                          "m",
                          () -> {
                            throw new NoClassDefFoundError("io/example/Missing");
                          });
                    }));

    assertThat(t).isInstanceOf(NoClassDefFoundError.class);
    assertThat(holder.loop.running()).isFalse();
  }

  @Test
  void aBuildThatReportsAProblemClosesWhatItBuiltOnce() {
    AtomicInteger closed = new AtomicInteger();
    Throwable thrown =
        catchThrowable(
            () ->
                createApp()
                    .start(
                        boot -> {
                          boot.onShutdown("pool", closed::incrementAndGet);
                          boot.problem("orders", null, "bad");
                          return "services";
                        }));
    assertThat(thrown).isInstanceOf(StartupException.class).hasMessageContaining("bad");
    assertThat(closed).hasValue(1);
  }
}
