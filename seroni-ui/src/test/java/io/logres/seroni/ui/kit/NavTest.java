package io.logres.seroni.ui.kit;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jsoup.Jsoup;
import org.jsoup.nodes.Document;
import org.jsoup.nodes.Element;
import org.jsoup.select.Elements;
import org.junit.jupiter.api.Test;

/**
 * The behaviours go/ui/kit/navgroup_test.go pins, for the Java kit: the sidebar's sections, the
 * state the server renders, the rail buttons and fly-outs, the scroll offset, the cookies and the
 * collapsed class.
 */
class NavTest {

  private static Props.NavItem item(String label, String href, String current) {
    return new Props.NavItem(label, href, "list", href.equals(current));
  }

  /** One top-level page and three sections; the current page is wherever {@code current} says. */
  private static List<Props.NavGroup> nav(String current) {
    return List.of(
        new Props.NavGroup(null, List.of(item("Dashboard", "/", current))),
        new Props.NavGroup(
            "Identity & Access",
            null,
            "users",
            List.of(item("Users", "/users", current), item("Roles", "/roles", current))),
        new Props.NavGroup(
            "Messaging",
            null,
            "inbox",
            List.of(item("Events", "/events", current), item("Pools", "/pools", current))),
        new Props.NavGroup("Mail", "post", null, List.of(item("Deliveries", "/mail", current))));
  }

  private static Props.AppShell shell(List<Props.NavGroup> nav, String navOpen, int navScroll) {
    return new Props.AppShell(
        "/",
        nav,
        navOpen,
        navScroll,
        new Props.ShellUser("Ada", "ada@example.com", "A"),
        "1",
        "/profile",
        null,
        "/out",
        null,
        null,
        null);
  }

  private static String sidebar(Props.AppShell p) {
    return Markup.render(Kit.appSidebar(p));
  }

  private static String shellPart(Props.AppShell p) {
    return Markup.render(Kit.appShell(p, null));
  }

  @Test
  void theKeyIsASlugAndNeverTheCookiesNoneValue() {
    assertThat(Nav.key(new Props.NavGroup("Identity & Access", List.of()))).isEqualTo("identity-access");
    assertThat(Nav.key(new Props.NavGroup("Mail", "post", null, List.of()))).isEqualTo("post");
    assertThat(Nav.key(new Props.NavGroup("  Reference   data ", List.of()))).isEqualTo("reference-data");
    assertThat(Nav.key(new Props.NavGroup("Ünïcode 9", List.of()))).isEqualTo("n-code-9");
    assertThat(Nav.key(new Props.NavGroup("-", List.of()))).isNotEqualTo(Nav.NONE);
  }

  @Test
  void theInitialOpenSectionIsTheCurrentPagesElseTheStoredElseTheFirst() {
    Map<String, String[]> cases = new LinkedHashMap<>();
    // name -> {current, stored, want}
    cases.put("the current page's section wins over the stored one", new String[] {"/pools", "identity-access", "messaging"});
    cases.put("the current page's section opens though every section was closed", new String[] {"/pools", Nav.NONE, "messaging"});
    cases.put("a top-level page keeps the stored section", new String[] {"/", "post", "post"});
    cases.put("a top-level page keeps every section closed", new String[] {"/", Nav.NONE, ""});
    cases.put("nothing stored opens the first section", new String[] {"/", "", "identity-access"});
    cases.put("a stored key that is no section is ignored", new String[] {"/", "gone", "identity-access"});
    cases.put("null is nothing stored", new String[] {"/", null, "identity-access"});
    cases.forEach(
        (name, c) -> assertThat(Nav.initialOpen(nav(c[0]), c[1])).as(name).isEqualTo(c[2]));
    assertThat(Nav.initialOpen(List.of(new Props.NavGroup(null, List.of(new Props.NavItem("A", "/a", "list", false)))), ""))
        .as("no sections")
        .isEmpty();
  }

  @Test
  void theSectionStateIsRenderedSoNothingMovesWhenDatastarStarts() {
    String out = sidebar(shell(nav("/pools"), "identity-access", 0));
    Document doc = Jsoup.parse(out);
    Map<String, Boolean> shown = new LinkedHashMap<>();
    for (Element d : doc.select("div.fc-nav-section-items")) {
      String style = d.attr("style");
      assertThat(style).isIn("", "display: none");
      shown.put(d.id(), style.isEmpty());
    }
    assertThat(shown)
        .containsEntry("fc-nav-sec-identity-access", false)
        .containsEntry("fc-nav-sec-messaging", true)
        .containsEntry("fc-nav-sec-post", false)
        .hasSize(3);
    for (Element b : doc.select("button.fc-nav-section-btn")) {
      assertThat(b.attr("aria-expanded"))
          .as(b.attr("aria-controls"))
          .isEqualTo(shown.get(b.attr("aria-controls")) ? "true" : "false");
    }
    assertThat(doc.select("nav").attr("data-signals")).isEqualTo("{\"navOpen\":\"messaging\"}");
    assertThat(out).contains("class=\"fc-nav-section fc-nav-section-current\"");
  }

