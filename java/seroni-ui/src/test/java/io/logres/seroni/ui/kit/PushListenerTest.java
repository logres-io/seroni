package io.logres.seroni.ui.kit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import gg.jte.Content;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/**
 * push-listener.md, Checks, and the two modes of the components that hold a listener (long-run.md,
 * "Two ways to stay live"). The fixtures hold the accepted cases ({@code FixtureConformanceTest}); a
 * fixture cannot express a refusal, so the refusals are here, and the loopback lists are Go's
 * ({@code TestLoopbackPushGatewayOrigin}).
 */
class PushListenerTest {

  private static String html(Content c) {
    return Markup.render(c);
  }

  private static void refused(Content c, String message) {
    Throwable root = catchThrowable(() -> html(c));
    assertThat(root).as("rendering must be refused").isNotNull();
    while (root.getCause() != null) {
      root = root.getCause();
    }
    assertThat(root).isInstanceOf(IllegalArgumentException.class).hasMessageContaining(message);
  }

  private static Props.PushListener listener(String gateway, List<String> topics, String ticket, String event, String refresh, boolean allowLoopback) {
    return new Props.PushListener("orders-live", gateway, topics, ticket, event, refresh, allowLoopback);
  }

  private static Props.PushListener ok() {
    return listener("https://platform.example.com/api", List.of("orders:board"), "/ui/push/ticket", null, "/orders", false);
  }

  private static Props.PushListener with(Props.PushListener p, String gateway, List<String> topics, String ticket, String event, String refresh) {
    return new Props.PushListener(p.id(), gateway, topics, ticket, event, refresh, p.allowLoopback());
  }

  @Test
  void theElementRendersNothingVisibleAndNothingSensitive() {
    String out = html(Kit.pushListener(ok()));
    assertThat(out)
        .isEqualTo(
            "<fc-push id=\"orders-live\" hidden data-gateway=\"https://platform.example.com/api\" data-topics=\"orders:board\""
                + " data-ticket-url=\"/ui/push/ticket\" data-event=\"fc-push\" data-refresh-url=\"/orders\""
                + " data-on:fc-push=\"@get(el.dataset.refreshUrl)\"></fc-push>");
    // without a refresh path the element only dispatches its event
    assertThat(html(Kit.pushListener(with(ok(), "https://platform.example.com/api", List.of("orders:board"), "/ui/push/ticket", null, null))))
        .doesNotContain("data-refresh-url")
        .doesNotContain("data-on:");
  }

  @Test
  void aGatewayOutsideTheRuleIsRefused() {
    for (String bad :
        new String[] {
          "", "platform.example.com/api", "/api", "https://platform.example.com/api/", "https://platform.example.com/api?x=1",
          "https://*.example.com/api", "https://user@platform.example.com/api", "https://Platform.example.com/api",
          "https://platform.example.com:0/api", "https://platform.example.com:65536/api", "https://platform.example.com#x",
          "https://platform.example.com/api; script-src *", "wss://platform.example.com/api", "http://platform.example.com/api",
          "https://platform.example.com//api", "https://platform.example.com/a.b", "https://[::1]:8443/api",
        }) {
      refused(Kit.pushListener(with(ok(), bad, List.of("orders:board"), "/ui/push/ticket", null, "/orders")), "invalid push gateway");
    }
    // the origin is the part before the path
    assertThat(Props.PushListener.gatewayOrigin("https://logres.example.com:8443/tenants/acme_1/api")).isEqualTo("https://logres.example.com:8443");
    assertThat(Props.PushListener.gatewayOrigin("https://platform.example.com")).isEqualTo("https://platform.example.com");
    assertThat(Props.PushListener.gatewayOrigin("http://localhost:8080/api")).isNull();
  }

  private static final Map<String, String> LOOPBACK_ACCEPTED =
      Map.of(
          "http://localhost/api", "http://localhost",
          "http://localhost:8080/api", "http://localhost:8080",
          "http://localhost:8080", "http://localhost:8080",
          "http://127.0.0.1:8080/api", "http://127.0.0.1:8080",
          "http://127.0.0.1/api", "http://127.0.0.1",
          "http://localhost:65535/tenants/acme_1/api", "http://localhost:65535",
          "http://localhost:1/api", "http://localhost:1");

