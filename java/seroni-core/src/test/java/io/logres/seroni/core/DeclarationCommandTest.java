package io.logres.seroni.core;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.config.Declaration;
import io.logres.seroni.config.Setting;
import java.io.PrintStream;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** Declaration-phase commands (core contract section 5, amended for the OpenAPI contract). */
class DeclarationCommandTest {

  @TempDir Path dir;

  private final List<String> log = Collections.synchronizedList(new ArrayList<>());

  record Greeter(String text) {}

  record Marker(String value) {}

  static final Setting<String> REQUIRED =
      Setting.string("demo.required").asRequired().describedAs("a setting nobody sets");

  private interface Body {
    int run(Declarations declarations, List<String> args) throws Exception;
  }

  private DeclarationCommand declared(String name, Body body) {
    return new DeclarationCommand() {
      @Override
      public String name() {
        return name;
      }

      @Override
      public int run(Declarations declarations, List<String> args, PrintStream out) throws Exception {
        log.add("run " + name + " " + args);
        return body.run(declarations, args);
      }
    };
  }

  private App createApp() {
    // a directory with no application.yaml and an environment with nothing in it
    return App.create(
        "decl-test",
        AppOptions.builder().configDirectory(dir.resolve("absent")).environment(Map.of()).build());
  }

  private void declareFailingModule(App app, String id, DeclarationCommand... commands) {
    Declarer d = app.module(id);
    d.declare(REQUIRED);
    d.contribute(Marker.class, new Marker(id));
    for (DeclarationCommand c : commands) {
      d.declarationCommand(c);
    }
  }

  private App.BuildAction failingBuild() {
    return b -> {
      log.add("build");
      throw new IllegalStateException("no database here");
    };
  }

  @Test
  void aDeclarationCommandRunsAfterDeclareOnlyWithNoConfigurationAndNoBuild() {
    AtomicReference<Declarations> seen = new AtomicReference<>();
    DeclarationCommand dump =
        declared(
            "dump",
            (d, args) -> {
              seen.set(d);
              return 3;
            });

    App app = createApp();
    declareFailingModule(app, "m", dump);
    App.LaunchResult<?> result = app.launchAction(new String[] {"dump", "--out", "x.json"}, failingBuild());

    assertThat(result).isEqualTo(new App.LaunchResult.Ran<>(3));
    // the required setting is missing and the build function throws: neither was looked at
    assertThat(log).containsExactly("run dump [--out, x.json]");
    Declarations d = seen.get();
    assertThat(d.moduleIds()).containsExactly("core", "m");
    assertThat(d.contributions(Marker.class)).containsExactly(new Marker("m"));
    assertThat(d.contributions(Greeter.class)).isEmpty();
    assertThat(d.settings()).extracting(Declaration::module).contains("m");
    assertThat(d.settings()).extracting(x -> x.setting().key()).contains("demo.required");
  }

  @Test
  void theSameAppWithoutTheCommandFailsOnTheMissingSetting() {
    App app = createApp();
    declareFailingModule(app, "m", declared("dump", (d, a) -> 0));
    Throwable t = catchThrowable(() -> app.launchAction(new String[0], failingBuild()));

    assertThat(t).isInstanceOf(StartupException.class);
    assertThat(t.getMessage()).contains("demo.required");
  }

  @Test
  void aDeclarationCommandThatThrowsExitsWithOne() {
    App app = createApp();
    declareFailingModule(
        app,
        "m",
        declared(
            "dump",
            (d, a) -> {
              throw new IllegalStateException("boom");
            }));
    App.LaunchResult<?> result = app.launchAction(new String[] {"dump"}, failingBuild());

    assertThat(result).isEqualTo(new App.LaunchResult.Ran<>(1));
  }

  @Test
  void declarationProblemsStillFailTheCommand() {
    App app = createApp();
    declareFailingModule(app, "m", declared("dump", (d, a) -> 0));
    app.module("m");
    Throwable t = catchThrowable(() -> app.launchAction(new String[] {"dump"}, failingBuild()));

    assertThat(t).isInstanceOf(StartupException.class);
    assertThat(t.getMessage()).contains("duplicate module id");
    assertThat(log).isEmpty();
  }

  @Test
  void commandNamesAreOneNamespaceAcrossBothKinds() {
    App app = createApp();
    declareFailingModule(app, "a", declared("sync", (d, x) -> 0));
    app.module("b").command("sync", "boot sync");

    Throwable t = catchThrowable(() -> app.launchAction(new String[] {"sync"}, failingBuild()));

    assertThat(t).isInstanceOf(StartupException.class);
    assertThat(t.getMessage()).contains("command already claimed by module 'a'");
  }

  @Test
  void aBadDeclarationCommandNameFailsStartUp() {
    App app = createApp();
    declareFailingModule(app, "a", declared("Dump It", (d, x) -> 0));
    Throwable t = catchThrowable(() -> app.launchAction(new String[] {"x"}, failingBuild()));

    assertThat(t).isInstanceOf(StartupException.class);
    assertThat(t.getMessage()).contains("command name must match");
  }

  @Test
  void declarationsReturnsWhatWasDeclaredWithoutStarting() {
    App app = createApp();
    declareFailingModule(app, "m");
    app.module("n").contribute(Marker.class, new Marker("n"));
    Declarations d = app.declarations();

    assertThat(d.contributions(Marker.class)).containsExactly(new Marker("m"), new Marker("n"));
    assertThat(log).isEmpty();
  }

  @Test
  void declarationsSealsTheAppAgainstFurtherDeclarations() {
    App app = createApp();
    declareFailingModule(app, "m");
    app.declarations();

    assertThat(catchThrowable(() -> app.module("n"))).isInstanceOf(IllegalStateException.class);
  }

  @Test
  void declarationsOfAnAppWithProblemsThrows() {
    App app = createApp();
    declareFailingModule(app, "m");
    app.module("m");
    Throwable t = catchThrowable(app::declarations);

    assertThat(t).isInstanceOf(StartupException.class).hasMessageContaining("duplicate module id");
  }
}
