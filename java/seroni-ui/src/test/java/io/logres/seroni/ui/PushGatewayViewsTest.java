package io.logres.seroni.ui;

import static io.logres.seroni.ui.ViewsTest.DEFAULT_CSP;
import static io.logres.seroni.ui.ViewsTest.IMAGE_SOURCES_ACCEPTED;
import static io.logres.seroni.ui.ViewsTest.IMAGE_SOURCES_REFUSED;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.ui.kit.Markup;
import java.util.ArrayList;
import java.util.List;
import java.util.stream.Stream;
import org.jsoup.Jsoup;
import org.junit.jupiter.api.Test;

/**
 * The page policy's connect sources, the scripts every document loads and the push gateway option
 * (server-rendered-ui contract section 6 rule 1 amended 2026-12-18, and section 21 rules 5 and 6):
 * the cases of Go's {@code TestConnectSources*}, {@code TestLoopbackConnectSources*},
 * {@code TestDocumentScripts*} and {@code fwui}'s gateway tests.
 */
class PushGatewayViewsTest {

  private static final UiAssets ASSETS = UiAssets.load();

  private static final String LOOPBACK_REFUSED_MESSAGE = "local or test";

  // ---- connect sources (rule 1, amended 2026-12-18) ---------------------------------------------

  @Test
  void connectSourcesWidenOnlyConnectSrc() {
    for (ViewsTest.Accepted c : IMAGE_SOURCES_ACCEPTED) {
      String connect = c.imgSrc().replace("img-src 'self' data:", "connect-src 'self'");
      assertThat(ViewCsp.policy(List.of(), List.of(), c.sources()))
          .as("%s", c.sources())
          .isEqualTo(DEFAULT_CSP.replace("connect-src 'self'", connect));
    }
    // each list is in its own directive
    assertThat(ViewCsp.policy(List.of("sha256-abc="), List.of("https://tile.openstreetmap.org"), List.of("https://platform.example.com")))
        .contains("'unsafe-eval' 'sha256-abc='; style-src")
        .contains("; img-src 'self' data: https://tile.openstreetmap.org; font-src 'self'; connect-src 'self' https://platform.example.com; frame-ancestors 'none';");
    // without connect sources the policy is byte for byte the one before the option existed
    assertThat(ViewCsp.policy(List.of(), List.of(), List.of())).isEqualTo(DEFAULT_CSP);
    assertThat(ViewCsp.policy(List.of("sha256-abc="), List.of("https://tile.openstreetmap.org"), List.of()))
        .isEqualTo(ViewCsp.policy(List.of("sha256-abc="), List.of("https://tile.openstreetmap.org")));

    // documents send it; without the call the header is unchanged; a Datastar answer has none
    Views plain = Views.builder(ASSETS).connectSource("https://x.example.com").build();
    Views none = Views.builder(ASSETS).build();
    Views both =
        Views.builder(ASSETS)
            .connectSource("https://platform.example.com")
            .imageSource("https://tile.openstreetmap.org")
            .connectSource("https://push.example.org:8443")
            .connectSource("HTTPS://Platform.example.com")
            .build();
    Routes routes = new Routes("test");
    routes.get("/none", r -> none.page(r, "N", Markup.text("x")));
    routes.get("/plain", r -> plain.page(r, "P", Markup.text("x")));
    routes.get("/both", r -> both.page(r, "B", Markup.text("x")));
    TestClient c = TestClient.of(routes);
    assertThat(c.get("/none").send().header("Content-Security-Policy")).isEqualTo(DEFAULT_CSP);
    assertThat(c.get("/plain").send().header("Content-Security-Policy"))
        .isEqualTo(DEFAULT_CSP.replace("connect-src 'self'", "connect-src 'self' https://x.example.com"));
    assertThat(c.get("/both").send().header("Content-Security-Policy"))
        .isEqualTo(
            DEFAULT_CSP
                .replace("img-src 'self' data:", "img-src 'self' data: https://tile.openstreetmap.org")
                .replace("connect-src 'self'", "connect-src 'self' https://platform.example.com https://push.example.org:8443"));
    assertThat(c.get("/both").header("Datastar-Request", "true").send().header("Content-Security-Policy")).isNull();
  }

  @Test
  void connectSourcesOutsideTheRuleAreRefused() {
    for (String bad : IMAGE_SOURCES_REFUSED) {
      assertThatThrownBy(() -> ViewCsp.policy(List.of(), List.of(), List.of("https://ok.example.org", bad)))
          .as("%s", bad)
          .isInstanceOf(IllegalArgumentException.class)
          .hasMessageContaining("connect source")
          .hasMessageContaining("https origin");
      assertThatThrownBy(() -> Views.builder(ASSETS).connectSource(bad).build()).as("builder %s", bad).isInstanceOf(IllegalArgumentException.class);
    }
    assertThatThrownBy(() -> Views.builder(ASSETS).connectSource(null).build()).isInstanceOf(IllegalArgumentException.class);
  }

