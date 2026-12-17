package io.logres.seroni.config;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** Legacy keys of a setting (config-and-code contract, section 8a). */
class LegacyKeysTest {

  @TempDir Path dir;

  private static final Setting<String> NAME =
      Setting.string("new.name").withLegacyKey("old.name").withLegacyKey("older.name");
  private static final Setting<Duration> WAIT =
      Setting.duration("new.wait").withDefault(Duration.ofSeconds(5)).withLegacyKey("old.wait");
  private static final Setting<Secret> TOKEN = Setting.secret("new.token").withLegacyKey("old.token");

  private void write(String name, String content) throws IOException {
    Files.writeString(dir.resolve(name), content);
  }

  private static List<Declaration> declare(Setting<?>... settings) {
    return java.util.Arrays.stream(settings).map(s -> new Declaration("mod", s)).toList();
  }

  private static final KeyRules RULES =
      new KeyRules(
          List.of(),
          List.of(new ComponentClaim("mod", "new")),
          List.of(new ComponentClaim("mod", "old"), new ComponentClaim("mod", "older")));

  private Config load(Map<String, String> env, Setting<?>... settings) {
    Config.Loaded loaded = Config.load(dir, env, declare(settings), RULES);
    if (loaded instanceof Config.Failed f) {
      throw new AssertionError("unexpected problems: " + f.problems());
    }
    return ((Config.Ok) loaded).config();
  }

  private List<ConfigProblem> problems(Map<String, String> env, Setting<?>... settings) {
    Config.Loaded loaded = Config.load(dir, env, declare(settings), RULES);
    assertThat(loaded).isInstanceOf(Config.Failed.class);
    return ((Config.Failed) loaded).problems();
  }

  // ---- declaration (item 1 to 3) ------------------------------------------------------------

  @Test
  void aLegacyKeyHasTheGrammarOfAKey() {
    assertThatIllegalArgumentException()
        .isThrownBy(() -> Setting.string("a.b").withLegacyKey("Old.Name"));
  }

  @Test
  void theLegacyKeysAndTheirEnvironmentNamesAreListed() {
    assertThat(NAME.legacyKeys()).containsExactly("old.name", "older.name");
    assertThat(NAME.legacyEnvNames()).containsExactly("OLD_NAME", "OLDER_NAME");
    assertThat(NAME.envName()).isEqualTo("NEW_NAME");
  }

  @Test
  void aLegacyKeyThatIsItsOwnKeyOrAnotherSettingsKeyOrLegacyKeyIsAProblem() {
    Setting<String> self = Setting.string("a.b").withLegacyKey("a.b");
    Setting<String> other = Setting.string("c.d").withLegacyKey("a.b");
    Setting<String> thatKey = Setting.string("e.f").withLegacyKey("c.d");
    Setting<String> twice = Setting.string("g.h").withLegacyKey("x.y").withLegacyKey("x.y");
    Setting<String> viaTwo = Setting.string("i.j").withLegacyKey("x.y");
    List<ConfigProblem> found = problems(Map.of(), self, other, thatKey, twice, viaTwo);
    assertThat(found).extracting(ConfigProblem::key).contains("a.b", "c.d", "e.f", "g.h", "i.j");
    assertThat(found.toString())
        .contains("declares itself as its legacy key")
        .contains("legacy key 'a.b' is the key of a setting declared by module 'mod'")
        .contains("legacy key 'c.d' is the key of a setting declared by module 'mod'")
        .contains("legacy key 'x.y' is already a legacy key of 'g.h'");
  }

  @Test
  void aLegacyEnvironmentNameThatAnotherKeyReadsIsAProblem() {
    Setting<String> a = Setting.string("p.q-r");
    Setting<String> b = Setting.string("m.n").withLegacyKey("p.q.r");
    assertThat(problems(Map.of(), a, b).toString()).contains("P_Q_R");
  }

  // ---- resolution (item 4 and 5) -------------------------------------------------------------

