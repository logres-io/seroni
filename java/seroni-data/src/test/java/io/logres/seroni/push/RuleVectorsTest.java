package io.logres.seroni.push;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.conformance.Conformance;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * The {@code rules} cases of {@code conformance/push/topics.json} (push contract section 18 item 9,
 * amended 2026-12-18) against {@link Rule#allows}: the evaluation a service applies in the endpoint
 * that mints a ticket, which the mint itself does not.
 */
class RuleVectorsTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();

  @Test
  void everyRuleCaseIsAllowedOrRefusedAsTheVectorSays() {
    JsonNode cases = JSON.readTree(Conformance.file("push/topics.json")).path("rules");
    assertThat(cases.size()).as("rule cases").isGreaterThan(10);
    for (JsonNode c : cases) {
      JsonNode r = c.path("rule");
      String pattern = r.path("pattern").asString();
      List<String> requires = new ArrayList<>();
      r.path("requires").forEach(x -> requires.add(x.asString()));
      Rule rule = r.path("public").asBoolean(false) ? Rule.open(pattern) : Rule.of(pattern, requires.toArray(String[]::new));
      Context context = null;
      JsonNode cx = c.path("context");
      if (!cx.isNull() && !cx.isMissingNode()) {
        context = Context.of(new ClientId(cx.path("client").asString()));
        if (!cx.path("principal").isNull()) {
          context = context.withPrincipal(new PrincipalId(cx.path("principal").asString()));
        }
        HashSet<String> held = new HashSet<>();
        cx.path("permissions").forEach(x -> held.add(x.asString()));
        context = context.withPermissions(held);
      }
      String topic = c.path("topic").asString();
      if (context != null) { // the checked mint always has a context: a request without one is 401 first
        assertThat(Pushes.allowedByAny(List.of(rule), context, topic))
            .as("%s with %s for %s (the checked mint's function)", pattern, cx, topic)
            .isEqualTo(c.path("allowed").asBoolean());
      }
      assertThat(rule.allows(context, topic))
          .as("%s with %s for %s", pattern, cx, topic)
          .isEqualTo(c.path("allowed").asBoolean());
    }
  }
}
