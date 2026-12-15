package io.logres.seroni.ui;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.RouteOptions;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.ui.kit.Markup;
import io.logres.seroni.ui.kit.Props;
import io.logres.seroni.ui.theme.ThemeValues;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;

/** The application's theme and a client's override in the document (contract section 18 rules 8 to 12). */
class ViewsThemeTest {

  private static final String APP_THEME = ":root { --primary: #4f46e5; --radius-md: 6px; }\n.dark { --primary: #818cf8; }\n";
  private static final UiAssets ASSETS =
      UiAssets.load().withFile("app-theme.css", APP_THEME.getBytes(StandardCharsets.UTF_8));
  private static final Pattern LINK = Pattern.compile("<link rel=\"stylesheet\" href=\"([^\"]+)\"");

  private static final ClientTheme BLUE =
      new ClientTheme(
          new ThemeValues(Map.of("--primary", "#1d4ed8", "--radius-md", "6px"), Map.of("--primary", "#60a5fa")), null);

  private static Props.AppShell shell(Request r, Props.@Nullable Brand brand) {
    return new Props.AppShell(
        "/", List.of(), new Props.ShellUser("Ada", "ada@example.com", "A"), "1", null, null, "/auth/logout", null, null, brand);
  }

  /** Resolves the client from a test header, as an application resolves it from the session; none is 401. */
  private static Context resolve(Request r) {
    String client = r.header("X-Client");
    if (client == null) {
      throw new HttpException(401, "UNAUTHENTICATED", "no client");
    }
    return Context.of(new ClientId(client));
  }

  private static TestClient client(Views views, boolean contextRoute) {
    Routes routes = new Routes("test");
    if (contextRoute) {
      routes.get("/orders", r -> views.page(r, "Orders", Markup.text("orders")), RouteOptions.requiresContext());
    } else {
      routes.get("/orders", r -> views.page(r, "Orders", Markup.text("orders")));
    }
    ASSETS.register(routes);
    views.register(routes);
    return TestClient.of(routes, ViewsThemeTest::resolve);
  }

  private static List<String> links(String body) {
    List<String> out = new ArrayList<>();
    Matcher m = LINK.matcher(body);
    while (m.find()) {
      out.add(m.group(1));
    }
    return out;
  }

  private static @Nullable String clientLink(String body) {
    return links(body).stream().filter(l -> l.startsWith(Views.CLIENT_THEME_PATH)).findFirst().orElse(null);
  }

  @Test
  void theApplicationsThemeIsLinkedAfterTheKitAndServedAsAnAsset() {
    TestClient c = client(Views.builder(ASSETS).theme("app-theme.css").build(), false);
    String body = c.get("/orders").send().body();
    assertThat(links(body)).containsExactly(ASSETS.url("kit.css"), ASSETS.url("app-theme.css"));
    TestResponse css = c.get(ASSETS.url("app-theme.css")).send();
    assertThat(css.status()).isEqualTo(200);
    assertThat(css.body()).isEqualTo(APP_THEME);
    assertThat(css.header("Content-Type")).startsWith("text/css");
    assertThat(css.header("Cache-Control")).isEqualTo("public, max-age=31536000, immutable");
  }

  @Test
  void aThemeThatFailsTheCheckOrIsNoCssAssetFailsTheBuild() {
    UiAssets bad =
        UiAssets.load()
            .withFile("bad.css", ":root { --primary: #000; }".getBytes(StandardCharsets.UTF_8))
            .withFile("x.js", "1".getBytes(StandardCharsets.UTF_8));
    assertThatIllegalArgumentException()
        .isThrownBy(() -> Views.builder(bad).theme("bad.css").build())
        .withMessageContaining("--primary")
        .withMessageContaining("bad.css");
    assertThatIllegalArgumentException().isThrownBy(() -> Views.builder(bad).theme("x.js").build());
    assertThatIllegalArgumentException().isThrownBy(() -> Views.builder(bad).theme("missing.css").build());
  }

