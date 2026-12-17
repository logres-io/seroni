package io.logres.seroni.flags;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.flags.FlagDefinition.Governance;
import io.logres.seroni.flags.FlagDefinition.Lifecycle;
import io.logres.seroni.flags.FlagDefinition.ValueType;
import io.logres.seroni.flags.FlagModel.Clause;
import io.logres.seroni.flags.FlagModel.ClientExposedSnapshot;
import io.logres.seroni.flags.FlagModel.ClientOverride;
import io.logres.seroni.flags.FlagModel.FlagSnapshot;
import io.logres.seroni.flags.FlagModel.FlagState;
import io.logres.seroni.flags.FlagModel.Op;
import io.logres.seroni.flags.FlagModel.Rollout;
import io.logres.seroni.flags.FlagModel.Rule;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.json.JsonMapper;

/** Executes every language-neutral conformance vector in {@code conformance/flags/evaluation.json}. */
final class FlagsConformanceTest {

  private static final ObjectMapper MAPPER = JsonMapper.builder().build();

  @Test
  void allConformanceVectorsPass() throws Exception {
    Path path = Path.of("../../conformance/flags/evaluation.json");
    JsonNode root = MAPPER.readTree(Files.readString(path));

    for (JsonNode kc : root.get("keyCases")) {
      String key = kc.get("key").asString();
      boolean expected = kc.get("valid").asBoolean();
      assertThat(FlagDefinition.isValidKey(key)).as("key=%s", key).isEqualTo(expected);
    }

    for (JsonNode vc : root.get("enumValueCases")) {
      String val = vc.get("value").asString();
      boolean expected = vc.get("valid").asBoolean();
      assertThat(FlagDefinition.isValidEnumValue(val)).as("enumVal=%s", val).isEqualTo(expected);
    }

    for (JsonNode tc : root.get("evalCases")) {
      String name = tc.get("name").asString();
      FlagDefinition def = parseDef(tc.get("flag"));
      FlagState state = tc.get("state").isNull() ? null : parseState(tc.get("state"));
      EvalContext ec = parseEvalCtx(tc.get("evalCtx"));
      JsonNode exp = tc.get("expect");

      EvalResult<Object> got = FlagEvaluator.evaluate(def, state, ec);
      assertThat(got.value()).as("case=%s value", name).isEqualTo(jsonScalar(exp.get("value")));
      assertThat(got.reason().name()).as("case=%s reason", name).isEqualTo(exp.get("reason").asString());
      assertThat(got.ruleId()).as("case=%s ruleId", name).isEqualTo(exp.get("ruleId").asString());
    }

    for (JsonNode ecNode : root.get("exposedCases")) {
      String name = ecNode.get("name").asString();
      List<FlagDefinition> defs = new ArrayList<>();
      for (JsonNode f : ecNode.get("flags")) {
        defs.add(parseDef(f));
      }
      JsonNode snapNode = ecNode.get("snapshot");
      List<FlagState> states = new ArrayList<>();
      for (JsonNode s : snapNode.get("flags")) {
        states.add(parseState(s));
      }
      FlagSnapshot snap = new FlagSnapshot(null, snapNode.get("revision").asString(), states);
      Flags flags =
          new Flags(
              defs,
              since -> Optional.of(snap),
              null,
              "test",
              InstantSource.system(),
              null,
              Flags.DEFAULT_POLL_INTERVAL,
              Flags.DEFAULT_STALE_THRESHOLD);
      flags.refresh();
      ClientExposedSnapshot got = flags.evaluateClientExposed(parseEvalCtx(ecNode.get("evalCtx")));
      assertThat(got.revision()).as("case=%s revision", name).isEqualTo(snap.revision());
      Map<String, Object> expectedMap = new LinkedHashMap<>();
      ecNode.get("expect").properties().forEach(e -> expectedMap.put(e.getKey(), jsonScalar(e.getValue())));
      assertThat(got.flags()).as("case=%s flags", name).isEqualTo(expectedMap);
    }
  }

