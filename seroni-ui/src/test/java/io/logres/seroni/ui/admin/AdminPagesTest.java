package io.logres.seroni.ui.admin;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.admin.AdminRegistry;
import io.logres.seroni.admin.AdminSection;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.http.ContextResolver;
import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.Json;
import io.logres.seroni.http.NoBody;
import io.logres.seroni.http.Operation;
import io.logres.seroni.http.Outcome;
import io.logres.seroni.http.PathParam;
import io.logres.seroni.http.QueryParam;
import io.logres.seroni.http.RouteOptions;
import io.logres.seroni.http.Routes;
import io.logres.seroni.validate.Rules;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.validate.Validator;
import io.logres.seroni.ui.UiAssets;
import io.logres.seroni.ui.Views;
import io.logres.seroni.ui.i18n.Bundle;
import io.logres.seroni.ui.i18n.LocaleResolver;
import io.logres.seroni.ui.kit.Markup;
import io.logres.seroni.ui.kit.Props;
import java.io.IOException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Function;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/**
 * The server-rendered admin pages (admin-ui contract): each page renders as a document and as a
 * patch; permissions hide and refuse; a record is a drawer patch; the actions; the application's
 * own section in the admin shell; platform config. The platform sections are stand-ins with the
 * real operations' ids, paths and permissions over canned answers.
 */
class AdminPagesTest {

  private static final UiAssets ASSETS = UiAssets.load();
  private static final String APP = "orders";
  private static final String LINK = "https://platform.example/invite/" + "k".repeat(24);
  private static final List<String> EVERYTHING = List.of(APP + ":admin:*:*");

  private static String perm(String section, String action) {
    return APP + ":admin:" + section + ":" + action;
  }

  // ---- stand-in operations -------------------------------------------------------------------------

  record Invite(String email, String name, String clientId, List<String> roles, @Nullable Boolean sendInvitation, @Nullable Boolean returnInviteLink) {
    static final Validator<Invite> V =
        Validator.of(Invite.class)
            .field("email", Invite::email, Rules.notBlank())
            .field("name", Invite::name, Rules.notBlank())
            .field("clientId", Invite::clientId, Rules.notBlank())
            .field("roles", Invite::roles, Rules.size(1, 50));
  }

  record Resend(@Nullable Boolean returnInviteLink) {
    static final Validator<Resend> V = Validator.of(Resend.class);
  }

  record SetConfig(String value, String valueType, @Nullable String description) {
    static final Validator<SetConfig> V = Validator.of(SetConfig.class).field("value", SetConfig::value, Rules.notBlank());
  }

  static final PathParam<String> ID = PathParam.string("id");
  static final PathParam<String> NAME = PathParam.string("name");
  static final PathParam<String> SECTION = PathParam.string("section");
  static final PathParam<String> PROPERTY = PathParam.string("property");
  static final QueryParam<@Nullable String> Q = QueryParam.string("q").optional();
  static final QueryParam<@Nullable String> STATE = QueryParam.string("state").optional();
  static final QueryParam<@Nullable String> STATUS = QueryParam.string("status").optional();
  static final QueryParam<@Nullable String> ACTIVE = QueryParam.string("active").optional();
  static final QueryParam<@Nullable String> TYPE = QueryParam.string("type").optional();
  static final QueryParam<@Nullable String> CORRELATION = QueryParam.string("correlationId").optional();
  static final QueryParam<@Nullable String> CODE = QueryParam.string("code").optional();
  static final QueryParam<@Nullable String> SINCE = QueryParam.string("since").optional();
  static final QueryParam<@Nullable String> CLIENT = QueryParam.string("clientId").optional();
  static final QueryParam<@Nullable String> SECTION_FILTER = QueryParam.string("section").optional();
  static final QueryParam<Integer> LIMIT = QueryParam.integer("limit").defaultValue(50);
  static final QueryParam<@Nullable String> AFTER = QueryParam.string("after").optional();

  /** The stand-in platform: the calls each operation got, a failure per operation, the last bodies. */
  static final class Platform {
    final Map<String, Integer> calls = new ConcurrentHashMap<>();
    final Map<String, HttpException> fail = new ConcurrentHashMap<>();
    final Map<String, String> lastQuery = new ConcurrentHashMap<>();

    void hit(String id) {
      calls.merge(id, 1, Integer::sum);
      HttpException e = fail.get(id);
      if (e != null) {
        throw e;
      }
    }

    int count(String id) {
      return calls.getOrDefault(id, 0);
    }
  }

  static JsonNode json(String text) {
    return Json.mapper().readTree(text);
  }

  static final String USER1 =
      """
      {"id":"u1","email":"ann@example.com","name":"Ann Smith","active":true,"clientId":"acme","idpType":"INTERNAL",
       "roles":["orders:clerk"],"invitation":"PENDING","createdAt":"2026-12-01T08:00:00Z"}""";
  static final String USER2 =
      """
      {"id":"u2","email":"bob@example.com","name":"Bob Jones","active":true,"clientId":"acme","idpType":"OIDC",
       "roles":["orders:admin"],"createdAt":"2026-12-01T08:00:00Z","lastLoginAt":"2026-12-03T08:00:00Z"}""";
  static final String JOB =
      """
      {"id":"j1","eventId":"e1","code":"orders:sales:order:placed","status":"FAILED","kind":"EVENT","targetUrl":"https://sub.example/hook",
       "mode":"IMMEDIATE","createdAt":"2026-12-04T08:00:00Z","attemptCount":1}""";

  static String page(String... items) {
    return "{\"items\":[" + String.join(",", items) + "],\"nextCursor\":\"c2\"}";
  }

  static HttpException notFound(String code) {
    return new HttpException(404, code, "there is no such record of this application");
  }

  /** The rig: the routes, the stand-in sections and the pages, as an application binds them. */
  static final class Rig {
    final Platform platform = new Platform();
    final List<Operation<?, ?>> declared = new ArrayList<>();
    final Routes routes = new Routes("test");
    final AdminPages pages;
    final TestClient client;