  @Test
  void aSectionHasARailButtonAndAFlyoutOfTheSamePages() {
    Document doc = Jsoup.parse(shellPart(shell(nav("/pools"), null, 0)));
    Map<String, String> rails = new LinkedHashMap<>();
    for (Element b : doc.select("button.fc-nav-rail-btn")) {
      rails.put(b.attr("popovertarget"), b.attr("title"));
    }
    assertThat(rails)
        .hasSize(3)
        .containsEntry("fc-nav-fly-messaging", "Messaging")
        .containsEntry("fc-nav-fly-post", "Mail");
    Elements flyouts = doc.select("div.fc-nav-flyout");
    assertThat(flyouts).hasSize(3);
    for (Element f : flyouts) {
      assertThat(rails).containsKey(f.id());
      assertThat(f.hasAttr("popover")).as(f.id()).isTrue();
    }
    Element messaging = doc.getElementById("fc-nav-fly-messaging");
    assertThat(messaging).isNotNull();
    assertThat(messaging.attr("aria-label")).isEqualTo("Messaging");
    List<String> hrefs = new ArrayList<>();
    String current = "";
    for (Element a : messaging.select("a")) {
      hrefs.add(a.attr("href"));
      if ("page".equals(a.attr("aria-current"))) {
        current = a.attr("href");
      }
    }
    assertThat(hrefs).containsExactly("/events", "/pools");
    assertThat(current).isEqualTo("/pools");
    // the section that names no icon gets the default one: both buttons and the fly-out's heading
    assertThat(count(shellPart(shell(nav("/"), null, 0)), "#i-folder\"")).isEqualTo(3);
    // the fly-outs follow the sidebar in the document
    String out = shellPart(shell(nav("/"), null, 0));
    assertThat(out.indexOf("</aside>")).isLessThan(out.indexOf("fc-nav-fly-messaging\" popover"));
  }

  private static int count(String s, String what) {
    int n = 0;
    for (int i = s.indexOf(what); i >= 0; i = s.indexOf(what, i + what.length())) {
      n++;
    }
    return n;
  }

  @Test
  void aNavigationWithoutSectionsHasNoSectionMachinery() {
    String out =
        shellPart(shell(List.of(new Props.NavGroup(null, List.of(new Props.NavItem("X", "/x", "list", false)))), null, 0));
    for (String not : new String[] {"navOpen", "fc-nav-section", "fc-nav-flyout", "fc-nav-rail-btn"}) {
      assertThat(out).as(not).doesNotContain(not);
    }
    assertThat(out).contains("class=\"fc-nav-item\"");
  }

  @Test
  void theScrollOffsetIsRenderedBoundedAndAbsent() {
    assertThat(sidebar(shell(nav("/"), null, 174))).contains("style=\"--fc-nav-scroll: 174px");
    assertThat(sidebar(shell(nav("/"), null, 0))).doesNotContain("--fc-nav-scroll:");
    assertThat(sidebar(shell(nav("/"), null, -3))).doesNotContain("--fc-nav-scroll:");
    assertThat(sidebar(shell(nav("/"), null, Nav.SCROLL_MAX * 2))).contains("--fc-nav-scroll: 100000px");
  }

  @Test
  void theCookiesAreReadAsDataAndNeverReachThePageUnlessTheyAreAKey() {
    Map<String, Integer> scroll = new LinkedHashMap<>();
    scroll.put("174", 174);
    scroll.put("0", 0);
    scroll.put("-5", 0);
    scroll.put("1e3", 0);
    scroll.put("174px", 0);
    scroll.put("", 0);
    scroll.put("999999999", 0);
    scroll.put("99999999999999999999", 0);
    scroll.put("100000", 100000);
    scroll.put("100001", 0);
    scroll.forEach((v, want) -> assertThat(Nav.scrollFromCookie(v)).as("fc_nav_scroll=" + v).isEqualTo(want));
    assertThat(Nav.scrollFromCookie(null)).isZero();
    assertThat(Nav.openFromCookie("messaging")).isEqualTo("messaging");
    assertThat(Nav.openFromCookie(null)).isEmpty();
    String hostile = "\"><script>alert(1)</script>";
    String out = sidebar(shell(nav("/"), hostile, 0));
    assertThat(out).doesNotContain("<script>").doesNotContain("alert(1)");
  }

  @Test
  void aCollapsedPageCarriesTheClassBesideTheThemesInOneAttribute() {
    assertThat(Theme.shellHtmlAttrs(true)).containsEntry("class", "fc-collapsed").containsEntry("data-signals:sidebar-collapsed", "true");
    assertThat(Theme.shellHtmlAttrs(false)).doesNotContainKey("class");
    Map<String, Object> both = Theme.join(Theme.htmlAttrs("dark", true), Theme.shellHtmlAttrs(true));
    assertThat(both)
        .containsEntry("class", "dark fc-collapsed")
        .containsEntry("data-class:dark", "$dark")
        .containsEntry("data-class:fc-collapsed", "$sidebarCollapsed");
    assertThat(Theme.join(Theme.htmlAttrs("light", false), Theme.shellHtmlAttrs(true))).containsEntry("class", "fc-collapsed");
    assertThat(Theme.join(Theme.htmlAttrs("dark", true), Theme.shellHtmlAttrs(false))).containsEntry("class", "dark");
  }
}