  private static FlagDefinition parseDef(JsonNode n) {
    ValueType vt = ValueType.valueOf(n.get("valueType").asString());
    List<String> allowed = new ArrayList<>();
    if (n.has("allowedValues") && n.get("allowedValues").isArray()) {
      for (JsonNode a : n.get("allowedValues")) {
        allowed.add(a.asString());
      }
    }
    boolean defBool = vt == ValueType.BOOL && n.get("defaultValue").asBoolean();
    String defEnum = vt == ValueType.ENUM ? n.get("defaultValue").asString() : "";
    boolean expose = n.has("exposeToClient") && n.get("exposeToClient").asBoolean();
    return new FlagDefinition(
        n.get("key").asString(),
        vt,
        allowed,
        defBool,
        defEnum,
        "",
        Lifecycle.RELEASE,
        Governance.OPERATORS_ONLY,
        expose,
        null);
  }

  private static FlagState parseState(JsonNode n) {
    ValueType vt = ValueType.valueOf(n.get("valueType").asString());
    boolean killed = n.has("killed") && n.get("killed").asBoolean();
    @Nullable Object defVal = n.has("defaultValue") && !n.get("defaultValue").isNull() ? jsonScalar(n.get("defaultValue")) : null;
    String salt = n.has("salt") && !n.get("salt").isNull() ? n.get("salt").asString() : "";
    List<Rule> rules = parseRules(n.get("rules"));
    Map<String, ClientOverride> overrides = new LinkedHashMap<>();
    if (n.has("clientOverrides") && n.get("clientOverrides").isObject()) {
      n.get("clientOverrides")
          .properties()
          .forEach(
              e -> {
                JsonNode ov = e.getValue();
                @Nullable String alias = ov.has("clientIdentifier") && !ov.get("clientIdentifier").isNull() ? ov.get("clientIdentifier").asString() : null;
                boolean locked = ov.has("locked") && ov.get("locked").asBoolean();
                @Nullable Object val = ov.has("value") && !ov.get("value").isNull() ? jsonScalar(ov.get("value")) : null;
                overrides.put(e.getKey(), new ClientOverride(alias, locked, val, parseRules(ov.get("subRules"))));
              });
    }
    return new FlagState(n.get("key").asString(), vt, killed, defVal, salt, rules, overrides);
  }

  private static List<Rule> parseRules(@Nullable JsonNode arr) {
    if (arr == null || !arr.isArray()) {
      return List.of();
    }
    List<Rule> out = new ArrayList<>();
    for (JsonNode r : arr) {
      List<Clause> clauses = new ArrayList<>();
      if (r.has("clauses") && r.get("clauses").isArray()) {
        for (JsonNode c : r.get("clauses")) {
          List<String> vals = new ArrayList<>();
          for (JsonNode v : c.get("values")) {
            vals.add(v.asString());
          }
          Op op = Op.parse(c.get("op").asString());
          assertThat(op).isNotNull();
          clauses.add(new Clause(c.get("attribute").asString(), op, vals));
        }
      }
      @Nullable Rollout rollout = null;
      if (r.has("rollout") && r.get("rollout").isObject()) {
        JsonNode ro = r.get("rollout");
        String by = ro.has("bucketBy") && !ro.get("bucketBy").isNull() ? ro.get("bucketBy").asString() : null;
        rollout = new Rollout(ro.get("percent").asInt(), by);
      }
      Object val = jsonScalar(r.get("value"));
      assertThat(val).isNotNull();
      out.add(new Rule(r.get("id").asString(), clauses, rollout, val));
    }
    return out;
  }

  private static EvalContext parseEvalCtx(JsonNode n) {
    String client = n.get("client").asString();
    @Nullable String principal = n.has("principal") && !n.get("principal").isNull() ? n.get("principal").asString() : null;
    @Nullable String kind = n.has("principalKind") && !n.get("principalKind").isNull() ? n.get("principalKind").asString() : null;
    @Nullable String tier = n.has("tier") && !n.get("tier").isNull() ? n.get("tier").asString() : null;
    List<String> roles = new ArrayList<>();
    if (n.has("roles") && n.get("roles").isArray()) {
      for (JsonNode r : n.get("roles")) {
        roles.add(r.asString());
      }
    }
    Map<String, String> attrs = new LinkedHashMap<>();
    if (n.has("attrs") && n.get("attrs").isObject()) {
      n.get("attrs").properties().forEach(e -> attrs.put(e.getKey(), e.getValue().asString()));
    }
    return new EvalContext(client, principal, kind, tier, roles, attrs);
  }

  private static @Nullable Object jsonScalar(JsonNode n) {
    if (n == null || n.isNull()) {
      return null;
    }
    if (n.isBoolean()) {
      return n.asBoolean();
    }
    if (n.isString()) {
      return n.asString();
    }
    return n.toString();
  }
}