    Rig(Function<AdminPages.Builder, AdminPages.Builder> options) {
      List<AdminSection> sections = new ArrayList<>();
      sections.add(AdminSection.of("about", "About", "/admin/about", perm("console", "view")).serving(get("/api/admin/about", "getAdminAbout", perm("console", "view"), r -> json(
          """
          {"application":"orders","framework":"0.1.0","environment":"test","startedAt":"2026-12-04T08:00:00Z","ready":true,
           "checks":[{"name":"database","status":"UP","critical":true}]}"""))));
      sections.add(AdminSection.of("config", "Configuration", "/admin/config", perm("config", "view")).serving(get("/api/admin/config", "listAdminConfig", perm("config", "view"), r -> json(
          """
          {"environment":"test","total":1,"set":1,"defaulted":0,"unset":0,
           "settings":[{"key":"app.health.timeout","module":"app","type":"DURATION","secret":false,"required":false,"state":"SET","source":"application.yaml","value":"PT3S","withheld":false,"description":"How long a health check may take"}],
           "health":{"ready":true,"checks":[]}}"""), STATE, Q)));
      sections.add(
          AdminSection.of("event-types", "Event types", "/admin/event-types", perm("event-types", "view"))
              .serving(
                  get("/api/admin/event-types", "listAdminEventTypes", perm("event-types", "view"), r -> json(page(
                      """
                      {"id":"et1","code":"orders:sales:order:placed","name":"Order placed","subdomain":"sales","aggregate":"order","event":"placed","status":"CURRENT","versionCount":2}""")), STATUS, Q, LIMIT, AFTER),
                  get("/api/admin/event-types/{id}", "getAdminEventType", perm("event-types", "view"), r -> {
                    if (!r.path(ID).equals("et1")) {
                      throw notFound("EVENT_TYPE_NOT_FOUND");
                    }
                    return json(
                        """
                        {"eventType":{"id":"et1","code":"orders:sales:order:placed","name":"Order placed","subdomain":"sales","aggregate":"order","event":"placed","status":"CURRENT","versionCount":1},
                         "versions":[{"version":"1.0","status":"CURRENT","schema":"{\\"type\\":\\"object\\"}"}]}""");
                  })));
      sections.add(
          AdminSection.of("roles", "Roles", "/admin/roles", perm("roles", "view"))
              .serving(
                  get("/api/admin/roles", "listAdminRoles", perm("roles", "view"), r -> json(page(
                      """
                      {"id":"r1","name":"orders:clerk","displayName":"Clerk","source":"CODE","clientManaged":true,"permissionCount":3}""",
                      """
                      {"id":"r2","name":"orders:admin","displayName":"Administrator","source":"CODE","clientManaged":false,"permissionCount":9}""")), Q, LIMIT, AFTER),
                  get("/api/admin/roles/{name}", "getAdminRole", perm("roles", "view"), r -> json(
                      "{\"role\":{\"id\":\"r1\",\"name\":\"" + r.path(NAME) + "\",\"displayName\":\"Clerk\",\"source\":\"CODE\",\"clientManaged\":true,\"permissionCount\":1},"
                          + "\"permissions\":[\"orders:orders:order:view\"]}"))));
      Operation<Invite, JsonNode> invite =
          Operation.post("/api/admin/users", Invite.V, JsonNode.class).id("inviteAdminUser").status(201).permission(perm("users", "invite")).build();
      bind(invite, r -> {
        platform.hit("inviteAdminUser");
        boolean link = Boolean.TRUE.equals(r.body().returnInviteLink());
        return Outcome.ok(json(link ? "{\"id\":\"u3\",\"invitationSent\":false,\"inviteLink\":\"" + LINK + "\"}" : "{\"id\":\"u3\",\"invitationSent\":true}"));
      });
      Operation<Resend, JsonNode> resend =
          Operation.post("/api/admin/invitations/{id}/resend", Resend.V, JsonNode.class).id("resendAdminInvitation").path(ID).permission(perm("users", "resend")).build();
      bind(resend, r -> {
        platform.hit("resendAdminInvitation");
        boolean link = Boolean.TRUE.equals(r.body().returnInviteLink());
        return Outcome.ok(json(link ? "{\"inviteLink\":\"" + LINK + "\",\"expiresAt\":\"2026-12-11T08:00:00Z\"}" : "{\"expiresAt\":\"2026-12-11T08:00:00Z\"}"));
      });
      Operation<NoBody, NoBody> revoke =
          Operation.delete("/api/admin/invitations/{id}", NoBody.class).id("revokeAdminInvitation").path(ID).permission(perm("users", "revoke")).build();
      bind(revoke, r -> {
        platform.hit("revokeAdminInvitation");
        return Outcome.noContent();
      });
      sections.add(
          AdminSection.of("users", "Users", "/admin/users", perm("users", "view"))
              .serving(
                  get("/api/admin/users", "listAdminUsers", perm("users", "view"), r -> json(page(USER1, USER2)), Q, ACTIVE, LIMIT, AFTER),
                  get("/api/admin/users/{id}", "getAdminUser", perm("users", "view"), r -> switch (r.path(ID)) {
                    case "u1" -> json(USER1);
                    case "u2" -> json(USER2);
                    default -> throw notFound("USER_NOT_FOUND");
                  }),
                  invite,
                  get("/api/admin/invitations", "listAdminInvitations", perm("users", "view"), r -> json(
                      """
                      {"items":[{"userId":"u1","email":"ann@example.com","name":"Ann Smith","clientId":"acme","roles":["orders:clerk"],"status":"PENDING","createdAt":"2026-12-01T08:00:00Z"}]}"""), STATUS, LIMIT, AFTER),
                  resend,
                  revoke));
      sections.add(
          AdminSection.of("activity", "Activity", "/admin/activity", perm("activity", "view"))
              .serving(
                  get("/api/admin/events", "listAdminEvents", perm("activity", "view"), r -> json(page(
                      """
                      {"id":"e1","type":"orders:sales:order:placed","source":"orders","subject":"order/1","time":"2026-12-04T08:00:00Z","clientId":"acme"}""")), TYPE, CORRELATION, SINCE, LIMIT, AFTER),
                  get("/api/admin/events/{id}", "getAdminEvent", perm("activity", "view"), r -> json(
                      """
                      {"event":{"id":"e1","type":"orders:sales:order:placed","source":"orders","time":"2026-12-04T08:00:00Z"},
                       "data":"{\\"orderId\\":\\"o1\\"}","dataTruncated":false,"context":[{"key":"tenant","value":"acme"}],
                       "dispatchJobs":[%s]}""".formatted(JOB))),
                  get("/api/admin/dispatch-jobs", "listAdminDispatchJobs", perm("activity", "view"), r -> json(page(JOB)), STATUS, CODE, SINCE, LIMIT, AFTER),
                  get("/api/admin/dispatch-jobs/{id}", "getAdminDispatchJob", perm("activity", "view"), r -> json(
                      """
                      {"job":%s,"protocol":"HTTP","lastError":"503 from subscriber",
                       "attempts":[{"attemptNumber":1,"attemptedAt":"2026-12-04T08:00:01Z","responseCode":503,"responseBody":"busy","responseBodyTruncated":false,"success":false,"errorMessage":"subscriber unavailable"}]}"""
                          .formatted(JOB)))));
      sections.add(platformConfig());
      // the application's own section, and a section for platform operators only
      sections.add(AdminSection.of("orders", "Orders", "/admin/orders", perm("orders", "view")).icon("i-lucide-list"));
      sections.add(AdminSection.of("ops", "Operations", "/admin/ops", perm("ops", "view")).icon("i-lucide-not-in-the-sprite").operatorsOnly());
      routes.declare(declared);

      Views views =
          Views.builder(ASSETS)
              .shell(AdminPagesTest::shell)
              .locales(LocaleResolver.builder().supported("en", "af").build())
              .catalogs(Bundle.kit())
              .build();
      pages = options.apply(AdminPages.builder(views, new AdminRegistry(sections, false)).backTo("/orders")).build();
      pages.routes(routes);
      routes.get(
          "/admin/orders",
          r -> pages.page(r, "orders", "Orders", Markup.raw("<p id=\"own-orders\">The demo's own admin page.</p>")),
          RouteOptions.requiresContext());
      routes.get("/admin/ops", r -> pages.page(r, "ops", "Operations", Markup.raw("<p id=\"ops\">ops</p>")), RouteOptions.requiresContext());
      ASSETS.register(routes.forModule("ui"));
      client = TestClient.of(routes, RESOLVER);
    }

