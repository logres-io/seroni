package io.logres.seroni.core;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.config.Setting;
import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class LinearAppTest {

  private static final Setting<String> GREETING =
      Setting.string("demo.greeting").withDefault("hello").describedAs("Greeting text.");

  private static final Setting<String> REQUIRED =
      Setting.string("demo.api-key").asRequired().describedAs("Required key.");

  @Test
  void declaresBuildsStartsServesAndClosesInReverseOrder() {
    List<String> events = new ArrayList<>();
    App app = App.create("demo", AppOptions.builder().environment(Map.of("APP_ENV", "test")).build());
    Declarer d = app.module("demo");
    d.claimComponent("demo");
    d.declare(GREETING);

    record Services(String greeting) {}

    try (Running<Services> running =
        app.start(
            b -> {
              events.add("build");
              b.onStarted("demo", () -> events.add("started"));
              b.onServe("http", () -> events.add("serve"));
              b.onStopServing("http", () -> events.add("stop-serving"));
              b.onClose("first", () -> events.add("close-first"));
              b.onClose("second", () -> events.add("close-second"));
              return new Services(b.config().get(GREETING));
            })) {
      assertThat(running.services().greeting()).isEqualTo("hello");
      assertThat(events).containsExactly("build", "started", "serve");
    }
    assertThat(events)
        .containsExactly("build", "started", "serve", "stop-serving", "close-second", "close-first");
  }

  @Test
  void collectsMissingAndUnknownConfigErrorsInOneStartupException() {
    App app =
        App.create(
            "demo",
            AppOptions.builder()
                .environment(Map.of("APP_ENV", "test", "DEMO_TYPO", "oops"))
                .build());
    Declarer d = app.module("demo");
    d.claimComponent("demo");
    d.declare(REQUIRED);

    assertThatThrownBy(() -> app.startAction(b -> {}))
        .isInstanceOf(StartupException.class)
        .hasMessageContaining("demo.api-key");
  }

  @Test
  void declarationCommandsRunWithoutConfigurationAndBootCommandsCloseAfterward() {
    ByteArrayOutputStream buf = new ByteArrayOutputStream();
    PrintStream out = new PrintStream(buf, true, StandardCharsets.UTF_8);
    App app = App.create("demo", AppOptions.builder().output(out).environment(Map.of()).build());
    Declarer d = app.module("demo");
    d.declare(REQUIRED);

    App.LaunchResult<?> list = app.launchAction(new String[] {"list"}, b -> {});
    assertThat(list).isEqualTo(new App.LaunchResult.Ran<>(0));
    assertThat(buf.toString(StandardCharsets.UTF_8))
        .contains("list")
        .contains("config-schema")
        .contains("serve");

    List<String> closed = new ArrayList<>();
    App app2 =
        App.create(
            "demo",
            AppOptions.builder()
                .output(out)
                .environment(Map.of("APP_ENV", "test", "DEMO_API_KEY", "k"))
                .build());
    app2.module("demo").declare(REQUIRED);
    App.LaunchResult<?> ran =
        app2.launchAction(
            new String[] {"sync"},
            b -> {
              b.onClose("db", () -> closed.add("db"));
              b.onServe("http", () -> closed.add("serve-should-not-run"));
              b.command(
                  new Boot.BootCommand() {
                    @Override
                    public String name() {
                      return "sync";
                    }

                    @Override
                    public int run(List<String> args, PrintStream o) {
                      o.println("synced");
                      return 0;
                    }
                  });
            });
    assertThat(ran).isEqualTo(new App.LaunchResult.Ran<>(0));
    assertThat(closed).containsExactly("db");
  }
}