  @Test
  void aLegacyKeyInAFileIsTheCanonicalValueAndWarnsOnce() throws IOException {
    write("application.yaml", "old:\n  name: from-legacy\n");
    Config c = load(Map.of(), NAME);
    assertThat(c.get(NAME)).isEqualTo("from-legacy");
    assertThat(c.legacyKeyUses())
        .containsExactly(
            new Config.LegacyKeyUse("mod", "new.name", "old.name", dir.resolve("application.yaml").toString()));
    SettingStatus st = c.statuses().getFirst();
    assertThat(st.key()).isEqualTo("new.name");
    assertThat(st.fromLegacyKey()).isTrue();
    assertThat(st.legacyKeys()).containsExactly("old.name", "older.name");
    assertThat(st.source()).endsWith("application.yaml (legacy key old.name)");
  }

  @Test
  void theCanonicalKeyAloneDoesNotWarn() throws IOException {
    write("application.yaml", "new:\n  name: canonical\n");
    Config c = load(Map.of(), NAME);
    assertThat(c.get(NAME)).isEqualTo("canonical");
    assertThat(c.legacyKeyUses()).isEmpty();
    assertThat(c.statuses().getFirst().fromLegacyKey()).isFalse();
  }

  @Test
  void theLegacyEnvironmentVariableBeatsTheCanonicalKeyInAFile() throws IOException {
    write("application.yaml", "new:\n  name: from-file\n");
    Config c = load(Map.of("OLD_NAME", "from-env"), NAME);
    assertThat(c.get(NAME)).isEqualTo("from-env");
    assertThat(c.legacyKeyUses()).singleElement().satisfies(u -> {
      assertThat(u.source()).isEqualTo("environment variable OLD_NAME");
      assertThat(u.legacyKey()).isEqualTo("old.name");
    });
    assertThat(c.statuses().getFirst().source()).isEqualTo("environment variable OLD_NAME (legacy key old.name)");
  }

  @Test
  void theCanonicalEnvironmentVariableBeatsTheLegacyKeyInAFileButStillWarns() throws IOException {
    write("application.yaml", "old:\n  name: stale\n");
    Config c = load(Map.of("NEW_NAME", "from-env"), NAME);
    assertThat(c.get(NAME)).isEqualTo("from-env");
    assertThat(c.statuses().getFirst().fromLegacyKey()).isFalse();
    assertThat(c.legacyKeyUses()).singleElement().satisfies(u -> assertThat(u.source()).endsWith("application.yaml"));
  }

  @Test
  void aCanonicalKeyInALaterLayerBeatsALegacyKeyInAnEarlierOne() throws IOException {
    write("application.yaml", "old:\n  name: first\n");
    write("application-local.yaml", "new:\n  name: second\n");
    assertThat(load(Map.of(), NAME).get(NAME)).isEqualTo("second");
  }

  @Test
  void aLegacyKeyInALaterLayerBeatsTheCanonicalKeyInAnEarlierOne() throws IOException {
    write("application.yaml", "new:\n  name: first\n");
    write("application-local.yaml", "old:\n  name: second\n");
    Config c = load(Map.of(), NAME);
    assertThat(c.get(NAME)).isEqualTo("second");
    assertThat(c.legacyKeyUses().getFirst().source()).endsWith("application-local.yaml");
  }

  @Test
  void anotherLegacyKeyOfTheSameSettingIsRead() throws IOException {
    write("application.yaml", "older:\n  name: oldest\n");
    Config c = load(Map.of(), NAME);
    assertThat(c.get(NAME)).isEqualTo("oldest");
    assertThat(c.legacyKeyUses().getFirst().legacyKey()).isEqualTo("older.name");
  }

  // ---- two spellings in one source (item 6) --------------------------------------------------

  @Test
  void bothSpellingsInOneFileAreAProblemEvenWhenEqual() throws IOException {
    write("application.yaml", "new:\n  name: same\nold:\n  name: same\n");
    List<ConfigProblem> found = problems(Map.of(), NAME);
    assertThat(found).singleElement().satisfies(p -> {
      assertThat(p.key()).isEqualTo("new.name");
      assertThat(p.source()).endsWith("application.yaml");
      assertThat(p.message()).contains("'new.name'").contains("'old.name'");
    });
  }