    private AdminSection platformConfig() {
      Map<String, String> store = new LinkedHashMap<>();
      store.put("mail|sender|", "PLAIN|orders@example.com");
      store.put("mail|api-key|acme", "SECRET|s3cr3t-value");
      Operation<NoBody, JsonNode> list =
          get("/api/admin/platform-config", "listAdminPlatformConfig", perm("platform-config", "view"), r -> {
            platform.lastQuery.put("listAdminPlatformConfig", String.valueOf(r.query(CLIENT)));
            List<String> items = new ArrayList<>();
            store.forEach((k, v) -> {
              String[] key = k.split("\\|", -1);
              String[] val = v.split("\\|", 2);
              String client = key[2].isEmpty() ? "null" : "\"" + key[2] + "\"";
              String shown = val[0].equals("SECRET") ? "***" : val[1];
              items.add(
                  "{\"section\":\"%s\",\"property\":\"%s\",\"clientId\":%s,\"valueType\":\"%s\",\"value\":\"%s\",\"updatedAt\":\"2026-12-04T08:00:00Z\"}"
                      .formatted(key[0], key[1], client, val[0], shown));
            });
            return json("{\"items\":[" + String.join(",", items) + "]}");
          }, SECTION_FILTER, CLIENT);
      Operation<SetConfig, JsonNode> set =
          Operation.put("/api/admin/platform-config/{section}/{property}", SetConfig.V, JsonNode.class)
              .id("setAdminPlatformConfig").path(SECTION, PROPERTY).query(CLIENT).permission(perm("platform-config", "manage")).build();
      bind(set, r -> {
        platform.hit("setAdminPlatformConfig");
        String client = r.query(CLIENT);
        store.put(r.path(SECTION) + "|" + r.path(PROPERTY) + "|" + (client == null ? "" : client), r.body().valueType() + "|" + r.body().value());
        return Outcome.ok(json("{\"section\":\"" + r.path(SECTION) + "\",\"property\":\"" + r.path(PROPERTY) + "\",\"valueType\":\"" + r.body().valueType() + "\",\"value\":\"***\",\"updatedAt\":\"2026-12-04T08:00:00Z\"}"));
      });
      Operation<NoBody, NoBody> delete =
          Operation.delete("/api/admin/platform-config/{section}/{property}", NoBody.class)
              .id("deleteAdminPlatformConfig").path(SECTION, PROPERTY).query(CLIENT).permission(perm("platform-config", "manage")).build();
      bind(delete, r -> {
        platform.hit("deleteAdminPlatformConfig");
        String client = r.query(CLIENT);
        store.remove(r.path(SECTION) + "|" + r.path(PROPERTY) + "|" + (client == null ? "" : client));
        return Outcome.noContent();
      });
      Operation<NoBody, JsonNode> reveal =
          Operation.post("/api/admin/platform-config/{section}/{property}/reveal", JsonNode.class)
              .id("revealAdminPlatformConfig").path(SECTION, PROPERTY).query(CLIENT).permission(perm("platform-config", "reveal")).build();
      bind(reveal, r -> {
        platform.hit("revealAdminPlatformConfig");
        String client = r.query(CLIENT);
        String v = store.get(r.path(SECTION) + "|" + r.path(PROPERTY) + "|" + (client == null ? "" : client));
        if (v == null) {
          throw notFound("CONFIG_NOT_FOUND");
        }
        return Outcome.ok(json("{\"section\":\"" + r.path(SECTION) + "\",\"property\":\"" + r.path(PROPERTY) + "\",\"value\":\"" + v.split("\\|", 2)[1] + "\",\"updatedAt\":\"2026-12-04T08:00:00Z\"}"));
      });
      return AdminSection.of("platform-config", "Platform config", "/admin/platform-config", perm("platform-config", "view"))
          .icon("i-lucide-key-round")
          .serving(list, set, delete, reveal);
    }

