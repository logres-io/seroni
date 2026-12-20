package io.logres.seroni.flowcatalyst;

import io.logres.seroni.push.Pushes;
import io.logres.seroni.push.Rule;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * The platform half of push (push contract section 18): the topic rules a service declared and the
 * JWKS of its {@code push.ticket.key} go to the platform's push gateway, which applies the rules
 * and verifies the tickets the service mints with the keys. The category is {@link
 * DefinitionSync.Category#PUSH}, after the definitions: {@code POST
 * /api/applications/{application}/push/sync}, body {@code {"rules":[{"pattern","requires",
 * "public"}],"keys":<JWKS>}}, a declarative full replace. A dry run lists the patterns and sends
 * nothing. The private seeds never leave the application.
 *
 * <p>Hand the module to {@code FlowCatalyst.Builder#pushes}; without it the sync does nothing for
 * push. With the flowcatalyst module disabled the rules are not synced (one warning at start-up).
 */
public final class PlatformPush {

  private static final JsonMapper MAPPER = JsonMapper.builder().build();

  private PlatformPush() {}

  /**
   * The sync's request body.
   *
   * @param pushes the push module
   * @return {@code rules} and {@code keys}, in that order
   */
  static Map<String, Object> body(Pushes pushes) {
    List<Map<String, Object>> rules = new ArrayList<>();
    for (Rule r : pushes.rules()) {
      Map<String, Object> m = new LinkedHashMap<>();
      m.put("pattern", r.pattern());
      m.put("requires", r.required());
      m.put("public", r.isOpen());
      rules.add(m);
    }
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("rules", rules);
    body.put("keys", MAPPER.readTree(pushes.jwks()));
    return body;
  }

  /** Syncs the rules and keys as {@link DefinitionSync.Category#PUSH}. */
  static CategoryResult syncCategory(PlatformClient client, Pushes pushes, DefinitionSync.Mode mode) {
    List<String> patterns = pushes.rules().stream().map(Rule::pattern).toList();
    if (mode == DefinitionSync.Mode.DRY_RUN) {
      return new CategoryResult(
          DefinitionSync.Category.PUSH, CategoryResult.Outcome.WOULD_SYNC, patterns.size(), 0, 0, 0, patterns, null);
    }
    try {
      JsonNode out = client.http().call("POST", client.appPath() + "/push/sync", Map.of(), body(pushes));
      List<String> synced = new ArrayList<>();
      JsonNode sp = out.get("syncedPatterns");
      if (sp != null && sp.isArray()) {
        for (JsonNode n : sp) {
          if (n.isString()) {
            synced.add(n.asString());
          }
        }
      }
      JsonNode counts = out.path("rules");
      return new CategoryResult(
          DefinitionSync.Category.PUSH,
          CategoryResult.Outcome.SYNCED,
          patterns.size(),
          counts.path("created").asInt(0),
          counts.path("updated").asInt(0),
          counts.path("deleted").asInt(0),
          synced.isEmpty() ? patterns : synced,
          null);
    } catch (RuntimeException e) {
      String msg = e.getMessage();
      return new CategoryResult(
          DefinitionSync.Category.PUSH,
          CategoryResult.Outcome.FAILED,
          patterns.size(),
          0,
          0,
          0,
          List.of(),
          msg == null ? e.getClass().getSimpleName() : msg);
    }
  }
}
