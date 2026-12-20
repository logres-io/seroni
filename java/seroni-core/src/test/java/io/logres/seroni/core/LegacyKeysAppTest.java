package io.logres.seroni.core;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.config.Setting;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** Legacy keys through the application (config-and-code contract, section 8a items 7 and 9 to 12). */
class LegacyKeysAppTest {

  @TempDir Path dir;

  private static final Setting<String> NAME = Setting.string("new.name").withLegacyKey("old.name");
  private static final Setting<String> TOKEN =
      Setting.string("new.label").withLegacyKey("old.label").withLegacyKey("older.label");

  private App app(Map<String, String> env, ByteArrayOutputStream out) {
    App app =
        App.create(
            "legacy",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(env)
                .output(new PrintStream(out, true, StandardCharsets.UTF_8))
                .build());
    Declarer d = app.module("mine");
    d.claimComponent("new");
    d.claimLegacyComponent("old");
    d.declare(NAME);
    return app;
  }

  private void file(String name, String yaml) throws IOException {
    Files.writeString(dir.resolve(name), yaml);
  }

  @Test
  void aUsedLegacyKeyIsOneWarningThatNamesTheKeysAndTheSourceButNotTheValue() throws IOException {
    file("application.yaml", "old:\n  name: private-value-1\n");
    file("application-local.yaml", "old:\n  name: private-value-2\n");
    try (LogCapture log = LogCapture.start();
        Running<?> running = app(Map.of("OLD_NAME", "private-value-3"), new ByteArrayOutputStream()).startAction(b -> {})) {
      assertThat(running.config().get(NAME)).isEqualTo("private-value-3");
      assertThat(log.lines("WARN", "old.name")).singleElement().satisfies(line ->
          assertThat(line)
              .contains("'new.name'")
              .contains("environment variable OLD_NAME")
              .doesNotContain("private-value"));
    }
  }

  @Test
  void nothingLegacyIsNoWarning() throws IOException {
    file("application.yaml", "new:\n  name: canonical\n");
    try (LogCapture log = LogCapture.start();
        Running<?> running = app(Map.of(), new ByteArrayOutputStream()).startAction(b -> {})) {
      assertThat(running.config().get(NAME)).isEqualTo("canonical");
      assertThat(log.lines("legacy spelling")).isEmpty();
    }
  }

  @Test
  void aStartUpThatFailsWritesNoLegacyWarning() throws IOException {
    file("application.yaml", "old:\n  name: x\nnew:\n  nonsense: 1\n");
    try (LogCapture log = LogCapture.start()) {
      Throwable t = catchThrowable(() -> app(Map.of(), new ByteArrayOutputStream()).startAction(b -> {}));
      assertThat(t).isInstanceOf(StartupException.class);
      assertThat(log.lines("legacy spelling")).isEmpty();
    }
  }

  @Test
  void anUnknownKeyUnderTheLegacyComponentFailsStartUp() throws IOException {
    file("application.yaml", "old:\n  nonsense: 1\n");
    Throwable t = catchThrowable(() -> app(Map.of(), new ByteArrayOutputStream()).startAction(b -> {}));
    assertThat(t).isInstanceOf(StartupException.class);
    assertThat(((StartupException) t).problems()).singleElement().satisfies(p -> {
      assertThat(p.key()).isEqualTo("old.nonsense");
      assertThat(p.module()).isEqualTo("mine");
      assertThat(p.message()).contains("legacy component 'old'").contains("old.name");
    });
  }

  @Test
  void aLegacyComponentClaimedTwiceOrNamedBadlyFailsStartUp() {
    App twice = app(Map.of(), new ByteArrayOutputStream());
    twice.module("other").claimLegacyComponent("old");
    assertThat(catchThrowable(() -> twice.startAction(b -> {})))
        .isInstanceOf(StartupException.class)
        .hasMessageContaining("legacy component 'old' is already claimed by module 'mine'");

    App bad = app(Map.of(), new ByteArrayOutputStream());
    bad.module("other").claimLegacyComponent("Old.x");
    assertThat(catchThrowable(() -> bad.startAction(b -> {})))
        .isInstanceOf(StartupException.class)
        .hasMessageContaining("legacy component name");
  }

  @Test
  void theSchemaListsEachSettingsLegacyKeysAndTheirVariables() {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    App app = app(Map.of(), out);
    app.module("more").declare(TOKEN);
    app.launch(new String[] {"config-schema"}, b -> null);
    String text = out.toString(StandardCharsets.UTF_8);
    assertThat(text).contains("ALSO READ AS");
    assertThat(text).contains("old.name (OLD_NAME)");
    assertThat(text).contains("old.label (OLD_LABEL), older.label (OLDER_LABEL)");
  }

  @Test
  void theSchemaHasNoLegacyColumnWhenNoSettingHasALegacyKey() {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    App app =
        App.create(
            "plain",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(Map.of())
                .output(new PrintStream(out, true, StandardCharsets.UTF_8))
                .build());
    app.module("m").declare(Setting.string("plain.name"));
    app.launch(new String[] {"config-schema"}, b -> null);
    assertThat(out.toString(StandardCharsets.UTF_8)).doesNotContain("ALSO READ AS");
  }
}