    @FunctionalInterface
    interface Answer {
      JsonNode answer(io.logres.seroni.http.OperationRequest<NoBody> request) throws Exception;
    }

    Operation<NoBody, JsonNode> get(String pattern, String id, String permission, Answer answer, QueryParam<?>... query) {
      Operation.Builder<NoBody, JsonNode> b = Operation.get(pattern, JsonNode.class).id(id).permission(permission).query(query);
      if (pattern.contains("{id}")) {
        b = b.path(ID);
      }
      if (pattern.contains("{name}")) {
        b = b.path(NAME);
      }
      Operation<NoBody, JsonNode> op = b.build();
      bind(op, r -> {
        platform.hit(id);
        return Outcome.ok(answer.answer(r));
      });
      return op;
    }

    <B, R> void bind(Operation<B, R> op, io.logres.seroni.http.OperationHandler<B, R> handler) {
      declared.add(op);
      routes.bind(op, handler);
    }

    TestResponse get(String target, @Nullable List<String> perms) {
      return call("GET", target, perms, null, false, null, null);
    }

    TestResponse call(String method, String target, @Nullable List<String> perms, @Nullable String tier, boolean datastar, @Nullable Map<String, List<String>> form, @Nullable String lang) {
      TestClient.Call c = method.equals("POST") ? client.post(target) : client.get(target);
      if (perms != null) {
        c = c.header("X-Perms", String.join(",", perms));
      }
      if (tier != null) {
        c = c.header("X-Tier", tier);
      }
      if (datastar) {
        c = c.header("Datastar-Request", "true");
      }
      if (lang != null) {
        c = c.header("Accept-Language", lang);
      }
      if (form != null) {
        c = c.header("Content-Type", "application/x-www-form-urlencoded").body(encode(form));
      }
      return c.send();
    }

    TestResponse datastar(String target, List<String> perms) {
      return call("GET", target, perms, null, true, null, null);
    }

    TestResponse post(String target, List<String> perms, boolean datastar, Map<String, List<String>> form) {
      return call("POST", target, perms, null, datastar, form, null);
    }
  }

  static String encode(Map<String, List<String>> form) {
    List<String> parts = new ArrayList<>();
    form.forEach((k, vs) -> vs.forEach(v -> parts.add(URLEncoder.encode(k, StandardCharsets.UTF_8) + "=" + URLEncoder.encode(v, StandardCharsets.UTF_8))));
    return String.join("&", parts);
  }

  /** The caller from headers: X-Perms (comma separated; absent: not signed in) and X-Tier. */
  static final ContextResolver RESOLVER =
      request -> {
        String perms = request.header("X-Perms");
        if (perms == null) {
          throw new HttpException(401, "UNAUTHENTICATED", "not signed in");
        }
        Set<String> held = new HashSet<>();
        for (String p : perms.split(",")) {
          if (!p.isBlank()) {
            held.add(p.strip());
          }
        }
        Context cx = Context.of(new ClientId("acme")).withPrincipal(new PrincipalId("usr_ann")).withPermissions(held);
        String tier = request.header("X-Tier");
        return tier == null ? cx : cx.withTier(tier);
      };

  static Props.AppShell shell(io.logres.seroni.http.Request r) {
    return new Props.AppShell(
        "/orders",
        List.of(new Props.NavGroup("Orders", List.of(new Props.NavItem("All orders", "/orders", null, false)))),
        new Props.ShellUser("Ann Smith", null, "AS"),
        "1",
        null,
        null,
        "/auth/logout",
        null,
        null,
        null);
  }

  static Rig rig() {
    return new Rig(b -> b);
  }

  static final Pattern INLINE_SCRIPT = Pattern.compile("<script(?:\\s[^>]*)?>[^<]+</script>");
  static final Pattern ON_ATTRIBUTE = Pattern.compile("\\son[a-z]+=");

  // ---- each page renders ---------------------------------------------------------------------------

  @Test
  void eachPageRendersAsADocumentAndAsAPatch() {
    Rig r = rig();
    Map<String, List<String>> pages = new LinkedHashMap<>();
    pages.put("/admin/about", List.of("Application", "Health", "id=\"admin-about\""));
    pages.put("/admin/config", List.of("app.health.timeout", "PT3S", "Environment test"));
    pages.put("/admin/event-types", List.of("orders:sales:order:placed", "Order placed", "CURRENT"));
    pages.put("/admin/event-types/et1", List.of("orders:sales:order:placed", "1.0", "Subdomain"));
    pages.put("/admin/roles", List.of("orders:clerk", "Administrator"));
    pages.put("/admin/roles/orders:clerk", List.of("orders:orders:order:view"));
    pages.put("/admin/users", List.of("Ann Smith", "bob@example.com", "PENDING", "clerk"));
    pages.put("/admin/users?show=PENDING", List.of("Ann Smith"));
    pages.put("/admin/users/u2", List.of("Bob Jones", "Company directory"));
    pages.put("/admin/activity", List.of("orders:sales:order:placed", "order/1"));
    pages.put("/admin/activity?view=jobs", List.of("FAILED", "aria-current=\"page\""));
    pages.put("/admin/activity/events/e1", List.of("orderId", "tenant", "Dispatch jobs"));
    pages.put("/admin/activity/jobs/j1", List.of("https://sub.example/hook", "Delivery target", "busy", "subscriber unavailable"));
    pages.put("/admin/event-types?status=BOGUS", List.of("Order placed"));
    pages.put("/admin/activity?since=2026-12-01T08:00", List.of("order/1"));
    pages.put("/admin/platform-config", List.of("mail", "sender", "orders@example.com", "api-key", "SECRET"));
    pages.forEach(
        (target, wants) -> {
          TestResponse doc = r.get(target, EVERYTHING);
          assertThat(doc.status()).as(target).isEqualTo(200);
          assertThat(doc.body()).as(target).contains("<!DOCTYPE html>", "aria-label=\"breadcrumb\"").contains(wants);
          assertThat(INLINE_SCRIPT.matcher(doc.body()).find() || ON_ATTRIBUTE.matcher(doc.body()).find()).as("inline script or on* in " + target).isFalse();
          TestResponse patch = r.datastar(target, EVERYTHING);
          assertThat(patch.status()).as(target).isEqualTo(200);
          assertThat(patch.body()).as(target).contains("event: datastar-patch-elements");
          assertThat(patch.header("Content-Type")).as(target).startsWith("text/event-stream");
        });
    assertThat(r.platform.count("listAdminPlatformConfig")).isPositive();
  }

