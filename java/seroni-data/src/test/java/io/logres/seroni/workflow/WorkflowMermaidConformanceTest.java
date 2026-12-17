package io.logres.seroni.workflow;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.usecase.DispatchJob;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

class WorkflowMermaidConformanceTest {

  @Test
  void mermaidOutputMatchesSharedConformanceVectorByteForByte() throws Exception {
    Path vectorPath = Path.of("..", "..", "conformance", "workflows", "mermaid.json");
    JsonNode root = WorkflowJson.MAPPER.readTree(Files.readString(vectorPath));
    for (JsonNode c : root.get("cases")) {
      WorkflowKind<Map<String, Object>, Map<String, Object>, String> kind =
          WorkflowKind.builder(
                  c.get("workflow").asString(),
                  uncheckedMapClass(),
                  uncheckedMapClass(),
                  String.class)
              .initialState(c.get("initial").asString())
              .build();
      WorkflowSpec<Map<String, Object>, Map<String, Object>, String> spec =
          WorkflowSpec.define(kind, in -> in);
      for (JsonNode st : c.get("states")) {
        StateOptions.Builder ob = StateOptions.builder();
        if (st.has("label") && !st.get("label").isNull()) {
          ob.label(st.get("label").asString());
        }
        if (st.has("transitions")) {
          for (JsonNode t : st.get("transitions")) {
            ob.transitionsTo(t.asString());
          }
        }
        if (st.has("timeoutTarget") && !st.get("timeoutTarget").isNull()) {
          ob.timeoutTarget(st.get("timeoutTarget").asString());
        }
        if (st.has("errorTarget") && !st.get("errorTarget").isNull()) {
          ob.onPermanentFailure(st.get("errorTarget").asString());
        }
        if (st.has("terminal") && st.get("terminal").asBoolean()) {
          ob.terminal();
        }
        String stName = st.get("name").asString();
        String stKind = st.get("kind").asString();
        switch (stKind) {
          case "TX" ->
              spec.txState(stName, ctx -> Transition.complete("ok", ctx.data()), ob.build());
          case "EXTERNAL" ->
              spec.externalState(stName, ctx -> Transition.complete("ok", ctx.data()), ob.build());
          case "WAIT" -> spec.waitState(stName, (m, d) -> WaitSpec.create(), ob.build());
          default -> throw new IllegalStateException("unexpected state kind: " + stKind);
        }
      }
      assertThat(spec.validate()).as("case %s valid", c.get("name").asString()).isEmpty();
      assertThat(spec.mermaid())
          .as("case %s mermaid", c.get("name").asString())
          .isEqualTo(c.get("expected").asString());
    }
  }

  @Test
  void graphValidatorRefusesUnreachableAndUndeclaredTargets() {
    WorkflowKind<String, String, String> kind =
        WorkflowKind.builder("bad-wf", String.class, String.class, String.class)
            .initialState("start")
            .stages(new Stage("s1", "Stage 1"))
            .build();
    WorkflowSpec<String, String, String> spec =
        WorkflowSpec.define(kind, s -> s)
            .txState(
                "start",
                ctx -> Transition.goTo("missing", ctx.data()),
                StateOptions.builder().stage("unknown-stage").transitionsTo("missing").build())
            .txState(
                "orphan",
                ctx -> Transition.complete("ok", ctx.data()),
                StateOptions.builder().terminal().build());

    List<String> probs = spec.validate();
    assertThat(probs).anyMatch(p -> p.contains("missing"));
    assertThat(probs).anyMatch(p -> p.contains("unreachable"));
    assertThat(probs).anyMatch(p -> p.contains("unknown-stage"));
  }

  @Test
  void dispatchJobSupportsPortablePoolAndConnectionCodes() {
    DispatchJob job =
        DispatchJob.builder("orders:workflow:demo", URI.create("https://orders.example.com/fc/dispatch/workflows"))
            .dispatchPoolCode("workflow-pool")
            .connectionCode("orders-conn")
            .build();
    assertThat(job.dispatchPoolCode()).isEqualTo("workflow-pool");
    assertThat(job.connectionCode()).isEqualTo("orders-conn");

    assertThatThrownBy(
            () ->
                DispatchJob.builder("orders:workflow:demo", URI.create("https://orders.example.com/hook"))
                    .dispatchPoolId("pool123")
                    .dispatchPoolCode("workflow-pool")
                    .build())
        .isInstanceOf(IllegalArgumentException.class)
        .hasMessageContaining("mutually exclusive");

    assertThatThrownBy(
            () ->
                DispatchJob.builder("orders:workflow:demo", URI.create("https://orders.example.com/hook"))
                    .connectionId("conn123")
                    .connectionCode("orders-conn")
                    .build())
        .isInstanceOf(IllegalArgumentException.class)
        .hasMessageContaining("mutually exclusive");
  }

  @SuppressWarnings("unchecked")
  private static Class<Map<String, Object>> uncheckedMapClass() {
    return (Class<Map<String, Object>>) (Class<?>) Map.class;
  }
}