  @Test
  void anAddedFileHasAPlainNewNameAndLeavesTheOriginalAssetsAlone() {
    byte[] one = {1};
    assertThatIllegalArgumentException().isThrownBy(() -> UiAssets.load().withFile("a/b.css", one));
    assertThatIllegalArgumentException().isThrownBy(() -> UiAssets.load().withFile("..", one));
    assertThatIllegalArgumentException().isThrownBy(() -> UiAssets.load().withFile("kit.css", one));
    UiAssets base = UiAssets.load();
    base.withFile("own.css", one);
    assertThat(base.names()).doesNotContain("own.css");
    assertThat(ASSETS.names()).contains("app-theme.css");
  }

  @Test
  void aClientsOverrideReachesOnlyThatClientsPages() {
    Map<String, ClientTheme> themes =
        Map.of("c1", BLUE, "c2", new ClientTheme(new ThemeValues(Map.of("--radius-md", "0"), Map.of()), null));
    Views views =
        Views.builder(ASSETS).theme("app-theme.css").clientTheme(cx -> themes.getOrDefault(cx.client().value(), ClientTheme.NONE)).build();
    TestClient c = client(views, true);

    String one = c.get("/orders").header("X-Client", "c1").send().body();
    String link = clientLink(one);
    assertThat(link).isNotNull();
    assertThat(links(one)).containsExactly(ASSETS.url("kit.css"), ASSETS.url("app-theme.css"), link);

    TestResponse css = c.get(link).header("X-Client", "c1").send();
    assertThat(css.status()).isEqualTo(200);
    assertThat(css.body()).isEqualTo(":root{--primary:#1d4ed8;--radius-md:6px}\n.dark{--primary:#60a5fa}\n");
    assertThat(css.header("Content-Type")).isEqualTo("text/css; charset=utf-8");
    assertThat(css.header("Cache-Control")).isEqualTo("private, max-age=31536000, immutable");

    // Another client asking for c1's URL gets its own values, never c1's, and not as that version.
    TestResponse other = c.get(link).header("X-Client", "c2").send();
    assertThat(other.body()).doesNotContain("#1d4ed8");
    assertThat(other.header("Cache-Control")).isEqualTo("private, no-cache");
    String two = clientLink(c.get("/orders").header("X-Client", "c2").send().body());
    assertThat(two).isNotNull().isNotEqualTo(link);

    // A client without an override: no link, and 404 from the route.
    assertThat(clientLink(c.get("/orders").header("X-Client", "c3").send().body())).isNull();
    assertThat(c.get(link).header("X-Client", "c3").send().status()).isEqualTo(404);
    // The route resolves the context: no session, no stylesheet.
    assertThat(c.get(link).send().status()).isEqualTo(401);
  }

  @Test
  void theStylesheetAnswersNotModifiedAndAnOldVersionIsNotCachedForAYear() {
    Views views = Views.builder(ASSETS).clientTheme(cx -> BLUE).build();
    TestClient c = client(views, true);
    String link = clientLink(c.get("/orders").header("X-Client", "c1").send().body());
    assertThat(link).isNotNull();
    TestResponse first = c.get(link).header("X-Client", "c1").send();
    TestResponse again = c.get(link).header("X-Client", "c1").header("If-None-Match", first.header("ETag")).send();
    assertThat(again.status()).isEqualTo(304);
    TestResponse old = c.get(Views.CLIENT_THEME_PATH + "?v=000000000000").header("X-Client", "c1").send();
    assertThat(old.status()).isEqualTo(200);
    assertThat(old.header("Cache-Control")).isEqualTo("private, no-cache");
  }

