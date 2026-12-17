package io.logres.seroni.core;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import java.io.PrintStream;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class CommandTest {

  @TempDir Path dir;

  private final List<String> log = Collections.synchronizedList(new ArrayList<>());

  record Greeter(String text) {}

  private interface Body {
    int run(Greeter greeter, List<String> args) throws Exception;
  }

  private Boot.BootCommand bootCommand(String name, Greeter greeter, Body body) {
    return new Boot.BootCommand() {
      @Override
      public String name() {
        return name;
      }

      @Override
      public int run(List<String> args, PrintStream out) throws Exception {
        log.add("run " + name + " " + args);
        return body.run(greeter, args);
      }
    };
  }

  private App createApp() {
    return App.create("cmd-test", AppOptions.builder().configDirectory(dir).environment(Map.of()).build());
  }

  private App.BuildFunction<Greeter> buildWith(String cmdName, Body body) {
    return b -> {
      Greeter greeter = new Greeter("hello");
      b.onStarted("m", () -> log.add("started m"));
      b.onServe("m", () -> log.add("serve m"));
      b.onShutdown("m", () -> log.add("shutdown m"));
      b.command(bootCommand(cmdName, greeter, body));
      return greeter;
    };
  }

  @Test
  void aClaimedCommandRunsWithBuiltServicesBeforeAnyStartedOrServeAndClosesAfterward() {
    App app = createApp();
    App.LaunchResult<Greeter> result =
        app.launch(
            new String[] {"sync", "--dry-run", "x"},
            buildWith(
                "sync",
                (greeter, args) -> {
                  assertThat(greeter.text()).isEqualTo("hello");
                  return 7;
                }));

    assertThat(result).isEqualTo(new App.LaunchResult.Ran<>(7));
    assertThat(log).containsExactly("run sync [--dry-run, x]", "shutdown m");
  }

  @Test
  void serveArgumentStartsNormally() {
    App app = createApp();
    App.LaunchResult<Greeter> result =
        app.launch(new String[] {"serve"}, buildWith("sync", (g, args) -> 0));

    assertThat(result).isInstanceOf(App.LaunchResult.Started.class);
    assertThat(log).containsExactly("started m", "serve m");
    ((App.LaunchResult.Started<Greeter>) result).running().close();
    assertThat(log).contains("shutdown m");
  }

  @Test
  void unknownCommandExitsWithTwoAndClosesResources() {
    App app = createApp();
    App.LaunchResult<Greeter> result =
        app.launch(new String[] {"unknown-cmd"}, buildWith("sync", (g, args) -> 0));

    assertThat(result).isEqualTo(new App.LaunchResult.Ran<>(2));
    assertThat(log).containsExactly("shutdown m");
  }

  @Test
  void noArgumentsStartsNormally() {
    App app = createApp();
    App.LaunchResult<Greeter> result =
        app.launch(new String[0], buildWith("sync", (g, args) -> 0));

    assertThat(result).isInstanceOf(App.LaunchResult.Started.class);
    ((App.LaunchResult.Started<Greeter>) result).running().close();
  }

  @Test
  void aCommandThatThrowsExitsWithOne() {
    App app = createApp();
    App.LaunchResult<Greeter> result =
        app.launch(
            new String[] {"sync"},
            buildWith(
                "sync",
                (g, args) -> {
                  throw new IllegalStateException("boom");
                }));

    assertThat(result).isEqualTo(new App.LaunchResult.Ran<>(1));
    assertThat(log).contains("shutdown m");
  }

  @Test
  void twoModulesClaimingOneNameFailStartUpNamingBoth() {
    App app = createApp();
    app.module("a").command("sync", "first");
    app.module("b").command("sync", "second");
    Throwable t = catchThrowable(() -> app.launchAction(new String[] {"sync"}, b -> {}));

    assertThat(t).isInstanceOf(StartupException.class);
    assertThat(t.getMessage()).contains("module 'a'").contains("sync").contains("already claimed");
    assertThat(((StartupException) t).problems()).extracting(Problem::module).contains("b");
  }

  @Test
  void twoBootCommandsWithTheSameNameFailStartUp() {
    App app = createApp();
    Throwable t =
        catchThrowable(
            () ->
                app.launchAction(
                    new String[] {"sync"},
                    b -> {
                      Greeter g = new Greeter("hello");
                      b.command(bootCommand("sync", g, (x, a) -> 0));
                      b.command(bootCommand("sync", g, (x, a) -> 0));
                    }));

    assertThat(t).isInstanceOf(StartupException.class);
    assertThat(t.getMessage()).contains("sync").contains("claimed twice");
  }

  @Test
  void aBadCommandNameFailsStartUp() {
    App app = createApp();
    app.module("a").command("Sync Now", "bad");
    Throwable t = catchThrowable(() -> app.launchAction(new String[0], b -> {}));

    assertThat(t).isInstanceOf(StartupException.class);
    assertThat(t.getMessage()).contains("command name must match");
  }

  @Test
  void startStillWorksWithoutLaunch() {
    App app = createApp();
    try (Running<Greeter> running = app.start(buildWith("sync", (g, a) -> 0))) {
      assertThat(log).containsExactly("started m", "serve m");
      assertThat(running.services()).isNotNull();
    }
  }
}