  @Test
  void theShellIsTheApplicationsWithTheAdminNavigation() {
    Rig r = rig();
    String body = r.get("/admin/users", EVERYTHING).body();
    assertThat(body)
        .contains("Ann Smith", "href=\"/admin/about\"", "href=\"/admin/roles\"", "href=\"/admin/orders\"", "Back to the application", "href=\"/orders\"")
        .doesNotContain("All orders")
        .contains("aria-current=\"page\"");
    int about = body.indexOf("href=\"/admin/about\"");
    int users = body.indexOf("href=\"/admin/users\"");
    int orders = body.indexOf("href=\"/admin/orders\"");
    int back = body.indexOf("Back to the application");
    assertThat(about).isLessThan(users);
    assertThat(users).isLessThan(orders);
    assertThat(orders).isLessThan(back);
    // the icon of a section the sprite lacks is layout-grid; the operators-only section is listed for an operator
    String op = r.call("GET", "/admin/users", EVERYTHING, Context.TIER_ANCHOR, false, null, null).body();
    assertThat(op).contains("href=\"/admin/ops\"", "#i-layout-grid");
    assertThat(r.pages.navigation(fakeRequestFor(r))).isNotEmpty();
    // the admin pages are one labelled group (a section) with the settings icon, then the way back at the top level
    List<Props.NavGroup> groups = r.pages.navigation(fakeRequestFor(r));
    assertThat(groups.get(0).label()).isNotEmpty();
    assertThat(groups.get(0).icon()).isEqualTo("settings");
    assertThat(groups.get(1).label()).isNull();
    assertThat(body).contains("fc-nav-section-btn", "fc-nav-fly-");
  }

  /** A request on a route the navigation is read from (the Java API, not only through the pages). */
  private static io.logres.seroni.http.Request fakeRequestFor(Rig r) {
    List<io.logres.seroni.http.Request> seen = new ArrayList<>();
    Routes routes = new Routes("probe");
    routes.get(
        "/admin/probe",
        req -> {
          seen.add(req);
          return io.logres.seroni.http.Response.empty(204);
        },
        RouteOptions.requiresContext());
    TestClient.of(routes, RESOLVER).get("/admin/probe").header("X-Perms", APP + ":admin:*:*").send();
    return seen.get(0);
  }

  @Test
  void theNavigationListsOnlyWhatTheViewerMayUse() {
    Rig r = rig();
    String body = r.get("/admin/users", List.of(perm("console", "view"), perm("users", "view"))).body();
    assertThat(body).contains("href=\"/admin/about\"", "href=\"/admin/users\"");
    assertThat(body).doesNotContain("href=\"/admin/roles\"", "href=\"/admin/activity\"", "href=\"/admin/config\"", "href=\"/admin/orders\"", "href=\"/admin/ops\"", "href=\"/admin/platform-config\"");
    assertThat(r.get("/admin/users", EVERYTHING).body()).doesNotContain("href=\"/admin/ops\"");
  }

  @Test
  void theIndexSendsTheViewerToTheFirstSection() {
    Rig r = rig();
    TestResponse a = r.get("/admin", EVERYTHING);
    assertThat(a.status()).isEqualTo(303);
    assertThat(a.header("Location")).isEqualTo("/admin/about");
    a = r.get("/admin", List.of(perm("roles", "view")));
    assertThat(a.status()).isEqualTo(303);
    assertThat(a.header("Location")).isEqualTo("/admin/roles");
    TestResponse none = r.get("/admin", List.of("orders:orders:order:view"));
    assertThat(none.status()).isEqualTo(403);
    assertThat(none.body()).contains("Not allowed.");
    assertThat(r.get("/admin", null).status()).isEqualTo(401);
  }

  // ---- permissions hide and refuse -------------------------------------------------------------------

  @Test
  void aPageRefusesAViewerWithoutTheSectionAndCallsNothing() {
    Rig r = rig();
    TestResponse a = r.get("/admin/roles", List.of(perm("console", "view"), perm("users", "view")));
    assertThat(a.status()).isEqualTo(403);
    assertThat(a.body()).contains("Not allowed.", "href=\"/admin/users\"");
    assertThat(r.platform.count("listAdminRoles")).isZero();
    TestResponse d = r.datastar("/admin/roles/orders:clerk", List.of(perm("users", "view")));
    assertThat(d.status()).isEqualTo(200);
    assertThat(d.body()).contains("datastar-patch-elements", "Not allowed.");
    assertThat(r.platform.count("getAdminRole")).isZero();
    // the operators-only own section: refused to a client's administrator by page(), shown to an operator
    assertThat(r.get("/admin/ops", EVERYTHING).status()).isEqualTo(403);
    assertThat(r.call("GET", "/admin/ops", EVERYTHING, Context.TIER_ANCHOR, false, null, null).body()).contains("id=\"ops\"");
  }

