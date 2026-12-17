package io.logres.seroni.flowcatalyst.processmanager;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.Duration;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

class ProcessManagerSpecTest {

  record OrderState(String orderId, long totalCents) {}
  record OrderReleased(String orderId, long totalCents) {}
  record OrderPicked(String orderId) {}
  record OrderCancelled(String orderId) {}
  record PickCmd(String orderId) {}
  record QaReq(String orderId, String ticketId) {}

  private static ProcessManagerSpec<OrderState> buildAcmeSpec() {
    return ProcessManagerSpec.builder("acme-int:fulfil:acme-qa-fulfilment", OrderState.class)
        .name("Acme QA-Hold Fulfilment")
        .scenario("fulfil:orders:fulfilment-lifecycle")
        .clientScoped("acme")
        .initialState("awaiting_pick")
        .stage("picking", "Picking")
        .stage("qa", "QA Inspection")
        .state("awaiting_pick", "picking", new ProcessManagerSpec.TimeoutDef(Duration.ofHours(4), "escalated", "pick SLA 4h"))
        .state("qa_hold", "qa", null)
        .state("escalated")
        .terminal("completed", ProcessManagerSpec.TerminalOutcome.COMPLETED)
        .terminal("cancelled", ProcessManagerSpec.TerminalOutcome.CANCELLED)
        .dispatchTarget("warehouse:pick-order", "warehouse-app")
        .dispatchTarget("acme-int:request-qa", "acme-qa")
        .dispatchTarget("warehouse:cancel-pick", "warehouse-app")
        .onEvent("fulfil:orders:order:released", OrderReleased.class)
            .startIfMissing()
            .correlate("order_id", "$.orderId")
            .transitionsTo("awaiting_pick")
            .emits("warehouse:pick-order")
            .handle((inst, ev) -> ProcessDecision.goTo("awaiting_pick", new OrderState(ev.orderId(), ev.totalCents()))
                .dispatch("warehouse:pick-order", new PickCmd(ev.orderId()), ev.orderId())
                .build())
        .onEvent("warehouse:picking:order:picked", OrderPicked.class)
            .from("awaiting_pick", "escalated")
            .deferIfMissing(Duration.ofMinutes(10))
            .correlate("order_id", "$.orderId")
            .transitionsTo("qa_hold", "completed")
            .emits("acme-int:request-qa")
            .handle((inst, ev) -> {
              OrderState st = inst.data();
              if (st != null && st.totalCents() >= 100_000) {
                String ticket = "QA-" + ev.orderId();
                return ProcessDecision.goTo("qa_hold", st)
                    .bindKey("qa_ticket_id", ticket)
                    .dispatch("acme-int:request-qa", new QaReq(ev.orderId(), ticket), ev.orderId())
                    .build();
              }
              return ProcessDecision.goTo("completed", st).build();
            })
        .onAnyActive("fulfil:orders:order:cancelled", OrderCancelled.class)
            .correlate("order_id", "$.orderId")
            .transitionsTo("cancelled")
            .emits("warehouse:cancel-pick")
            .handle((inst, ev) -> ProcessDecision.goTo("cancelled", inst.data())
                .dispatch("warehouse:cancel-pick", new PickCmd(ev.orderId()), ev.orderId())
                .build())
        .build();
  }

  @Test
  void buildsDescribeEntryDeterministicMermaidAndHandlesDecisions() throws Exception {
    var spec = buildAcmeSpec();
    assertThat(spec.mermaid()).startsWith("stateDiagram-v2\n");
    assertThat(spec.mermaid()).contains("[*] --> awaiting_pick");
    assertThat(spec.mermaid()).contains("completed --> [*]");
    for (String line : spec.mermaid().split("\n")) {
      int sep = line.indexOf(" : ");
      if (sep >= 0) {
        assertThat(line.substring(sep + 3)).doesNotContain("->");
      }
    }

    var mapper = new ObjectMapper();
    String descJson = spec.toDescribeEntryJson("/pm/acme-qa-fulfilment");
    JsonNode desc = mapper.readTree(descJson);
    assertThat(desc.get("endpointPath").asText()).isEqualTo("/pm/acme-qa-fulfilment");
    assertThat(desc.get("graph").get("scenarioCode").asText()).isEqualTo("fulfil:orders:fulfilment-lifecycle");
    assertThat(desc.get("graph").get("availability").asText()).isEqualTo("CLIENT_SCOPED");

    // 1. Start event
    String startRespJson = spec.handleJson("""
        {
          "protocolVersion": 1,
          "processCode": "acme-int:fulfil:acme-qa-fulfilment",
          "processVersion": 1,
          "scenarioCode": "fulfil:orders:fulfilment-lifecycle",
          "instance": {
            "id": "pmi_0H8TEST000001",
            "clientId": "clt_0H8ACME000001",
            "isNew": true,
            "state": "awaiting_pick",
            "version": 1,
            "correlationId": "cor_1",
            "keys": {"order_id": "ORD-1"},
            "flags": []
          },
          "trigger": {
            "kind": "EVENT",
            "eventId": "evn_1",
            "eventType": "fulfil:orders:order:released",
            "data": {"orderId": "ORD-1", "totalCents": 250000}
          }
        }
        """);
    JsonNode startResp = mapper.readTree(startRespJson);
    assertThat(startResp.get("outcome").asText()).isEqualTo("TRANSITION");
    assertThat(startResp.get("nextState").asText()).isEqualTo("awaiting_pick");
    assertThat(startResp.get("dispatchJobs").get(0).get("code").asText()).isEqualTo("warehouse:pick-order");

    // 2. Picked event for high-value order routes to qa_hold and dynamically binds qa_ticket_id
    String pickedRespJson = spec.handleJson("""
        {
          "protocolVersion": 1,
          "processCode": "acme-int:fulfil:acme-qa-fulfilment",
          "processVersion": 1,
          "instance": {
            "id": "pmi_0H8TEST000001",
            "clientId": "clt_0H8ACME000001",
            "isNew": false,
            "state": "awaiting_pick",
            "version": 2,
            "correlationId": "cor_1",
            "keys": {"order_id": "ORD-1"},
            "flags": [],
            "data": {"orderId": "ORD-1", "totalCents": 250000}
          },
          "trigger": {
            "kind": "EVENT",
            "eventId": "evn_2",
            "eventType": "warehouse:picking:order:picked",
            "data": {"orderId": "ORD-1"}
          }
        }
        """);
    JsonNode pickedResp = mapper.readTree(pickedRespJson);
    assertThat(pickedResp.get("nextState").asText()).isEqualTo("qa_hold");
    assertThat(pickedResp.get("bindKeys").get("qa_ticket_id").asText()).isEqualTo("QA-ORD-1");
    assertThat(pickedResp.get("dispatchJobs").get(0).get("code").asText()).isEqualTo("acme-int:request-qa");
  }

  @Test
  void rejectsUnreachableStatesAtBuildTime() {
    assertThatThrownBy(() -> ProcessManagerSpec.builder("app:sub:bad", OrderState.class)
        .name("Bad")
        .initialState("start")
        .state("start")
        .state("orphan")
        .terminal("done", ProcessManagerSpec.TerminalOutcome.COMPLETED)
        .onEvent("app:sub:agg:started", OrderReleased.class)
            .startIfMissing()
            .correlate("id", "$.orderId")
            .transitionsTo("done")
            .handle((i, e) -> ProcessDecision.<OrderState>goTo("done", null).build())
        .build())
        .isInstanceOf(IllegalStateException.class)
        .hasMessageContaining("unreachable states: orphan");
  }
}