  @Test
  void twoLegacyKeysInOneFileAreAProblem() throws IOException {
    write("application.yaml", "old:\n  name: a\nolder:\n  name: b\n");
    assertThat(problems(Map.of(), NAME)).singleElement().satisfies(p ->
        assertThat(p.message()).contains("'old.name'").contains("'older.name'"));
  }

  @Test
  void bothSpellingsInTheEnvironmentAreAProblemEvenWhenEqual() {
    List<ConfigProblem> found = problems(Map.of("NEW_NAME", "same", "OLD_NAME", "same"), NAME);
    assertThat(found).singleElement().satisfies(p -> {
      assertThat(p.key()).isEqualTo("new.name");
      assertThat(p.source()).isEqualTo("environment");
      assertThat(p.message()).contains("'new.name'").contains("'old.name'");
    });
  }

  @Test
  void anEmptyVariableCountsAsGiven() {
    assertThat(problems(Map.of("NEW_NAME", "", "OLD_NAME", "x"), NAME)).hasSize(1);
  }

  @Test
  void aNullSpellingCountsAsAbsent() throws IOException {
    write("application.yaml", "new:\n  name: canonical\nold:\n  name:\n");
    Config c = load(Map.of(), NAME);
    assertThat(c.get(NAME)).isEqualTo("canonical");
    assertThat(c.legacyKeyUses()).isEmpty();
  }

  @Test
  void eachSpellingInItsOwnLayerIsNotAProblem() throws IOException {
    write("application.yaml", "new:\n  wait: 10s\n");
    write("application-local.yaml", "old:\n  wait: 20s\n");
    assertThat(load(Map.of(), WAIT).get(WAIT)).isEqualTo(Duration.ofSeconds(20));
  }

  @Test
  void aProblemUnderALegacyKeyIsReportedUnderTheCanonicalKeyWithTheLegacySource() throws IOException {
    write("application.yaml", "old:\n  wait: soon\n");
    assertThat(problems(Map.of(), WAIT)).singleElement().satisfies(p -> {
      assertThat(p.key()).isEqualTo("new.wait");
      assertThat(p.source()).endsWith("application.yaml (legacy key old.wait)");
    });
    assertThat(problems(Map.of("OLD_WAIT", "soon"), WAIT)).singleElement().satisfies(p ->
        assertThat(p.source()).isEqualTo("environment variable OLD_WAIT (legacy key old.wait)"));
  }

  // ---- warnings (item 7) ----------------------------------------------------------------------

  @Test
  void aSettingGivenUnderItsLegacyKeyInTwoSourcesIsOneUseNamingTheHigherSource() throws IOException {
    write("application.yaml", "old:\n  name: file\n");
    write("application-local.yaml", "old:\n  name: file-two\n");
    Config twoLayers = load(Map.of(), NAME);
    assertThat(twoLayers.legacyKeyUses()).singleElement().satisfies(u -> assertThat(u.source()).endsWith("application-local.yaml"));
    Config withEnv = load(Map.of("OLD_NAME", "env"), NAME);
    assertThat(withEnv.legacyKeyUses()).singleElement().satisfies(u -> assertThat(u.source()).isEqualTo("environment variable OLD_NAME"));
  }

  @Test
  void theUsesAreInDeclarationOrderAndNeverCarryAValue() throws IOException {
    write("application.yaml", "old:\n  wait: 7s\n  token: hunter2-secret\n  name: visible\n");
    Config c = load(Map.of(), NAME, WAIT, TOKEN);
    assertThat(c.legacyKeyUses()).extracting(Config.LegacyKeyUse::key).containsExactly("new.name", "new.wait", "new.token");
    assertThat(c.legacyKeyUses().toString()).doesNotContain("hunter2-secret").doesNotContain("visible");
  }