  private static final List<String> LOOPBACK_REFUSED =
      List.of(
          "", "http://", "http:///api", "localhost:8080/api", "//localhost:8080/api",
          "https://localhost:8080/api", // an https gateway, not a loopback one
          "http://[::1]:8080/api", "http://[::1]/api", "http://::1/api", "http://[0:0:0:0:0:0:0:1]:8080/api",
          "http://platform.example.com/api", "http://localhost.example.com/api", "http://sub.localhost:8080/api",
          "http://127.0.0.2:8080/api", "http://127.1:8080/api", "http://0.0.0.0:8080/api", "http://10.0.0.1:8080/api",
          "http://2130706433:8080/api", "http://0x7f.0.0.1:8080/api", "http://127.0.0.1.example.com/api",
          "http://Localhost:8080/api", "HTTP://localhost:8080/api", "http://LOCALHOST/api",
          "http://localhost:0/api", "http://localhost:65536/api", "http://localhost:99999/api", "http://localhost:/api", "http://localhost:80a/api",
          "http://localhost:8080/", "http://localhost:8080/api/", "http://localhost:8080//api", "http://localhost:8080/api?x=1",
          "http://localhost:8080/api#x", "http://localhost:8080/a.b", "http://localhost:8080/a b",
          "http://user@localhost:8080/api", "http://user:pw@localhost:8080/api", "http://localhost@evil.example/api",
          "http://localhost:8080/api http://evil.example", "http://localhost:8080/api'; script-src *",
          " http://localhost:8080/api", "http://localhost:8080/api\n", "ws://localhost:8080/api");

  @Test
  void aLoopbackGatewayIsTakenOnlyWithAllowLoopbackAndNothingElseOverPlainHttp() {
    for (Map.Entry<String, String> e : LOOPBACK_ACCEPTED.entrySet()) {
      String in = e.getKey();
      assertThat(Props.PushListener.loopbackGatewayOrigin(in)).as(in).isEqualTo(e.getValue());
      // it is never a gateway without the choice
      assertThat(Props.PushListener.gatewayOrigin(in)).as(in).isNull();
      refused(
          Kit.pushListener(listener(in, List.of("orders:board"), "/ui/push/ticket", null, null, false)),
          "only with allowLoopback");
      assertThat(html(Kit.pushListener(listener(in, List.of("orders:board"), "/ui/push/ticket", null, null, true))))
          .as(in)
          .contains(" data-gateway=\"" + in + "\" ");
    }
    for (String in : LOOPBACK_REFUSED) {
      assertThat(Props.PushListener.loopbackGatewayOrigin(in)).as(in).isNull();
      if (Props.PushListener.gatewayOrigin(in) != null) {
        continue; // an https gateway is rendered with or without the choice
      }
      refused(
          Kit.pushListener(listener(in, List.of("orders:board"), "/ui/push/ticket", null, null, true)),
          "invalid push gateway");
    }
    // the choice takes nothing away: an https gateway is still a gateway
    assertThat(html(Kit.pushListener(listener("https://platform.example.com/api", List.of("orders:board"), "/ui/push/ticket", null, null, true))))
        .contains(" data-gateway=\"https://platform.example.com/api\" ");
  }

  @Test
  void aTopicOutsideTheRuleIsRefused() {
    String ticket = "/ui/push/ticket";
    String gw = "https://platform.example.com/api";
    refused(Kit.pushListener(listener(gw, List.of(), ticket, null, null, false)), "1 to 100 topics");
    List<String> many = new ArrayList<>();
    for (int i = 0; i <= 100; i++) {
      many.add("orders:t" + i);
    }
    refused(Kit.pushListener(listener(gw, many, ticket, null, null, false)), "1 to 100 topics");
    assertThat(many.subList(0, 100)).hasSize(100);
    assertThat(html(Kit.pushListener(listener(gw, many.subList(0, 100), ticket, null, null, false)))).contains("data-topics=\"orders:t0 orders:t1 ");
    refused(Kit.pushListener(listener(gw, List.of("orders:board", "orders:board"), ticket, null, null, false)), "named twice");
    for (String bad :
        new String[] {
          "", "orders", "Orders:board", "orders:", "orders::x", "orders:{id}", "orders:*", "orders:board:*", "orders:a b",
          "1orders:x", "orders:x\"y", "orders:" + "x".repeat(250),
        }) {
      refused(Kit.pushListener(listener(gw, List.of(bad), ticket, null, null, false)), "invalid push topic");
    }
    // the longest topic is 255 characters
    String longest = "orders:" + "x".repeat(255 - "orders:".length());
    assertThat(longest).hasSize(255);
    assertThat(html(Kit.pushListener(listener(gw, List.of(longest), ticket, null, null, false)))).contains("data-topics=\"" + longest + "\"");
    assertThat(Props.PushListener.validTopic(longest + "x")).isFalse();
  }

