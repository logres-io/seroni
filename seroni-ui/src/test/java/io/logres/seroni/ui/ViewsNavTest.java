package io.logres.seroni.ui;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.http.Request;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.ui.kit.Markup;
import io.logres.seroni.ui.kit.Props;
import java.util.List;
import org.jsoup.Jsoup;
import org.jsoup.nodes.Document;
import org.junit.jupiter.api.Test;

/** The views fill the open section, the scroll offset and the collapsed class in from the request's cookies. */
class ViewsNavTest {

  private static final UiAssets ASSETS = UiAssets.load();

  private static Props.AppShell shell(Request r) {
    return new Props.AppShell(
        "/",
        List.of(
            new Props.NavGroup(null, List.of(new Props.NavItem("Home", "/orders", "home", true))),
            new Props.NavGroup("Alpha", null, "inbox", List.of(new Props.NavItem("A", "/a", "list", false))),
            new Props.NavGroup("Beta", null, "users", List.of(new Props.NavItem("B", "/b", "list", false)))),
        new Props.ShellUser("Ada", "ada@example.com", "A"),
        "1.0",
        "/profile",
        null,
        "/auth/logout",
        null,
        null);
  }

  private static Document page(String cookie) {
    Routes routes = new Routes("test");
    Views views = Views.builder(ASSETS).shell(ViewsNavTest::shell).build();
    routes.get("/orders", r -> views.page(r, "Orders", Markup.text("x")));
    ASSETS.register(routes.forModule("ui"));
    TestClient c = TestClient.of(routes);
    var req = c.get("/orders");
    if (cookie != null) {
      req = req.header("Cookie", cookie);
    }
    return Jsoup.parse(req.send().body());
  }

  @Test
  void theStoredSectionAndOffsetComeFromTheCookies() {
    Document doc = page("fc_nav=beta; fc_nav_scroll=174");
    assertThat(doc.select("nav.fc-sidebar-nav").attr("data-signals")).isEqualTo("{\"navOpen\":\"beta\"}");
    assertThat(doc.select("nav.fc-sidebar-nav").attr("style")).isEqualTo("--fc-nav-scroll: 174px");
    assertThat(doc.getElementById("fc-nav-sec-beta").attr("style")).isEmpty();
    assertThat(doc.getElementById("fc-nav-sec-alpha").attr("style")).isEqualTo("display: none");
  }

  @Test
  void withoutCookiesTheFirstSectionIsOpenAndTheNavIsAtTheTop() {
    Document doc = page(null);
    assertThat(doc.select("nav.fc-sidebar-nav").attr("data-signals")).isEqualTo("{\"navOpen\":\"alpha\"}");
    assertThat(doc.select("nav.fc-sidebar-nav").hasAttr("style")).isFalse();
  }

  @Test
  void everySectionClosedAndHostileCookiesAreHandledAsData() {
    assertThat(page("fc_nav=-").select("nav.fc-sidebar-nav").attr("data-signals")).isEqualTo("{\"navOpen\":\"\"}");
    Document doc = page("fc_nav=<script>alert(1)</script>; fc_nav_scroll=12px");
    assertThat(doc.select("script:not([src])")).isEmpty();
    assertThat(doc.select("nav.fc-sidebar-nav").attr("data-signals")).isEqualTo("{\"navOpen\":\"alpha\"}");
    assertThat(doc.select("nav.fc-sidebar-nav").hasAttr("style")).isFalse();
  }

  @Test
  void theCollapsedClassIsJoinedWithTheThemesInOneAttribute() {
    assertThat(page("fc_sidebar=collapsed; fc_theme=dark").select("html").attr("class")).isEqualTo("dark fc-collapsed");
    assertThat(page("fc_sidebar=collapsed").select("html").attr("class")).isEqualTo("fc-collapsed");
    assertThat(page("fc_theme=dark").select("html").attr("class")).isEqualTo("dark");
    assertThat(page(null).select("html").hasAttr("class")).isFalse();
  }
}