  /** Plain http on localhost or 127.0.0.1, and what each gives: taken only with the loopback option. */
  private static final List<String[]> LOOPBACK_ACCEPTED =
      List.of(
          new String[] {"http://localhost", "http://localhost"},
          new String[] {"http://localhost:8080", "http://localhost:8080"},
          new String[] {"http://127.0.0.1", "http://127.0.0.1"},
          new String[] {"http://127.0.0.1:8080", "http://127.0.0.1:8080"},
          new String[] {"http://localhost:1", "http://localhost:1"},
          new String[] {"http://localhost:65535", "http://localhost:65535"},
          new String[] {"HTTP://LocalHost:8080", "http://localhost:8080"});

  private static final List<String> LOOPBACK_REFUSED =
      List.of(
          "http://[::1]", "http://[::1]:8080", "http://::1", "http://[0:0:0:0:0:0:0:1]:8080",
          "http://platform.example.com", "http://platform.example.com:8080", "http://localhost.example.com", "http://sub.localhost",
          "http://*.localhost", "http://*", "http://127.0.0.2:8080", "http://127.1", "http://0.0.0.0:8080", "http://10.0.0.1",
          "http://2130706433", "http://127.0.0.1.example.com",
          "http://localhost:0", "http://localhost:65536", "http://localhost:99999", "http://localhost:", "http://localhost:80a",
          "http://localhost/", "http://localhost:8080/", "http://localhost:8080/api", "http://localhost?x=1", "http://localhost#x",
          "http://user@localhost", "http://user:pw@localhost:8080", "http://localhost@evil.example",
          "http://localhost:8080 http://evil.example", "http://localhost; script-src *", " http://localhost", "http://localhost\n",
          "http:", "http://", "ws://localhost:8080", "localhost:8080", "//localhost:8080");

  @Test
  void loopbackConnectSourcesAreTakenOnlyWithTheOption() {
    for (String[] c : LOOPBACK_ACCEPTED) {
      assertThat(ViewCsp.policy(List.of(), List.of(), List.of(c[0]), true))
          .as("%s with the option", c[0])
          .isEqualTo(DEFAULT_CSP.replace("connect-src 'self'", "connect-src 'self' " + c[1]));
      // without the option it is refused, with a message that says what would take it
      assertThatThrownBy(() -> ViewCsp.policy(List.of(), List.of(), List.of("https://ok.example.org", c[0])))
          .as("%s without the option", c[0])
          .hasMessageContaining("connect source")
          .hasMessageContaining(LOOPBACK_REFUSED_MESSAGE);
      assertThatThrownBy(() -> Views.builder(ASSETS).connectSource(c[0]).build()).as("builder %s", c[0]).isInstanceOf(IllegalArgumentException.class);
      // an image source is never plain http
      assertThatThrownBy(() -> ViewCsp.policy(List.of(), List.of(c[0]), List.of(), true))
          .as("image source %s", c[0])
          .hasMessageContaining("image source");
    }
    List<String> refused = new ArrayList<>(LOOPBACK_REFUSED);
    refused.addAll(IMAGE_SOURCES_REFUSED);
    for (String bad : refused) {
      assertThatThrownBy(() -> ViewCsp.policy(List.of(), List.of(), List.of("http://localhost:8080", bad), true))
          .as("%s with the option", bad)
          .isInstanceOf(IllegalArgumentException.class);
      assertThatThrownBy(() -> Views.builder(ASSETS).loopbackConnectSources().connectSource(bad).build())
          .as("builder %s with the option", bad)
          .isInstanceOf(IllegalArgumentException.class);
    }
    // the option takes nothing away and changes nothing by itself
    for (ViewsTest.Accepted c : IMAGE_SOURCES_ACCEPTED) {
      assertThat(ViewCsp.policy(List.of(), List.of(), c.sources(), true)).as("%s", c.sources()).isEqualTo(ViewCsp.policy(List.of(), List.of(), c.sources()));
    }
    Routes routes = new Routes("test");
    Views bare = Views.builder(ASSETS).loopbackConnectSources().build();
    Views mixed =
        Views.builder(ASSETS)
            .loopbackConnectSources()
            .connectSource("http://localhost:8080")
            .connectSource("https://platform.example.com")
            .connectSource("HTTP://LOCALHOST:8080")
            .connectSource("http://127.0.0.1:8080")
            .build();
    routes.get("/bare", r -> bare.page(r, "B", Markup.text("x")));
    routes.get("/mixed", r -> mixed.page(r, "M", Markup.text("x")));
    TestClient c = TestClient.of(routes);
    assertThat(c.get("/bare").send().header("Content-Security-Policy")).isEqualTo(DEFAULT_CSP);
    assertThat(c.get("/mixed").send().header("Content-Security-Policy"))
        .isEqualTo(
            DEFAULT_CSP.replace(
                "connect-src 'self'", "connect-src 'self' http://localhost:8080 https://platform.example.com http://127.0.0.1:8080"));
  }

