package io.logres.seroni.config;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.io.IOException;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class ConfigTest {

  @TempDir Path dir;

  private void write(String name, String content) throws IOException {
    Path file = dir.resolve(name);
    Files.createDirectories(file.getParent());
    Files.writeString(file, content);
  }

  private Config load(Map<String, String> env, Setting<?>... settings) {
    return load(env, Map.of(), settings);
  }

  private Config load(Map<String, String> env, Map<String, String> defaults, Setting<?>... settings) {
    Config.Loaded loaded = Config.load(dir, env, defaults, declare(settings), KeyRules.none());
    if (loaded instanceof Config.Failed f) {
      throw new AssertionError("unexpected problems: " + f.problems());
    }
    return ((Config.Ok) loaded).config();
  }

  /** Text with the temporary directory taken off the front of the file names, as in the vectors. */
  private String shown(String text) {
    return text.replace(dir + "/", "");
  }

  private List<ConfigProblem> problems(Map<String, String> env, Setting<?>... settings) {
    Config.Loaded loaded = Config.load(dir, env, declare(settings));
    assertThat(loaded).isInstanceOf(Config.Failed.class);
    return ((Config.Failed) loaded).problems();
  }

  private static List<Declaration> declare(Setting<?>... settings) {
    return java.util.Arrays.stream(settings).map(s -> new Declaration("test", s)).toList();
  }

  // ---- sources and precedence -------------------------------------------------------------

  @Test
  void defaultIsLowestSource() {
    Setting<String> s = Setting.string("app.name").withDefault("from-default");
    assertThat(load(Map.of(), s).get(s)).isEqualTo("from-default");
  }

  @Test
  void applicationDefaultsBeatTheDeclarationsDefault() {
    Setting<String> s = Setting.string("app.name").withDefault("from-default");
    Config c = load(Map.of(), Map.of("app.name", "from-code"), s);
    assertThat(c.get(s)).isEqualTo("from-code");
    assertThat(c.statuses().get(0).source()).isEqualTo("application defaults");
  }

  @Test
  void envFileBeatsApplicationDefaults() throws IOException {
    write(".env", "APP_NAME=from-file\n");
    Setting<String> s = Setting.string("app.name").withDefault("from-default");
    assertThat(load(Map.of(), Map.of("app.name", "from-code"), s).get(s)).isEqualTo("from-file");
  }

  @Test
  void envLocalBeatsEnvAndTheEnvironmentBeatsBoth() throws IOException {
    write(".env", "SVC_NAME=base\nSVC_OTHER=base-other\n");
    write(".env.local", "SVC_NAME=local\n");
    Setting<String> name = Setting.string("svc.name");
    Setting<String> other = Setting.string("svc.other");
    Config c = load(Map.of("APP_ENV", "test"), name, other);
    assertThat(c.get(name)).isEqualTo("local");
    assertThat(c.get(other)).isEqualTo("base-other");
    assertThat(c.environment()).isEqualTo("test");
    assertThat(load(Map.of("SVC_NAME", "from-env"), name, other).get(name)).isEqualTo("from-env");
  }

  @Test
  void filesAreIgnoredOutsideLocalAndTestWithOneWarningEach() throws IOException {
    write(".env", "APP_NAME=base\n");
    write(".env.local", "APP_NAME=local\n");
    Setting<String> name = Setting.string("app.name").withDefault("d");
    Config c = load(Map.of("APP_ENV", "prod"), name);
    assertThat(c.get(name)).isEqualTo("d");
    assertThat(c.warnings().stream().map(this::shown).toList())
        .containsExactly(
            ".env is ignored: APP_ENV is 'prod', and the configuration files are read only when it is local or test",
            ".env.local is ignored: APP_ENV is 'prod', and the configuration files are read only when it is local or test");
  }

  @Test
  void aSecretIsReadFromEnvLocalAndNotFromEnv() throws IOException {
    write(".env.local", "DB_PASSWORD=from-local\n");
    Setting<Secret> pw = Setting.secret("db.password");
    assertThat(load(Map.of(), pw).get(pw).reveal()).isEqualTo("from-local");
    assertThat(load(Map.of("DB_PASSWORD", "from-env"), pw).get(pw).reveal()).isEqualTo("from-env");
    write(".env", "DB_PASSWORD=leaky-value\n");
    List<ConfigProblem> found = problems(Map.of(), pw);
    assertThat(found).hasSize(1);
    assertThat(found.get(0).message()).contains("a secret is not given in this file");
    assertThat(found.toString()).doesNotContain("leaky-value");
  }

  @Test
  void anEmptySecretIsAllowedInEnv() throws IOException {
    write(".env", "DB_PASSWORD=\n");
    Setting<Secret> pw = Setting.secret("db.password");
    assertThat(load(Map.of(), pw).get(pw).reveal()).isEmpty();
  }

  @Test
  void envLocalIsIgnoredOutsideLocalAndTest() throws IOException {
    write(".env.local", "DB_PASSWORD=s\n");
    Setting<Secret> pw = Setting.secret("db.password").asRequired();
    List<ConfigProblem> found = problems(Map.of("APP_ENV", "prod"), pw);
    assertThat(found).hasSize(1);
    assertThat(found.get(0).key()).isEqualTo("db.password");
    assertThat(found.get(0).message())
        .isEqualTo(
            "missing required setting; set it in .env.local (local and test only) or as environment variable DB_PASSWORD");
  }

  @Test
  void appEnvInAFileFails() throws IOException {
    write(".env", "APP_ENV=prod\n");
    assertThat(problems(Map.of()).get(0).message()).contains("APP_ENV decides whether this file is read");
  }

  @Test
  void aYamlFileFailsEveryEnvironment() throws IOException {
    write("application.yaml", "app:\n  name: x\n");
    Files.createDirectories(dir.resolve("config"));
    write("config/secrets.local.yaml", "a: b\n");
    for (String env : List.of("local", "test", "prod")) {
      List<ConfigProblem> found = problems(Map.of("APP_ENV", env));
      assertThat(found).hasSize(2);
      assertThat(shown(found.get(0).toString())).isEqualTo("application.yaml is no longer read: move its values to .env, the defaults of the application, or the deployment's environment (`seroni config from-yaml` converts it)");
      assertThat(found.get(1).message()).contains("secrets.local.yaml is no longer read");
    }
  }

  @Test
  void appEnvDefaultsToLocal() {
    assertThat(load(Map.of()).environment()).isEqualTo("local");
    assertThat(load(Map.of("APP_ENV", " ")).environment()).isEqualTo("local");
  }

  @Test
  void missingFilesAreFine() {
    Setting<Integer> s = Setting.integer("a.b").withDefault(3);
    Config c = load(Map.of(), s);
    assertThat(c.get(s)).isEqualTo(3);
    assertThat(c.warnings()).isEmpty();
  }

  @Test
  void aNameThatIsNotASettingIsIgnoredWithOneWarningButOneUnderAComponentFails() throws IOException {
    write(".env", "AWS_PROFILE=dev\nHTTPS_PROXY=x\nAPP_NAME=a\n");
    Setting<String> s = Setting.string("app.name");
    Config c = load(Map.of(), s);
    assertThat(c.warnings().stream().map(this::shown).toList())
        .containsExactly(
            ".env: these names are not settings and are not passed to the environment, so they are ignored: AWS_PROFILE, HTTPS_PROXY");
    write(".env", "APP_NMAE=a\n");
    assertThat(problems(Map.of(), s).get(0).message())
        .isEqualTo("line 1: APP_NMAE: unknown setting; the closest declared names are APP_NAME");
  }

  // ---- environment variable names ---------------------------------------------------------

  @Test
  void envNameUppercasesAndReplacesDotsAndHyphens() {
    assertThat(Setting.string("database.instances.main.url").envName())
        .isEqualTo("DATABASE_INSTANCES_MAIN_URL");
    assertThat(Setting.string("pool.min-idle").envName()).isEqualTo("POOL_MIN_IDLE");
    assertThat(Setting.string("a_b.c-d").envName()).isEqualTo("A_B_C_D");
  }

  @Test
  void declaredSettingReadsDerivedEnvName() {
    Setting<Integer> s = Setting.integer("pool.min-idle");
    assertThat(load(Map.of("POOL_MIN_IDLE", "4"), s).get(s)).isEqualTo(4);
  }

  @Test
  void environmentIsNeverScannedForUndeclaredNames() {
    Setting<String> s = Setting.string("a.b").withDefault("d");
    Config c = load(Map.of("SOMETHING_ELSE", "x", "A_C", "y"), s);
    assertThat(c.get(s)).isEqualTo("d");
  }

  // ---- value parsing ----------------------------------------------------------------------

  @Test
  void durationsAcceptAllUnitsAndIso() throws IOException {
    write(".env", "D_MS=500ms\nD_S=30s\nD_M=5m\nD_H=2h\nD_D=1d\nD_ISO=PT30S\n");
    Config c =
        load(
            Map.of(),
            Setting.duration("d.ms"),
            Setting.duration("d.s"),
            Setting.duration("d.m"),
            Setting.duration("d.h"),
            Setting.duration("d.d"),
            Setting.duration("d.iso"));
    assertThat(c.get(Setting.duration("d.ms"))).isEqualTo(Duration.ofMillis(500));
    assertThat(c.get(Setting.duration("d.s"))).isEqualTo(Duration.ofSeconds(30));
    assertThat(c.get(Setting.duration("d.m"))).isEqualTo(Duration.ofMinutes(5));
    assertThat(c.get(Setting.duration("d.h"))).isEqualTo(Duration.ofHours(2));
    assertThat(c.get(Setting.duration("d.d"))).isEqualTo(Duration.ofDays(1));
    assertThat(c.get(Setting.duration("d.iso"))).isEqualTo(Duration.ofSeconds(30));
  }

  @Test
  void badDurationsAreRejected() {
    for (String bad : List.of("30", "abc", "-5s", "5 s", "PT-5S", "1.5s")) {
      Setting<Duration> s = Setting.duration("a.d");
      List<ConfigProblem> found = problems(Map.of("A_D", bad), s);
      assertThat(found).as(bad).hasSize(1);
      assertThat(found.get(0).message()).contains("expected a duration");
    }
  }

  @Test
  void booleansAcceptTrueAndFalseOnly() throws IOException {
    Setting<Boolean> s = Setting.bool("a.flag");
    assertThat(load(Map.of("A_FLAG", "true"), s).get(s)).isTrue();
    assertThat(load(Map.of("A_FLAG", "false"), s).get(s)).isFalse();
    for (String bad : List.of("yes", "1", "TRUE", "on", "")) {
      assertThat(problems(Map.of("A_FLAG", bad), s)).as(bad).hasSize(1);
    }
    write(".env", "A_FLAG=true\n");
    assertThat(load(Map.of(), s).get(s)).isTrue();
  }

  @Test
  void integersLongsUrisListsAndEnums() throws IOException {
    write(
        ".env",
        """
        N_INT=42
        N_LONG=9000000000
        N_URI=https://example.test/x
        N_LIST=a, b, c
        N_MODE=read-only
        """);
    enum Mode {
      READ_ONLY,
      READ_WRITE
    }
    Setting<Integer> i = Setting.integer("n.int");
    Setting<Long> l = Setting.longValue("n.long");
    Setting<URI> u = Setting.uri("n.uri");
    Setting<List<String>> list = Setting.stringList("n.list");
    Setting<Mode> mode = Setting.enumOf("n.mode", List.of(Mode.values()));
    Config c = load(Map.of(), i, l, u, list, mode);
    assertThat(c.get(i)).isEqualTo(42);
    assertThat(c.get(l)).isEqualTo(9_000_000_000L);
    assertThat(c.get(u)).hasToString("https://example.test/x");
    assertThat(c.get(list)).containsExactly("a", "b", "c");
    assertThat(c.get(mode)).isEqualTo(Mode.READ_ONLY);
    Files.delete(dir.resolve(".env"));
    assertThat(load(Map.of("N_LIST", "x, y"), list).get(list)).containsExactly("x", "y");
    assertThat(load(Map.of("N_LIST", ""), list).get(list)).isEmpty();
    assertThat(problems(Map.of("N_MODE", "other"), mode).get(0).message())
        .contains("one of READ_ONLY, READ_WRITE");
  }

  @Test
  void unparseableValueNamesKeySourceAndExpectedType() throws IOException {
    write(".env", "A_PORT=eighty\n");
    Setting<Integer> s = Setting.integer("a.port");
    List<ConfigProblem> found = problems(Map.of(), s);
    ConfigProblem p = found.get(0);
    assertThat(p.key()).isEqualTo("a.port");
    assertThat(p.source()).endsWith(".env");
    assertThat(p.message()).contains("an integer").contains("eighty");
    found = problems(Map.of("A_PORT", "x"), s);
    assertThat(found.get(0).source()).isEqualTo("environment variable A_PORT");
  }

  // ---- requirements and problems ----------------------------------------------------------

  @Test
  void requiredSettingWithNoValueFails() {
    Setting<String> s = Setting.string("a.b").asRequired();
    List<ConfigProblem> found = problems(Map.of(), s);
    assertThat(found).hasSize(1);
    assertThat(found.get(0).module()).isEqualTo("test");
    assertThat(found.get(0).message()).contains("A_B");
  }

  @Test
  void requiredSettingWithDefaultIsSatisfied() {
    Setting<String> s = Setting.string("a.b").asRequired().withDefault("x");
    assertThat(load(Map.of(), s).get(s)).isEqualTo("x");
  }

  @Test
  void optionalSettingWithoutValueIsEmpty() {
    Setting<String> s = Setting.string("a.b");
    Config c = load(Map.of(), s);
    assertThat(c.find(s)).isEmpty();
    assertThatThrownBy(() -> c.get(s)).isInstanceOf(IllegalStateException.class);
  }

  @Test
  void undeclaredSettingCannotBeRead() {
    Config c = load(Map.of());
    assertThatIllegalArgumentException().isThrownBy(() -> c.get(Setting.string("x.y")));
  }

  @Test
  void allProblemsAreReportedTogether() throws IOException {
    write(".env", "A_PORT=nope\nA_T=5\n");
    Setting<Integer> port = Setting.integer("a.port");
    Setting<Duration> timeout = Setting.duration("a.t");
    Setting<String> missing = Setting.string("a.missing").asRequired();
    Setting<Secret> missingSecret = Setting.secret("a.token").asRequired();
    Setting<String> dup = Setting.string("a.missing");
    List<ConfigProblem> found = problems(Map.of(), port, timeout, missing, missingSecret, dup);
    assertThat(found)
        .extracting(ConfigProblem::key)
        .containsExactlyInAnyOrder("a.port", "a.t", "a.missing", "a.token", "a.missing");
    assertThat(found).anyMatch(p -> p.message().contains("declared twice"));
  }

  @Test
  void aFileWithFailingLinesReportsEveryOneAndNeverTheValue() throws IOException {
    write(".env", "A_PORT=1\nb=2\nA_T=\"unclosed\nA_X=#y\nA_PORT=3\n");
    List<ConfigProblem> found = problems(Map.of());
    assertThat(found)
        .extracting(ConfigProblem::message)
        .containsExactly(
            "line 2: 'b' is not a name; names match [A-Z_][A-Z0-9_]*",
            "line 3: A_T: the closing quote is missing; a quoted value ends on the line it starts on",
            "line 4: A_X: a '#' in an unquoted value; quote the value, or put the comment on a line of its own",
            "line 5: A_PORT: given twice in this file (first at line 1)");
  }

  // ---- secrets ----------------------------------------------------------------------------

  @Test
  void secretToStringIsRedacted() {
    Secret s = Secret.of("hunter2");
    assertThat(s.toString()).isEqualTo("Secret[****]").doesNotContain("hunter2");
    assertThat(s.reveal()).isEqualTo("hunter2");
    assertThat(s).isEqualTo(Secret.of("hunter2")).isNotEqualTo(Secret.of("other"));
    assertThat(s.hashCode()).isEqualTo(Secret.of("other").hashCode());
    assertThat(s).isNotInstanceOf(java.io.Serializable.class);
  }

  @Test
  void configToStringRedactsSecrets() throws IOException {
    write(".env.local", "DB_PASSWORD=hunter2\n");
    write(".env", "DB_USER=app\n");
    Config c = load(Map.of("DB_TOKEN", "t0ken"), Setting.secret("db.password"),
        Setting.string("db.user"), Setting.secret("db.token"));
    assertThat(c.toString()).contains("db.user=app").doesNotContain("hunter2").doesNotContain("t0ken");
  }

  @Test
  void secretNeverAppearsInErrorMessages() throws IOException {
    write(".env.local", "DB_PASSWORD=hunter2\n");
    Setting<Secret> pw = Setting.secret("db.password").checked(v -> "is not acceptable");
    List<ConfigProblem> found = problems(Map.of(), pw);
    assertThat(found).hasSize(1);
    assertThat(found.toString()).doesNotContain("hunter");
  }

  @Test
  void secretCannotHaveADefault() {
    assertThatIllegalArgumentException()
        .isThrownBy(() -> new Setting<>("a.b", SettingType.SECRET, Secret.of("x"), false, ""));
    assertThatIllegalArgumentException()
        .isThrownBy(() -> Setting.secret("a.b").withDefault(Secret.of("x")));
  }

  @Test
  void keysMustBeDottedLowercase() {
    for (String bad : List.of("", "A.b", "a..b", "a.", ".a", "1a", "a b", "a.B")) {
      assertThatIllegalArgumentException().as(bad).isThrownBy(() -> Setting.string(bad));
    }
    Setting.string("a-b_c.d9");
  }

  // ---- environment-variable name collisions -----------------------------------------------

  @Test
  void declaredKeysThatShareAnEnvironmentVariableFailAndNameBothModules() {
    Setting<String> dash = Setting.string("a.b-c");
    Setting<String> underscore = Setting.string("a.b_c");
    Setting<String> dotted = Setting.string("a.b.c");
    List<Declaration> declarations =
        List.of(
            new Declaration("first", dash),
            new Declaration("second", underscore),
            new Declaration("third", dotted));
    Config.Loaded loaded = Config.load(dir, Map.of(), declarations);
    assertThat(loaded).isInstanceOf(Config.Failed.class);
    List<ConfigProblem> found = ((Config.Failed) loaded).problems();
    assertThat(found).hasSize(2);
    assertThat(found.get(0).module()).isEqualTo("second");
    assertThat(found.get(0).key()).isEqualTo("a.b_c");
    assertThat(found.get(0).message())
        .contains("A_B_C")
        .contains("'a.b-c'")
        .contains("declared by module 'first'");
    assertThat(found.get(1).module()).isEqualTo("third");
    assertThat(found.get(1).key()).isEqualTo("a.b.c");
  }

  @Test
  void twoInstancesWhoseNamesDifferOnlyInDashAndUnderscoreFail() {
    List<Declaration> declarations =
        List.of(
            new Declaration("db", Setting.string("db.instances.main-db.url")),
            new Declaration("db", Setting.string("db.instances.main_db.url")));
    Config.Loaded loaded = Config.load(dir, Map.of(), declarations);
    assertThat(loaded).isInstanceOf(Config.Failed.class);
    List<ConfigProblem> found = ((Config.Failed) loaded).problems();
    assertThat(found).hasSize(1);
    assertThat(found.get(0).message()).contains("DB_INSTANCES_MAIN_DB_URL");
  }

  @Test
  void distinctKeysAreNotCollisions() {
    Setting<String> a = Setting.string("a.b-c");
    Setting<String> b = Setting.string("a.bc");
    load(Map.of(), a, b);
  }
}