  @Test
  void thePathsAndTheEventNameAreChecked() {
    String gw = "https://platform.example.com/api";
    for (String bad : new String[] {"ui/push/ticket", "//evil.example", "/ui/push/ticket?x=1", "/a b", "/x');alert(1);('", "https://evil.example/x", "/a\\b"}) {
      refused(Kit.pushListener(listener(gw, List.of("orders:board"), bad, null, null, false)), "invalid path");
      // the refresh path is the one a Datastar @get fetches: a non-local path is refused, so is a path a request could leave the site by
      refused(Kit.pushListener(listener(gw, List.of("orders:board"), "/ui/push/ticket", null, bad, false)), "invalid path");
    }
    refused(Kit.pushListener(listener(gw, List.of("orders:board"), "", null, null, false)), "invalid path");
    for (String bad : new String[] {"click", "Fc-Push", "fc_push", "-fc", "fc-", "datastar-fetch", "a-b-" + "c".repeat(62), "fc push"}) {
      refused(Kit.pushListener(listener(gw, List.of("orders:board"), "/ui/push/ticket", bad, null, false)), "invalid push event name");
    }
    String longest = "a-" + "b".repeat(62);
    assertThat(longest).hasSize(64);
    assertThat(html(Kit.pushListener(listener(gw, List.of("orders:board"), "/ui/push/ticket", longest, "/orders", false))))
        .contains("data-event=\"" + longest + "\"")
        .contains("data-on:" + longest + "=\"@get(el.dataset.refreshUrl)\"");
    refused(Kit.pushListener(new Props.PushListener("1live", gw, List.of("orders:board"), "/ui/push/ticket", null, null, false)), "invalid element id");
  }

  // ---- the components that hold a listener (long-run.md, "Two ways to stay live") ------------

  private static Props.LongRun run(String state, String live, String gateway, String topic, String ticket, String refresh, boolean loopback) {
    return new Props.LongRun(
        "long-run-r1", "Orders export", state, 3, 10, false, false, null, null, null, null, live, gateway, topic, ticket, refresh, loopback, null);
  }

  private static final String GW = "https://platform.example.com/api";
  private static final String TOPIC = "orders:long-run:prn_1:r1";

  @Test
  void aRunIsLiveInOneWayAndTheGatewayPropsComeTogether() {
    String stream = html(Kit.longRun(run("RUNNING", "/ui/long-runs/r1/live", null, null, null, null, false)));
    assertThat(stream).contains("data-live-url=\"/ui/long-runs/r1/live\"").doesNotContain("fc-push");
    String gateway = html(Kit.longRun(run("RUNNING", null, GW, TOPIC, "/ui/push/ticket", "/ui/long-runs/r1/refresh", false)));
    assertThat(gateway)
        .contains("><fc-push id=\"long-run-r1-push\" hidden data-gateway=\"" + GW + "\" data-topics=\"" + TOPIC + "\"")
        .contains("data-refresh-url=\"/ui/long-runs/r1/refresh\"")
        .doesNotContain("data-live-url")
        .doesNotContain("data-init");
    // a final state renders neither, whatever was given
    for (String state : new String[] {"SUCCEEDED", "FAILED", "CANCELLED"}) {
      assertThat(html(Kit.longRun(run(state, null, GW, TOPIC, "/ui/push/ticket", "/ui/long-runs/r1/refresh", false)))).as(state).doesNotContain("fc-push");
    }
    // some of the four without the others, or any of them with live, is refused in every state
    String[][] partial = {
      {GW, null, null, null}, {null, TOPIC, null, null}, {null, null, "/ui/push/ticket", null}, {null, null, null, "/ui/long-runs/r1/refresh"},
      {GW, TOPIC, "/ui/push/ticket", null}, {GW, TOPIC, null, "/ui/long-runs/r1/refresh"}, {null, TOPIC, "/ui/push/ticket", "/ui/long-runs/r1/refresh"},
    };
    for (String state : new String[] {"RUNNING", "SUCCEEDED"}) {
      for (String[] p : partial) {
        refused(Kit.longRun(run(state, null, p[0], p[1], p[2], p[3], false)), "given together or not at all");
      }
      refused(Kit.longRun(run(state, "/ui/long-runs/r1/live", GW, TOPIC, "/ui/push/ticket", "/ui/long-runs/r1/refresh", false)), "not both");
      refused(Kit.longRun(run(state, null, GW, "orders:{run}", "/ui/push/ticket", "/ui/long-runs/r1/refresh", false)), "invalid push topic");
      refused(Kit.longRun(run(state, null, "http://platform.example.com/api", TOPIC, "/ui/push/ticket", "/ui/long-runs/r1/refresh", false)), "invalid push gateway");
      refused(Kit.longRun(run(state, null, GW, TOPIC, "//evil.example", "/ui/long-runs/r1/refresh", false)), "invalid path");
    }
  }