  // ---- the scripts every document loads (rule 6) ------------------------------------------------

  private static List<String> moduleScripts(String body) {
    return Jsoup.parse(body).select("head script[type=module]").eachAttr("src");
  }

  @Test
  void documentScriptsAreLoadedByEveryDocumentAfterDatastarBeforeThePagesOwnEachOnce() {
    Views views = Views.builder(ASSETS).documentScript("fc-push.js").documentScript("fc-push.js").documentScript("datastar.js").build();
    Routes routes = new Routes("test");
    routes.get("/plain", r -> views.page(r, "P", Markup.text("x")));
    routes.get("/own", r -> views.page(r, 200, "O", Markup.text("x"), List.of(), List.of("fc-diagram.js", "fc-push.js")));
    TestClient c = TestClient.of(routes);
    List<String> plain = moduleScripts(c.get("/plain").send().body());
    assertThat(plain).hasSize(2);
    assertThat(plain.get(0)).startsWith("/fw-ui/datastar.js?v=");
    assertThat(plain.get(1)).isEqualTo(ASSETS.url("fc-push.js"));
    assertThat(moduleScripts(c.get("/own").send().body()))
        .containsExactly(plain.get(0), ASSETS.url("fc-push.js"), ASSETS.url("fc-diagram.js"));
    // a name that is not a JavaScript asset is refused when the views are built
    for (String bad : new String[] {"kit.css", "nope.js", "../x.js", ""}) {
      assertThatThrownBy(() -> Views.builder(ASSETS).documentScript(bad).build())
          .as(bad)
          .isInstanceOf(IllegalArgumentException.class)
          .hasMessageContaining("is not a JavaScript asset");
    }
  }

  // ---- the push gateway option (rules 5 and 6) -------------------------------------------------

  private static String csp(Views views) {
    Routes routes = new Routes("test");
    routes.get("/", r -> views.page(r, "T", Markup.text("x")));
    return TestClient.of(routes).get("/").send().header("Content-Security-Policy");
  }

  private static String body(Views views) {
    Routes routes = new Routes("test");
    routes.get("/", r -> views.page(r, "T", Markup.text("x")));
    TestResponse r = TestClient.of(routes).get("/").send();
    return r.body();
  }

  private static Stream<Views.Builder> environments() {
    // production-like (no local choice) and local/test (the loopback choice)
    return Stream.of(Views.builder(ASSETS), Views.builder(ASSETS).loopbackConnectSources());
  }

  @Test
  void anHttpsGatewayAddsItsOriginToConnectSrcAndItsScriptToEveryDocument() {
    String[][] gateways = {
      {"https://platform.example.com/api", "https://platform.example.com"},
      {"https://platform.example.com:8443/api", "https://platform.example.com:8443"},
      {"https://localhost:8443/api", "https://localhost:8443"},
    };
    for (String[] g : gateways) {
      for (Views.Builder b : environments().toList()) {
        Views views = b.pushGateway(g[0]).build();
        assertThat(views.pushGateway()).as(g[0]).contains(g[0]);
        assertThat(csp(views)).contains("; connect-src 'self' " + g[1] + "; frame-ancestors");
        assertThat(moduleScripts(body(views))).contains(ASSETS.url("fc-push.js"));
      }
    }
    // no gateway: nothing changes
    for (String none : new String[] {null, ""}) {
      Views views = Views.builder(ASSETS).pushGateway(none).build();
      assertThat(views.pushGateway()).isEmpty();
      assertThat(csp(views)).isEqualTo(DEFAULT_CSP);
      assertThat(moduleScripts(body(views))).hasSize(1);
    }
    // the gateway's origin follows the application's own connect sources
    Views views = Views.builder(ASSETS).connectSource("https://other.example.com").pushGateway("https://platform.example.com/api").build();
    assertThat(csp(views)).contains("connect-src 'self' https://other.example.com https://platform.example.com;");
  }