  @Test
  void actionsAreShownOnlyWithTheirPermissionAndRefusedWithoutIt() {
    Rig r = rig();
    List<String> reader = List.of(perm("users", "view"));
    String list = r.get("/admin/users", reader).body();
    assertThat(list).contains("Ann Smith").doesNotContain("admin-invite-open", "id=\"admin-invite\"");
    String drawer = r.datastar("/admin/users/u1", reader).body();
    assertThat(drawer).contains("Ann Smith", "The invitation has not been used yet.").doesNotContain("admin-resend-email", "admin-resend-link", "admin-revoke-open");

    assertThat(r.get("/admin/users", EVERYTHING).body()).contains("admin-invite-open", "id=\"admin-invite\"", "value=\"orders:clerk\"");
    assertThat(r.datastar("/admin/users/u1", EVERYTHING).body()).contains("admin-resend-email", "admin-resend-link", "admin-revoke-open", "/admin/users/u1/revoke");

    String partial = r.datastar("/admin/users/u1", List.of(perm("users", "view"), perm("users", "resend"))).body();
    assertThat(partial).contains("admin-resend-email").doesNotContain("admin-revoke-open");

    Map<String, Map<String, List<String>>> actions = new LinkedHashMap<>();
    actions.put("/admin/users", Map.of("email", List.of("c@example.com"), "name", List.of("C"), "clientId", List.of("acme"), "roles", List.of("orders:clerk")));
    actions.put("/admin/users/u1/resend", Map.of("link", List.of("false")));
    actions.put("/admin/users/u1/revoke", Map.of());
    actions.forEach(
        (target, form) -> {
          TestResponse refused = r.post(target, reader, false, form);
          assertThat(refused.status()).as(target).isEqualTo(403);
          assertThat(refused.body()).as(target).contains("Not allowed.");
        });
    for (String id : List.of("inviteAdminUser", "resendAdminInvitation", "revokeAdminInvitation")) {
      assertThat(r.platform.count(id)).as(id).isZero();
    }
  }

  // ---- drawers ---------------------------------------------------------------------------------------

  @Test
  void aRecordIsADrawerPatchAndAPageOfItsOwn() {
    Rig r = rig();
    String patch = r.datastar("/admin/users/u2", EVERYTHING).body();
    assertThat(patch).contains("datastar-patch-elements", "selector #admin-drawer", "mode inner", "Bob Jones", "datastar-patch-signals", "\"adminSel\":\"u2\"");
    assertThat(patch).doesNotContain("<!DOCTYPE html>");
    assertThat(patch.split("event: datastar-patch-elements", -1)).hasSize(2);
    String page = r.get("/admin/users/u2", EVERYTHING).body();
    assertThat(page).contains("<!DOCTYPE html>", "Bob Jones", "aria-current=\"page\"");
    assertThat(r.get("/admin/users", EVERYTHING).body()).contains("data-id=\"u2\"", "href=\"/admin/users/u2\"", "$adminSel = el.dataset.id; @get(el.href)");
  }

  // ---- failures --------------------------------------------------------------------------------------

  @Test
  void aPlatformFailureShowsItsMessage() {
    Rig r = rig();
    r.platform.fail.put("listAdminRoles", new HttpException(502, "PLATFORM_ERROR", "the application's service account needs the platform's role:view permission"));
    TestResponse a = r.get("/admin/roles", EVERYTHING);
    assertThat(a.status()).isEqualTo(200);
    assertThat(a.body()).contains("That could not be done.", "needs the platform's role:view permission");
    r.platform.fail.put("listAdminUsers", new HttpException(500, "INTERNAL", "db at 10.0.0.1 refused"));
    TestResponse b = r.get("/admin/users", EVERYTHING);
    assertThat(b.body()).contains("The request could not be completed.").doesNotContain("10.0.0.1");
  }

  @Test
  void aRecordThatIsNotFoundIsAFlashInTheDrawerAndA404Page() {
    Rig r = rig();
    assertThat(r.datastar("/admin/users/nobody", EVERYTHING).body()).contains("there is no such record of this application", "\"adminSel\":\"\"");
    TestResponse page = r.get("/admin/users/nobody", EVERYTHING);
    assertThat(page.status()).isEqualTo(404);
    assertThat(page.body()).contains("there is no such record of this application");
  }

  // ---- actions ---------------------------------------------------------------------------------------

  @Test
  void theInvitationLinkIsShownOnceAndNeverInTheList() {
    Rig r = rig();
    Map<String, List<String>> form = Map.of("email", List.of("cy@example.com"), "name", List.of("Cy"), "clientId", List.of("acme"), "roles", List.of("orders:clerk"), "link", List.of("on"));
    TestResponse a = r.post("/admin/users", EVERYTHING, true, form);
    assertThat(a.status()).isEqualTo(200);
    assertThat(a.body()).contains(LINK, "selector #admin-dialogs", "Invitation link created.", "id=\"admin-list\"");
    assertThat(a.header("Cache-Control")).isEqualTo("no-store");
    assertThat(r.get("/admin/users", EVERYTHING).body()).doesNotContain(LINK);
    TestResponse n = r.post("/admin/users", EVERYTHING, false, form);
    assertThat(n.status()).isEqualTo(200);
    assertThat(n.body()).contains("<!DOCTYPE html>", LINK, "id=\"admin-invite-link\"");
    assertThat(n.header("Cache-Control")).isEqualTo("no-store");
    TestResponse m = r.post("/admin/users", EVERYTHING, false, Map.of("email", List.of("di@example.com"), "name", List.of("Di"), "clientId", List.of("acme"), "roles", List.of("orders:clerk")));
    assertThat(m.status()).isEqualTo(303);
    assertThat(m.header("Location")).isEqualTo("/admin/users?done=invited");
    assertThat(r.get("/admin/users?done=invited", EVERYTHING).body()).contains("Invitation sent.");
  }

  @Test
  void anInviteTheOperationRefusesPutsTheErrorsOnTheFields() {
    Rig r = rig();
    Map<String, List<String>> form = Map.of("email", List.of(""), "name", List.of("Cy"), "clientId", List.of("acme"));
    TestResponse a = r.post("/admin/users", EVERYTHING, true, form);
    assertThat(a.body()).contains("id=\"admin-invite\"", "aria-invalid=\"true\"", "admin-invite-email-err", "value=\"Cy\"");
    TestResponse n = r.post("/admin/users", EVERYTHING, false, form);
    assertThat(n.status()).isEqualTo(422);
    assertThat(n.body()).contains("<!DOCTYPE html>", "admin-invite-email-err");
  }