  @Test
  void nothingLegacyIsNoUse() {
    assertThat(load(Map.of(), NAME, WAIT).legacyKeyUses()).isEmpty();
  }

  // ---- components (item 9 and 10) ------------------------------------------------------------

  @Test
  void anUnknownKeyUnderTheLegacyComponentIsRefusedNamingTheLegacyKeysThatAreRead() throws IOException {
    write("application.yaml", "old:\n  name: ok\n  nonsense: 1\n");
    assertThat(problems(Map.of(), NAME, WAIT)).singleElement().satisfies(p -> {
      assertThat(p.key()).isEqualTo("old.nonsense");
      assertThat(p.message()).contains("legacy component 'old'").contains("old.name").contains("old.wait");
    });
  }

  @Test
  void anUnknownKeyUnderTheCanonicalComponentIsRefused() throws IOException {
    write("application.yaml", "new:\n  nonsense: 1\n");
    assertThat(problems(Map.of(), NAME)).singleElement().satisfies(p -> assertThat(p.key()).isEqualTo("new.nonsense"));
  }

  @Test
  void anEmptyMappingAtTheLegacyComponentIsNotReported() throws IOException {
    write("application.yaml", "old:\nnew:\n");
    assertThat(load(Map.of(), NAME).legacyKeyUses()).isEmpty();
  }

  @Test
  void aLegacyKeyOutsideAClaimedLegacyComponentIsStillRead() throws IOException {
    write("application.yaml", "old:\n  name: read\n");
    Config.Loaded loaded = Config.load(dir, Map.of(), declare(NAME), KeyRules.none());
    assertThat(((Config.Ok) loaded).config().get(NAME)).isEqualTo("read");
  }

  @Test
  void aLegacyComponentClaimedTwiceOrThatIsAClaimedComponentIsAProblem() {
    KeyRules twice =
        new KeyRules(List.of(), List.of(), List.of(new ComponentClaim("a", "old"), new ComponentClaim("b", "old")));
    assertThat(((Config.Failed) Config.load(dir, Map.of(), declare(NAME), twice)).problems().toString())
        .contains("legacy component 'old' is already claimed by module 'a'");
    KeyRules claimed =
        new KeyRules(List.of(), List.of(new ComponentClaim("a", "old")), List.of(new ComponentClaim("b", "old")));
    assertThat(((Config.Failed) Config.load(dir, Map.of(), declare(NAME), claimed)).problems().toString())
        .contains("legacy component 'old' is a component claimed by module 'a'");
  }

  // ---- secrets (item 13) -----------------------------------------------------------------------

  @Test
  void aSecretUnderItsLegacyKeyIsASecretEverywhere() throws IOException {
    write("secrets.local.yaml", "old:\n  token: s3cr3t-legacy-value\n");
    Config c = load(Map.of("APP_ENV", "local"), TOKEN);
    assertThat(c.get(TOKEN).reveal()).isEqualTo("s3cr3t-legacy-value");
    SettingStatus st = c.statuses().getFirst();
    assertThat(st.secret()).isTrue();
    assertThat(st.withheld()).isTrue();
    assertThat(st.value()).isNull();
    assertThat(st.fromLegacyKey()).isTrue();
    assertThat(st.toString() + c + c.legacyKeyUses()).doesNotContain("s3cr3t-legacy-value");
  }

  @Test
  void aBadSecretUnderItsLegacyKeyIsNotQuotedInTheProblem() {
    Setting<Secret> secret = Setting.secret("new.pin").withLegacyKey("old.pin").checked(s -> "too short");
    List<ConfigProblem> found = problems(Map.of("OLD_PIN", "leaky-123"), secret);
    assertThat(found.toString()).doesNotContain("leaky-123");
  }

  // ---- the declaration listing ------------------------------------------------------------------

  @Test
  void aSettingStatusListsItsLegacyKeys() {
    Config c = load(Map.of(), NAME, WAIT);
    assertThat(c.statuses()).extracting(SettingStatus::legacyKeys)
        .containsExactly(List.of("old.name", "older.name"), List.of("old.wait"));
  }
}
