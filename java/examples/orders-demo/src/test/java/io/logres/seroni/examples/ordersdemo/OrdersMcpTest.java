package io.logres.seroni.examples.ordersdemo;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.auth.AuthTesting;
import io.logres.seroni.auth.TestOidcProvider;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.flowcatalyst.FakePlatform;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.mcp.McpTesting;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;

/**
 * The orders operations as tools for agents (MCP contract): the committed tool list is current,
 * and an agent with a role that reads orders is offered the reading tools and calls one, with the
 * same operation, permission and client as the page's request.
 */
class OrdersMcpTest {

  static final Path TOOLS = Path.of("web/mcp-tools.json");

  static PostgresFixture pg;
  static TestOidcProvider provider;
  static FakePlatform platform;

  @BeforeAll
  static void startServices() {
    pg = PostgresFixture.start();
    platform = DemoPlatform.start();
    provider = TestOidcProvider.start(Instant::now);
    provider.client("orders-web", "", "http://127.0.0.1:4400/auth/callback");
  }

  @AfterAll
  static void stopServices() {
    provider.close();
    platform.close();
    pg.close();
  }

  /** Run with {@code -Dmcp.update=true} to rewrite {@code web/mcp-tools.json} after changing a tool. */
  @Test
  void theCommittedToolListIsCurrent() throws Exception {
    McpTesting.assertCommitted(OrdersWeb.declare(), TOOLS);
    // the same bytes as the Go orders demo's: one tool list, whichever framework serves it
    assertThat(Files.readString(TOOLS, StandardCharsets.UTF_8))
        .isEqualTo(Files.readString(Path.of("../../../go/examples/orders-demo/web/mcp-tools.json"), StandardCharsets.UTF_8));
  }

  @Test
  void anAgentListsAndCallsTheOrdersTools() {
    pg.reset();
    Map<String, String> env = new HashMap<>(DemoPlatform.env(platform));
    env.putAll(
        Map.of(
            "APP_ENV", "test",
            "HTTP_HOST", "127.0.0.1",
            "HTTP_PORT", "0",
            "DATABASE_INSTANCES_MAIN_URL", pg.jdbcUrl(),
            "DATABASE_INSTANCES_MAIN_USERNAME", pg.username(),
            "DATABASE_INSTANCES_MAIN_PASSWORD", pg.password(),
            "AUTH_ISSUER", provider.issuer().toString(),
            "AUTH_CLIENT_ID", "orders-web",
            "AUTH_PUBLIC_BASE_URL", "http://127.0.0.1:4400",
            "MCP_ENABLED", "true"));
    try (Running<OrdersWeb.Services> running =
        OrdersWeb.start(AppOptions.builder().configDirectory(Path.of("config")).environment(env).build())) {
      TestClient client = running.services().http().testClient();
      String clerk =
          DemoPlatform.sessionCookie(
              running.services().sessions(),
              AuthTesting.clientUser("prn_clerk", "clt_demo", "demo", "orders-demo:clerk"));
      TestResponse placed =
          client
              .post("/api/orders")
              .header("Cookie", clerk)
              .header("Sec-Fetch-Site", "same-origin")
              .header("Sec-Fetch-Mode", "cors")
              .jsonBody("{\"customer\":\"Ada\"}")
              .send();
      assertThat(placed.status()).as(placed.body()).isEqualTo(201);
      String id = placed.tree().get("id").asString();

      String agent =
          "Bearer "
              + provider.accessToken(
                  Map.of(
                      "aud", "http://127.0.0.1:4400/mcp",
                      "sub", "prn_agent",
                      "tier", "CLIENT",
                      "clients", List.of("clt_demo:demo"),
                      "scope", "orders:order:read orders-demo:admin:mcp:call"));
      TestResponse list = rpc(client, agent, "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}");
      assertThat(list.status()).isEqualTo(200);
      assertThat(list.body())
          .contains("\"name\":\"list_orders\"", "\"name\":\"get_order\"")
          .doesNotContain("\"name\":\"place_order\"", "\"name\":\"cancel_order\"");

      TestResponse got =
          rpc(
              client,
              agent,
              "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"get_order\",\"arguments\":{\"orderId\":\""
                  + id
                  + "\"}}}");
      assertThat(got.status()).isEqualTo(200);
      assertThat(got.body()).contains("\"structuredContent\":{\"id\":\"" + id + "\",\"customer\":\"Ada\",\"status\":\"OPEN\"");

      TestResponse refused =
          rpc(
              client,
              agent,
              "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"cancel_order\",\"arguments\":{\"orderId\":\""
                  + id
                  + "\",\"body\":{\"reason\":\"x\"}}}}");
      assertThat(refused.status()).isEqualTo(403);
      assertThat(refused.header("WWW-Authenticate")).contains("scope=\"orders:order:manage\"");

      // the endpoint's token opens nothing else, and a token issued for the platform does not open
      // the endpoint (MCP contract section 4.4)
      assertThat(client.get("/api/orders").header("Authorization", agent).send().status()).isEqualTo(401);
      String platformToken =
          "Bearer "
              + provider.accessToken(
                  Map.of(
                      "sub", "prn_agent",
                      "tier", "CLIENT",
                      "clients", List.of("clt_demo:demo"),
                      "scope", "orders:order:read orders-demo:admin:mcp:call"));
      TestResponse wrongAudience = rpc(client, platformToken, "{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"tools/list\"}");
      assertThat(wrongAudience.status()).isEqualTo(401);
      assertThat(wrongAudience.header("WWW-Authenticate"))
          .contains("resource_metadata=\"http://127.0.0.1:4400/.well-known/oauth-protected-resource/mcp\"");

      // the page's session does not open the agents' door
      TestResponse session =
          client
              .post("/mcp")
              .header("Cookie", clerk)
              .header("Sec-Fetch-Site", "same-origin")
              .jsonBody("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}")
              .send();
      assertThat(session.status()).isEqualTo(401);

      TestResponse md = client.get("/.well-known/oauth-protected-resource/mcp").send();
      assertThat(md.status()).isEqualTo(200);
      assertThat(md.body())
          .contains(
              "\"resource\":\"http://127.0.0.1:4400/mcp\"",
              "\"authorization_servers\":[\"" + provider.issuer().toString().replaceAll("/$", "") + "\"]");
    }
  }

  private static TestResponse rpc(TestClient client, String agent, String body) {
    return client.post("/mcp").header("Authorization", agent).jsonBody(body).send();
  }
}