  @Test
  void aGatewayOutsideTheRuleFailsTheBuildInEveryEnvironment() {
    for (String bad :
        new String[] {
          "platform.example.com/api", "/api", "https://platform.example.com/api/", "https://platform.example.com/api?x=1",
          "https://*.example.com/api", "https://user@platform.example.com/api", "https://platform.example.com/api; script-src *",
          "wss://platform.example.com/api", "http://", "http://platform.example.com/api/", "https://Platform.example.com/api",
          "https://platform.example.com:0/api", "https://platform.example.com:65536/api", "https://platform.example.com#x",
        }) {
      for (Views.Builder b : environments().toList()) {
        assertThatThrownBy(() -> b.pushGateway(bad).build())
            .as(bad)
            .isInstanceOf(IllegalArgumentException.class)
            .hasMessageContaining("push gateway")
            .satisfies(e -> assertThat(e.getMessage()).doesNotContain("user@"));
      }
    }
  }

  @Test
  void aPlainHttpLoopbackGatewayIsTakenWithTheLoopbackChoiceAndRefusedWithout() {
    String[][] gateways = {
      {"http://localhost:8080/api", "http://localhost:8080"},
      {"http://localhost/api", "http://localhost"},
      {"http://127.0.0.1:8080", "http://127.0.0.1:8080"},
      {"http://127.0.0.1:18080/tenants/acme/api", "http://127.0.0.1:18080"},
    };
    for (String[] g : gateways) {
      try (LogCapture log = LogCapture.start()) {
        Views views = Views.builder(ASSETS).loopbackConnectSources().pushGateway(g[0]).build();
        assertThat(views.pushGateway()).as(g[0]).contains(g[0]);
        assertThat(csp(views)).contains("; connect-src 'self' " + g[1] + "; frame-ancestors");
        assertThat(moduleScripts(body(views))).contains(ASSETS.url("fc-push.js"));
        assertThat(log.text()).doesNotContain("WARN");
      }
      // anywhere else it fails the build, and the message says what is allowed where
      assertThatThrownBy(() -> Views.builder(ASSETS).pushGateway(g[0]).build())
          .as(g[0])
          .isInstanceOf(IllegalArgumentException.class)
          .hasMessageContaining("push gateway")
          .hasMessageContaining("local and test environments only");
    }
    // an https gateway on localhost is an https gateway
    assertThat(Views.builder(ASSETS).loopbackConnectSources().pushGateway("https://localhost:8443/api").build().pushGateway())
        .contains("https://localhost:8443/api");
    // [::1] is no gateway anywhere: a page policy cannot name an IPv6 address; the hint is given in local and test
    for (String gateway : new String[] {"http://[::1]:8080/api", "http://[::1]/api", "https://[::1]:8443/api"}) {
      assertThatThrownBy(() -> Views.builder(ASSETS).pushGateway(gateway).build())
          .as(gateway)
          .hasMessageContaining("push gateway")
          .satisfies(e -> assertThat(e.getMessage()).doesNotContain("write [::1] as localhost"));
      assertThatThrownBy(() -> Views.builder(ASSETS).loopbackConnectSources().pushGateway(gateway).build())
          .as(gateway)
          .hasMessageContaining("push gateway")
          .hasMessageContaining("write [::1] as localhost");
    }
  }

  @Test
  void aPlainHttpGatewayOnAnotherHostIsNeverUsed() {
    for (String gateway :
        new String[] {
          "http://platform.example.com/api", "http://platform:8080/api", "http://localhost.example.com/api",
          "http://127.0.0.2:8080/api", "http://0.0.0.0:8080/api", "http://10.0.0.1:8080",
        }) {
      // local and test: one warning, no gateway, the policy and the scripts unchanged
      try (LogCapture log = LogCapture.start()) {
        Views views = Views.builder(ASSETS).loopbackConnectSources().pushGateway(gateway).build();
        assertThat(views.pushGateway()).as(gateway).isEmpty();
        assertThat(csp(views)).isEqualTo(DEFAULT_CSP);
        assertThat(moduleScripts(body(views))).hasSize(1);
        assertThat(log.text().split("WARN", -1).length - 1).as(gateway).isEqualTo(1);
        assertThat(log.text()).contains("the push gateway is plain http");
      }
      // anywhere else it fails the build
      assertThatThrownBy(() -> Views.builder(ASSETS).pushGateway(gateway).build())
          .as(gateway)
          .isInstanceOf(IllegalArgumentException.class)
          .hasMessageContaining("push gateway");
    }
  }
}