  @Test
  void resendAndRevoke() {
    Rig r = rig();
    TestResponse a = r.post("/admin/users/u1/resend", EVERYTHING, true, Map.of("link", List.of("true")));
    assertThat(a.body()).contains(LINK, "selector #admin-drawer", "Invitation link created.");
    assertThat(a.header("Cache-Control")).isEqualTo("no-store");
    TestResponse b = r.post("/admin/users/u1/resend", EVERYTHING, false, Map.of("link", List.of("false")));
    assertThat(b.status()).isEqualTo(303);
    assertThat(b.header("Location")).isEqualTo("/admin/users/u1?done=resent");
    TestResponse c = r.post("/admin/users/u1/revoke", EVERYTHING, true, Map.of());
    assertThat(c.body()).contains("Invitation revoked.");
    assertThat(r.platform.count("revokeAdminInvitation")).isEqualTo(1);
  }

  // ---- platform config (Java only) -------------------------------------------------------------------

  @Test
  void platformConfigShowsTheActionsTheViewerHoldsAndRefusesTheRest() {
    Rig r = rig();
    List<String> reader = List.of(perm("platform-config", "view"));
    String list = r.get("/admin/platform-config", reader).body();
    assertThat(list).contains("orders@example.com", "SECRET").doesNotContain("s3cr3t-value", "/admin/platform-config/reveal", "/admin/platform-config/delete", "id=\"" + AdminViews.CONFIG_DIALOG_ID + "\"");
    String all = r.get("/admin/platform-config", EVERYTHING).body();
    assertThat(all).contains("/admin/platform-config/reveal", "/admin/platform-config/delete", "id=\"" + AdminViews.CONFIG_DIALOG_ID + "\"").doesNotContain("s3cr3t-value");
    for (String target : List.of("/admin/platform-config", "/admin/platform-config/delete", "/admin/platform-config/reveal")) {
      TestResponse refused = r.post(target, reader, false, Map.of("section", List.of("mail"), "property", List.of("api-key"), "clientId", List.of("acme"), "value", List.of("x")));
      assertThat(refused.status()).as(target).isEqualTo(403);
    }
    assertThat(r.platform.count("setAdminPlatformConfig") + r.platform.count("deleteAdminPlatformConfig") + r.platform.count("revealAdminPlatformConfig")).isZero();
  }

  @Test
  void aRevealedSecretIsShownOnceAndNeverStored() {
    Rig r = rig();
    Map<String, List<String>> form = Map.of("section", List.of("mail"), "property", List.of("api-key"), "clientId", List.of("acme"));
    TestResponse a = r.post("/admin/platform-config/reveal", EVERYTHING, true, form);
    assertThat(a.status()).isEqualTo(200);
    assertThat(a.body()).contains("s3cr3t-value", "selector #admin-dialogs");
    assertThat(a.header("Cache-Control")).isEqualTo("no-store");
    TestResponse n = r.post("/admin/platform-config/reveal", EVERYTHING, false, form);
    assertThat(n.body()).contains("<!DOCTYPE html>", "s3cr3t-value", "id=\"" + AdminViews.REVEALED_DIALOG_ID + "\"");
    assertThat(n.header("Cache-Control")).isEqualTo("no-store");
    assertThat(r.get("/admin/platform-config", EVERYTHING).body()).doesNotContain("s3cr3t-value");
  }

  @Test
  void aPropertyIsSetAndDeleted() {
    Rig r = rig();
    TestResponse set = r.post("/admin/platform-config", EVERYTHING, false, Map.of("section", List.of("mail"), "property", List.of("reply-to"), "value", List.of("help@example.com")));
    assertThat(set.status()).isEqualTo(303);
    assertThat(set.header("Location")).isEqualTo("/admin/platform-config?done=saved");
    assertThat(r.get("/admin/platform-config?done=saved", EVERYTHING).body()).contains("reply-to", "help@example.com", "Property saved.");
    TestResponse patch = r.post("/admin/platform-config", EVERYTHING, true, Map.of("section", List.of("mail"), "property", List.of("footer"), "value", List.of("Thanks")));
    assertThat(patch.body()).contains("datastar-patch-elements", "footer", "Property saved.");
    TestResponse deleted = r.post("/admin/platform-config/delete", EVERYTHING, false, Map.of("section", List.of("mail"), "property", List.of("reply-to")));
    assertThat(deleted.status()).isEqualTo(303);
    assertThat(r.get("/admin/platform-config", EVERYTHING).body()).doesNotContain("help@example.com");
  }

  @Test
  void aRowsEditOpensTheFormFilledFromTheRowWithoutItsValue() {
    Rig r = rig();
    String list = r.get("/admin/platform-config", EVERYTHING).body();
    assertThat(list).contains("href=\"/admin/platform-config?edit=mail&amp;editProperty=api-key&amp;editClient=acme\"");
    String edit = r.get("/admin/platform-config?edit=mail&editProperty=api-key&editClient=acme", EVERYTHING).body();
    assertThat(edit).contains("id=\"" + AdminViews.CONFIG_DIALOG_ID + "\"", "value=\"api-key\"", "value=\"acme\"").doesNotContain("s3cr3t-value");
    // without manage there is no edit link and no form, and the query opens nothing
    List<String> reader = List.of(perm("platform-config", "view"));
    assertThat(r.get("/admin/platform-config?edit=mail&editProperty=api-key&editClient=acme", reader).body())
        .doesNotContain("editProperty=", "id=\"" + AdminViews.CONFIG_DIALOG_ID + "\"");
  }