  @Test
  void theComponentsPassTheLoopbackChoiceOn() {
    String loopback = "http://localhost:8080/api";
    refused(Kit.longRun(run("RUNNING", null, loopback, TOPIC, "/ui/push/ticket", "/ui/long-runs/r1/refresh", false)), "only with allowLoopback");
    refused(Kit.longRun(run("SUCCEEDED", null, loopback, TOPIC, "/ui/push/ticket", "/ui/long-runs/r1/refresh", false)), "only with allowLoopback");
    assertThat(html(Kit.longRun(run("RUNNING", null, loopback, TOPIC, "/ui/push/ticket", "/ui/long-runs/r1/refresh", true))))
        .contains("<fc-push id=\"long-run-r1-push\" hidden data-gateway=\"" + loopback + "\" ");
  }

  private static Props.WorkflowProgress workflow(String state, String live, String gateway, String topic, String ticket, String refresh, boolean loopback) {
    return new Props.WorkflowProgress("wf-r1", "Fulfilment", state, null, null, null, live, gateway, topic, ticket, refresh, loopback, null);
  }

  @Test
  void aWorkflowRunIsLiveInTheSameTwoWays() {
    String topic = "orders:workflow:r1";
    String stream = html(Kit.workflowProgress(workflow("RUNNING", "/ui/workflows/r1/live", null, null, null, null, false)));
    assertThat(stream).contains("data-live-url=\"/ui/workflows/r1/live\"").doesNotContain("fc-push");
    String gateway = html(Kit.workflowProgress(workflow("WAITING", null, GW, topic, "/ui/push/ticket", "/ui/workflows/r1/refresh", false)));
    assertThat(gateway)
        .contains("><fc-push id=\"wf-r1-push\" hidden data-gateway=\"" + GW + "\" data-topics=\"" + topic + "\"")
        .contains("data-refresh-url=\"/ui/workflows/r1/refresh\"")
        .doesNotContain("data-live-url");
    for (String state : new String[] {"COMPLETED", "FAILED", "CANCELLED"}) {
      assertThat(html(Kit.workflowProgress(workflow(state, null, GW, topic, "/ui/push/ticket", "/ui/workflows/r1/refresh", false)))).as(state).doesNotContain("fc-push");
    }
    refused(Kit.workflowProgress(workflow("RUNNING", null, GW, null, null, null, false)), "given together or not at all");
    refused(Kit.workflowProgress(workflow("COMPLETED", "/ui/workflows/r1/live", GW, topic, "/ui/push/ticket", "/ui/workflows/r1/refresh", false)), "not both");
    refused(Kit.workflowProgress(workflow("RUNNING", null, "http://localhost:8080/api", topic, "/ui/push/ticket", "/ui/workflows/r1/refresh", false)), "only with allowLoopback");
    assertThat(html(Kit.workflowProgress(workflow("RUNNING", null, "http://localhost:8080/api", topic, "/ui/push/ticket", "/ui/workflows/r1/refresh", true))))
        .contains("data-gateway=\"http://localhost:8080/api\"");
  }
}