  @Test
  void aRefusedOverrideIsDroppedWhole() {
    ClientTheme bad =
        new ClientTheme(
            new ThemeValues(Map.of("--primary", "#fff;}body{display:none", "--radius-md", "6px"), Map.of()),
            new Props.Brand("Bad", "/logo.png", null, 0));
    TestClient c = client(Views.builder(ASSETS).shell(r -> shell(r, null)).clientTheme(cx -> bad).build(), true);
    TestResponse page = c.get("/orders").header("X-Client", "c1").send();
    assertThat(page.status()).isEqualTo(200);
    assertThat(clientLink(page.body())).isNull();
    assertThat(page.body()).doesNotContain("/logo.png");
    TestResponse css = c.get(Views.CLIENT_THEME_PATH).header("X-Client", "c1").send();
    assertThat(css.status()).isEqualTo(404);
    assertThat(css.body()).doesNotContain("display");
  }

  @Test
  void aFailingSourceLeavesThePageAndMakesTheStylesheetUnavailable() {
    TestClient c =
        client(
            Views.builder(ASSETS)
                .clientTheme(
                    cx -> {
                      throw new IllegalStateException("database down");
                    })
                .build(),
            true);
    TestResponse page = c.get("/orders").header("X-Client", "c1").send();
    assertThat(page.status()).isEqualTo(200);
    assertThat(clientLink(page.body())).isNull();
    TestResponse css = c.get(Views.CLIENT_THEME_PATH).header("X-Client", "c1").send();
    assertThat(css.status()).isEqualTo(503);
    assertThat(css.header("Cache-Control")).isEqualTo("no-store");
  }

  @Test
  void nothingIsAddedWhenTheOverrideIsUnused() {
    UiAssets assets = UiAssets.load();
    String plain = client(Views.builder(assets).shell(r -> shell(r, null)).build(), true)
        .get("/orders").header("X-Client", "c1").send().body();
    AtomicInteger calls = new AtomicInteger();
    Views with =
        Views.builder(assets)
            .shell(r -> shell(r, null))
            .clientTheme(
                cx -> {
                  calls.incrementAndGet();
                  return ClientTheme.NONE;
                })
            .build();
    String body = client(with, true).get("/orders").header("X-Client", "c1").send().body();
    assertThat(body).isEqualTo(plain);
    assertThat(calls).hasValue(1);
    // A route without a context gets no override and the source is not called.
    client(with, false).get("/orders").send();
    assertThat(calls).hasValue(1);
    // Without a source no route is registered.
    Routes routes = new Routes("test");
    Views.builder(assets).build().register(routes);
    assertThat(TestClient.of(routes, ViewsThemeTest::resolve).get(Views.CLIENT_THEME_PATH).header("X-Client", "c1").send().status())
        .isEqualTo(404);
  }

  @Test
  void aClientsBrandFillsTheKitsShellUnlessTheShellHasOne() {
    ClientTheme branded = new ClientTheme(ThemeValues.NONE, new Props.Brand("Client One", "/brand/c1.png", null, 28));
    String body =
        client(Views.builder(ASSETS).shell(r -> shell(r, null)).clientTheme(cx -> branded).build(), true)
            .get("/orders").header("X-Client", "c1").send().body();
    assertThat(body).contains("src=\"/brand/c1.png\"").contains("alt=\"Client One\"");
    assertThat(clientLink(body)).isNull();

    Props.Brand own = new Props.Brand("Application", "/app.png", null, 0);
    String kept =
        client(Views.builder(ASSETS).shell(r -> shell(r, own)).clientTheme(cx -> branded).build(), true)
            .get("/orders").header("X-Client", "c1").send().body();
    assertThat(kept).contains("src=\"/app.png\"").doesNotContain("/brand/c1.png");
  }

  @Test
  void anApplicationsBrandIsKeptWithoutAClientTheme() {
    // The fix of section 18 rule 12: Views used to rebuild the shell props without their brand.
    Props.Brand own = new Props.Brand("Application", "/app.png", null, 0);
    String body = client(Views.builder(ASSETS).shell(r -> shell(r, own)).build(), false).get("/orders").send().body();
    assertThat(body).contains("src=\"/app.png\"");
  }
}