  @Test
  void aSecretNamedByItsMaskAndAnotherClientAreRefusedOnTheForm() {
    Rig r = rig();
    TestResponse mask = r.post("/admin/platform-config", EVERYTHING, true, Map.of("section", List.of("mail"), "property", List.of("api-key"), "value", List.of("***"), "secret", List.of("on")));
    assertThat(mask.body()).contains("id=\"" + AdminViews.CONFIG_DIALOG_ID + "\"", "aria-invalid=\"true\"");
    // without all-clients, only the global scope and the viewer's own client
    List<String> manager = List.of(perm("platform-config", "view"), perm("platform-config", "manage"));
    TestResponse other = r.post("/admin/platform-config", manager, false, Map.of("section", List.of("mail"), "property", List.of("x"), "value", List.of("y"), "client", List.of("globex")));
    assertThat(other.status()).isEqualTo(422);
    assertThat(r.platform.count("setAdminPlatformConfig")).isZero();
    TestResponse own = r.post("/admin/platform-config", manager, false, Map.of("section", List.of("mail"), "property", List.of("x"), "value", List.of("y"), "client", List.of("acme")));
    assertThat(own.status()).isEqualTo(303);
    assertThat(r.platform.count("setAdminPlatformConfig")).isEqualTo(1);
  }

  // ---- the application's own section, options -------------------------------------------------------

  @Test
  void theApplicationsOwnSectionRendersInTheAdminShell() {
    Rig r = rig();
    String body = r.get("/admin/orders", EVERYTHING).body();
    assertThat(body).contains("id=\"own-orders\"", "aria-label=\"breadcrumb\"", "href=\"/admin\"", "Back to the application");
    TestResponse refused = r.get("/admin/orders", List.of(perm("users", "view")));
    assertThat(refused.status()).isEqualTo(403);
    assertThat(refused.body()).contains("Not allowed.");
  }

  @Test
  void withoutLeavesAPageToTheApplication() {
    Rig r = new Rig(b -> b.without(AdminPages.ROLES));
    assertThat(r.pages.serves(AdminPages.ROLES)).isFalse();
    assertThat(r.pages.serves(AdminPages.USERS)).isTrue();
    assertThat(r.get("/admin/roles", EVERYTHING).status()).isEqualTo(404);
    assertThat(r.get("/admin/users", EVERYTHING).body()).contains("href=\"/admin/roles\"");
  }

  @Test
  void theBuilderRefusesWhatCannotWork() {
    Views views = Views.builder(ASSETS).build();
    AdminRegistry registry = new AdminRegistry(List.of(AdminSection.of("users", "Users", "/admin/people", perm("users", "view"))), false);
    assertThatThrownBy(() -> AdminPages.builder(views, registry).without("nope")).isInstanceOf(IllegalArgumentException.class).hasMessageContaining("not a standard section");
    assertThatThrownBy(() -> AdminPages.builder(views, registry).backTo("https://elsewhere.example")).isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> AdminPages.builder(views, registry).build())
        .isInstanceOf(IllegalArgumentException.class)
        .hasMessageContaining("does not serve listAdminUsers")
        .hasMessageContaining("its page is at /admin/users");
  }

  @Test
  void afrikaansReadersGetTheAfrikaansCatalog() {
    Rig r = rig();
    String body = r.call("GET", "/admin/users", EVERYTHING, null, false, null, "af").body();
    assertThat(body).contains("lang=\"af\"", "Gebruikers", "Terug na die toepassing", "Nooi gebruiker");
  }

  @Test
  void aShellEditChangesThatPageOnly() {
    Views views = Views.builder(ASSETS).shell(AdminPagesTest::shell).build();
    Routes routes = new Routes("test");
    routes.get("/plain", req -> views.page(req, "Plain", Markup.raw("<p>plain</p>")));
    routes.get(
        "/edited",
        req ->
            views.page(
                req,
                200,
                "Edited",
                Markup.raw("<p>edited</p>"),
                List.of(),
                List.of(),
                s -> new Props.AppShell(s.logoHref(), List.of(new Props.NavGroup(null, List.of(new Props.NavItem("Elsewhere", "/elsewhere", null, false)))), s.user(), s.version(), s.profileHref(), s.resetPasswordHref(), s.signOutAction(), s.signOutAttrs(), s.theme(), s.brand())));
    ASSETS.register(routes.forModule("ui"));
    TestClient c = TestClient.of(routes);
    assertThat(c.get("/plain").send().body()).contains("All orders").doesNotContain("Elsewhere");
    assertThat(c.get("/edited").send().body()).contains("Elsewhere").doesNotContain("All orders");
  }

  // ---- words and classes ------------------------------------------------------------------------------

  private static String sources() throws IOException {
    StringBuilder all = new StringBuilder();
    try (var files = Files.list(Path.of("src/main/java/io/logres/seroni/ui/admin"))) {
      for (Path f : files.filter(p -> p.toString().endsWith(".java")).toList()) {
        all.append(Files.readString(f));
      }
    }
    return all.toString();
  }

  @Test
  void everyAdminKeyIsInBothCatalogs() throws IOException {
    Bundle kit = Bundle.kit();
    Matcher m = Pattern.compile("\"(admin\\.[A-Za-z0-9_.-]+)\"").matcher(sources());
    Set<String> keys = new HashSet<>();
    while (m.find()) {
      if (!m.group(1).endsWith(".")) {
        keys.add(m.group(1));
      }
    }
    keys.addAll(List.of("admin.users.done.resent", "admin.users.done.revoked", "admin.platform_config.done.saved", "admin.platform_config.done.deleted", "admin.section.platform-config.title"));
    assertThat(keys).hasSizeGreaterThan(50);
    for (String lang : List.of("en", "af")) {
      var messages = kit.messages(lang);
      List<String> missing = keys.stream().filter(k -> !messages.has(k)).sorted().toList();
      assertThat(missing).as(lang).isEmpty();
    }
  }

  @Test
  void everyClassIsInTheKitsStylesheet() throws IOException {
    String css = Files.readString(Path.of("src/main/resources/fw-ui/kit.css"));
    Matcher m = Pattern.compile("(?:\"class\", |cls\\()\"([^\"]*)\"").matcher(sources());
    Set<String> classes = new HashSet<>();
    while (m.find()) {
      classes.addAll(Arrays.asList(m.group(1).split("\\s+")));
    }
    assertThat(classes).hasSizeGreaterThan(15);
    assertThat(classes.stream().filter(c -> !Pattern.compile("\\." + Pattern.quote(c).replace("\\Q", "\\Q") + "[^\\w-]").matcher(css).find()).toList()).isEmpty();
  }
}
