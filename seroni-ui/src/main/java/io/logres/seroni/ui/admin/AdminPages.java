package io.logres.seroni.ui.admin;

import gg.jte.Content;
import io.logres.seroni.admin.Admin;
import io.logres.seroni.admin.AdminRegistry;
import io.logres.seroni.admin.AdminSection;
import io.logres.seroni.context.Context;
import io.logres.seroni.http.Json;
import io.logres.seroni.http.Operation;
import io.logres.seroni.http.OperationCall;
import io.logres.seroni.http.OperationCalls;
import io.logres.seroni.http.OperationResult;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.Response;
import io.logres.seroni.http.RouteOptions;
import io.logres.seroni.http.Routes;
import io.logres.seroni.ui.UiAssets;
import io.logres.seroni.ui.Views;
import io.logres.seroni.ui.i18n.Messages;
import io.logres.seroni.ui.kit.Markup;
import io.logres.seroni.ui.kit.Props;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.function.UnaryOperator;
import org.jspecify.annotations.Nullable;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.JavaType;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.json.JsonMapper;

/**
 * The admin area of a server-rendered service (contract admin-ui): the shell and the pages of the
 * framework's admin sections (about, config, event types, roles, users, activity, platform config),
 * rendered with the kit and Datastar over the sections' typed operations. Each page calls its
 * section's operations in process ({@link OperationCalls}) with the request's {@link Context}, so
 * the operations keep every rule (their permission check, the platform modules' confinement, their
 * error mapping); the pages add no second path to the data and do not depend on the platform modules.
 *
 * <pre>{@code
 * AdminPages pages = AdminPages.builder(views, app.get(AdminRegistry.class)).backTo("/orders").build();
 * pages.routes(routes);
 * // an application's own section, in the same shell
 * routes.get("/admin/orders", r -> pages.page(r, "orders", "Orders", content), RouteOptions.requiresContext());
 * }</pre>
 *
 * <p>A page is mounted for each standard section the registry has. Every route requires a {@code
 * Context}; a page answers only a viewer who may use its section, an action is shown only with the
 * permission of the operation it calls, and an action's route checks that permission itself.
 */
public final class AdminPages {

  /** The admin area's path; every section's path is it or under it. */
  public static final String BASE = AdminSection.PATH_PREFIX;

  /** The standard section {@code about}. */
  public static final String ABOUT = "about";

  /** The standard section {@code config}. */
  public static final String CONFIG = "config";

  /** The standard section {@code event-types}. */
  public static final String EVENT_TYPES = "event-types";

  /** The standard section {@code roles}. */
  public static final String ROLES = "roles";

  /** The standard section {@code users}. */
  public static final String USERS = "users";

  /** The standard section {@code activity}. */
  public static final String ACTIVITY = "activity";

  /** The standard section {@code platform-config} (Java only). */
  public static final String PLATFORM_CONFIG = "platform-config";

  /** The rows of a list page unless {@link Builder#pageSize} says otherwise. */
  public static final int DEFAULT_PAGE_SIZE = 25;

  private static final int MAX_LIMIT = 200;

  /** An operation's answer kept in memory at most (a page of 200 events with payloads stays far below). */
  private static final long MAX_RESPONSE = 8L << 20;

  private static final List<String> STANDARD = List.of(ABOUT, CONFIG, EVENT_TYPES, ROLES, USERS, ACTIVITY, PLATFORM_CONFIG);

  private static final Map<String, String> ICONS =
      Map.of(
          ABOUT, "info",
          CONFIG, "settings",
          EVENT_TYPES, "zap",
          ROLES, "key-round",
          USERS, "users",
          ACTIVITY, "history",
          PLATFORM_CONFIG, "key-round");

  private static final Map<String, List<String>> REQUIRED =
      Map.of(
          ABOUT, List.of("getAdminAbout"),
          CONFIG, List.of("listAdminConfig"),
          EVENT_TYPES, List.of("listAdminEventTypes", "getAdminEventType"),
          ROLES, List.of("listAdminRoles", "getAdminRole"),
          USERS, List.of("listAdminUsers", "getAdminUser", "listAdminInvitations"),
          ACTIVITY, List.of("listAdminEvents", "getAdminEvent", "listAdminDispatchJobs", "getAdminDispatchJob"),
          PLATFORM_CONFIG, List.of("listAdminPlatformConfig"));

  /** The 5xx codes whose message is written to be shown (admin contract section 11 rule 3). */
  private static final Set<String> PLATFORM_CODES =
      Set.of("PLATFORM_ERROR", "PLATFORM_UNAVAILABLE", "PLATFORM_FORBIDDEN", "PLATFORM_NOT_CONFIGURED");

  /** The pages read answers leniently: an unknown field is ignored, an absent one is null. */
  private static final ObjectMapper WIRE =
      JsonMapper.builder()
          .disable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
          .disable(DeserializationFeature.FAIL_ON_NULL_FOR_PRIMITIVES)
          .build();

  private static final String OP_INVITE = "inviteAdminUser";
  private static final String OP_RESEND = "resendAdminInvitation";
  private static final String OP_REVOKE = "revokeAdminInvitation";
  private static final String OP_ROLES = "listAdminRoles";
  private static final String OP_CONFIG_SET = "setAdminPlatformConfig";
  private static final String OP_CONFIG_DELETE = "deleteAdminPlatformConfig";
  private static final String OP_CONFIG_REVEAL = "revealAdminPlatformConfig";

  /** The context's client when it has none (the platform's own principal). */
  private static final String NO_CLIENT = "_platform";

  private final Views views;
  private final List<AdminSection> sections;
  private final String back;
  private final int size;
  private final Set<String> served;
  private final Map<String, Operation<?, ?>> ops;

  private AdminPages(Builder b, Set<String> served, Map<String, Operation<?, ?>> ops) {
    this.views = b.views;
    this.sections = b.registry.sections();
    this.back = b.back;
    this.size = Math.max(1, Math.min(MAX_LIMIT, b.size));
    this.served = Set.copyOf(served);
    this.ops = Map.copyOf(ops);
  }

  /**
   * Starts a builder.
   *
   * @param views the views the pages answer with; its shell is the admin area's shell
   * @param registry the admin registry ({@code app.get(AdminRegistry.class)})
   * @return the builder
   */
  public static Builder builder(Views views, AdminRegistry registry) {
    return new Builder(views, registry);
  }

  /** Builds {@link AdminPages}. */
  public static final class Builder {
    private final Views views;
    private final AdminRegistry registry;
    private String back = "/";
    private int size = DEFAULT_PAGE_SIZE;
    private final Set<String> without = new LinkedHashSet<>();

    private Builder(Views views, AdminRegistry registry) {
      this.views = Objects.requireNonNull(views);
      this.registry = Objects.requireNonNull(registry);
    }

    /**
     * The link out of the admin area, "Back to the application" (default {@code /}).
     *
     * @param path a local path
     * @return this builder
     * @throws IllegalArgumentException when it is not a local path
     */
    public Builder backTo(String path) {
      this.back = Markup.localPath(path);
      return this;
    }

    /**
     * The rows of a list page (default 25; clamped to 1 to 200, as the operations clamp).
     *
     * @param rows the rows
     * @return this builder
     */
    public Builder pageSize(int rows) {
      this.size = rows;
      return this;
    }

    /**
     * Standard sections whose page the application serves itself: no route is mounted for them,
     * and the section stays in the navigation, so the application's page answers at the section's
     * path (render it with {@link #page}).
     *
     * @param ids standard section ids
     * @return this builder
     * @throws IllegalArgumentException for an id that is not a standard section
     */
    public Builder without(String... ids) {
      for (String id : ids) {
        if (!STANDARD.contains(id)) {
          throw new IllegalArgumentException("without(" + id + "): not a standard section (" + String.join(", ", STANDARD) + ")");
        }
        without.add(id);
      }
      return this;
    }

    /**
     * Builds the pages.
     *
     * @return the pages
     * @throws IllegalArgumentException when a standard section lacks an operation its page needs,
     *     or is not at its page's path (a section registered under a standard id must be the
     *     framework's)
     */
    public AdminPages build() {
      Map<String, Operation<?, ?>> ops = new HashMap<>();
      for (AdminSection s : registry.sections()) {
        for (Operation<?, ?> op : s.operations()) {
          String id = op.id();
          if (id != null) {
            ops.put(id, op);
          }
        }
      }
      List<String> problems = new ArrayList<>();
      Set<String> served = new LinkedHashSet<>();
      for (AdminSection s : registry.sections()) {
        List<String> needs = REQUIRED.get(s.id());
        if (needs == null || without.contains(s.id())) {
          continue;
        }
        if (!s.path().equals(AdminViews.sectionPath(s.id()))) {
          problems.add("section '" + s.id() + "' has the path " + s.path() + ", but its page is at " + AdminViews.sectionPath(s.id()));
        }
        for (String need : needs) {
          if (s.operations().stream().noneMatch(op -> need.equals(op.id()))) {
            problems.add("section '" + s.id() + "' does not serve " + need);
          }
        }
        served.add(s.id());
      }
      if (!problems.isEmpty()) {
        throw new IllegalArgumentException("admin pages: " + String.join("; ", problems));
      }
      return new AdminPages(this, served, ops);
    }
  }

  /**
   * Binds the pages' routes, each requiring a context: {@code GET /admin} and the routes of every
   * standard section the registry has (contract section 5). Bind them in the routes that also serve
   * the admin operations: the pages call them in process.
   *
   * @param routes the application's routes
   */
  public void routes(Routes routes) {
    Routes mine = routes.forModule(UiAssets.ID);
    RouteOptions page = RouteOptions.requiresContext();
    RouteOptions form = RouteOptions.requiresContext().acceptingForms();
    mine.get(BASE, this::index, page);
    get(mine, ABOUT, "/about", this::about);
    get(mine, CONFIG, "/config", this::config);
    get(mine, EVENT_TYPES, "/event-types", this::eventTypes);
    get(mine, EVENT_TYPES, "/event-types/{id}", this::eventType);
    get(mine, ROLES, "/roles", this::roles);
    get(mine, ROLES, "/roles/{name}", this::role);
    get(mine, USERS, "/users", this::users);
    get(mine, USERS, "/users/{id}", this::user);
    if (served.contains(USERS)) {
      mine.post(BASE + "/users", gate(USERS, this::invite), form);
      mine.post(BASE + "/users/{id}/resend", gate(USERS, this::resend), form);
      mine.post(BASE + "/users/{id}/revoke", gate(USERS, this::revoke), form);
    }
    get(mine, ACTIVITY, "/activity", this::activity);
    get(mine, ACTIVITY, "/activity/events/{id}", this::event);
    get(mine, ACTIVITY, "/activity/jobs/{id}", this::job);
    get(mine, PLATFORM_CONFIG, "/platform-config", this::platformConfig);
    if (served.contains(PLATFORM_CONFIG)) {
      mine.post(BASE + "/platform-config", gate(PLATFORM_CONFIG, this::setConfig), form);
      mine.post(BASE + "/platform-config/delete", gate(PLATFORM_CONFIG, this::deleteConfig), form);
      mine.post(BASE + "/platform-config/reveal", gate(PLATFORM_CONFIG, this::revealConfig), form);
    }
  }

  private void get(Routes routes, String id, String path, PageHandler h) {
    if (served.contains(id)) {
      routes.get(BASE + path, gate(id, h), RouteOptions.requiresContext());
    }
  }

  /**
   * Whether a page of this class answers for the section.
   *
   * @param id a section id
   * @return true when its routes are mounted
   */
  public boolean serves(String id) {
    return served.contains(id);
  }

  /**
   * Renders a page of one of the application's own admin sections in the admin shell, with the
   * breadcrumbs "Admin" and the section. The viewer must be able to use the section (its permission,
   * and a platform operator for an operators-only section); anyone else gets the refusal ({@code
   * 403}).
   *
   * @param request the request, on a route that requires a context
   * @param sectionId the section's id
   * @param title the page title
   * @param content the page's content
   * @return the response
   */
  public Response page(Request request, String sectionId, String title, Content content) {
    Context cx = request.context();
    AdminSection s = visible(cx, sectionId);
    if (s == null) {
      return refuse(request, cx);
    }
    Viewer v = new Viewer(cx, views.messages(request), s);
    return render(request, v, title, List.of(), content, 200, List.of());
  }

  /**
   * The admin area's navigation for the request (contract section 4): a group with each section the
   * viewer may use, in registration order, the one the request is in marked current, and a last
   * group with the link back to the application.
   *
   * @param request the request, on a route that requires a context
   * @return the groups
   */
  public List<Props.NavGroup> navigation(Request request) {
    Messages m = views.messages(request);
    String path = request.path();
    List<Props.NavItem> items = new ArrayList<>();
    for (AdminSection s : Admin.visibleTo(sections, request.context())) {
      boolean current = path.equals(s.path()) || path.startsWith(s.path() + "/");
      items.add(new Props.NavItem(title(m, s), s.path(), icon(s), current));
    }
    return List.of(
        new Props.NavGroup(m.t("admin.title"), null, "settings", items),
        new Props.NavGroup(null, List.of(new Props.NavItem(m.t("admin.back"), back, "arrow-left", false))));
  }

  // ---- the gate and the shell ----------------------------------------------------------------------

  @FunctionalInterface
  private interface PageHandler {
    Response handle(Request request, Viewer viewer) throws Exception;
  }

  /** One request on a section's route: the caller, the request's messages, the section. */
  private record Viewer(Context cx, Messages messages, AdminSection section) {
    AdminViews ui() {
      return new AdminViews(messages);
    }

    String t(String key) {
      return messages.t(key);
    }
  }

  private io.logres.seroni.http.Handler gate(String id, PageHandler h) {
    return request -> {
      Context cx = request.context();
      AdminSection s = visible(cx, id);
      if (s == null) {
        return refuse(request, cx);
      }
      return h.handle(request, new Viewer(cx, views.messages(request), s));
    };
  }

  private @Nullable AdminSection visible(Context cx, String id) {
    for (AdminSection s : Admin.visibleTo(sections, cx)) {
      if (s.id().equals(id)) {
        return s;
      }
    }
    return null;
  }

  /** Whether the viewer holds the permission of an operation (an action's control, and its route). */
  private boolean can(Context cx, String opId) {
    Operation<?, ?> op = ops.get(opId);
    if (op == null) {
      return false;
    }
    if (op.operatorsOnly() && !cx.isPlatformOperator()) {
      return false;
    }
    String permission = op.permission();
    return permission != null && cx.hasPermission(permission);
  }

  private Response index(Request request) {
    Context cx = request.context();
    List<AdminSection> visible = Admin.visibleTo(sections, cx);
    if (visible.isEmpty()) {
      return refuse(request, cx);
    }
    String target = visible.get(0).path();
    for (AdminSection s : visible) {
      if (s.id().equals(ABOUT)) {
        target = s.path();
        break;
      }
    }
    return views.seeOther(request, target, null);
  }

  private Response refuse(Request request, Context cx) {
    Messages m = views.messages(request);
    if (Views.isDatastar(request)) {
      return views.stream(request, p -> p.flash("error", m.t("admin.refused.title"), m.t("admin.refused.detail")));
    }
    return views.page(request, 403, m.t("admin.refused.title"), new AdminViews(m).refusedPage(), List.of(), List.of(), shellEdit(request));
  }

  private UnaryOperator<Props.AppShell> shellEdit(Request request) {
    List<Props.NavGroup> nav = navigation(request);
    return s ->
        new Props.AppShell(
            s.logoHref(),
            nav,
            s.navOpen(),
            s.navScroll(),
            s.user(),
            s.version(),
            s.profileHref(),
            s.resetPasswordHref(),
            s.signOutAction(),
            s.signOutAttrs(),
            s.theme(),
            s.brand());
  }

  private List<Props.Crumb> crumbs(Viewer v, List<Props.Crumb> extra) {
    List<Props.Crumb> out = new ArrayList<>();
    out.add(new Props.Crumb(v.t("admin.title"), BASE));
    String sectionTitle = title(v.messages(), v.section());
    if (extra.isEmpty()) {
      out.add(new Props.Crumb(sectionTitle, null));
      return out;
    }
    out.add(new Props.Crumb(sectionTitle, v.section().path()));
    for (int i = 0; i < extra.size(); i++) {
      Props.Crumb c = extra.get(i);
      out.add(i == extra.size() - 1 ? new Props.Crumb(c.label(), null) : c);
    }
    return out;
  }

  private Response render(Request request, Viewer v, String title, List<Props.Crumb> extra, Content content, int status, List<Props.FlashMessage> flashes) {
    return views.page(request, status, title, AdminViews.adminPage(crumbs(v, extra), content), flashes, List.of(), shellEdit(request));
  }

  /** A list page: the document, or for Datastar the page's patch and the address bar set to the list's own address. */
  private Response list(Request request, Viewer v, String title, Content content, List<Props.FlashMessage> flashes) {
    if (!Views.isDatastar(request)) {
      return render(request, v, title, List.of(), content, 200, flashes);
    }
    Content page = AdminViews.adminPage(crumbs(v, List.of()), content);
    String uri = cleanUri(request);
    return views.stream(
        request,
        p -> {
          p.page(page);
          p.replaceURL(uri);
        });
  }

  /** The request's path and query without Datastar's own parameter. */
  private static String cleanUri(Request request) {
    String raw = request.rawQuery();
    if (raw == null || raw.isEmpty()) {
      return request.path();
    }
    List<String> kept = new ArrayList<>();
    for (String part : raw.split("&")) {
      if (!part.isEmpty() && !part.equals("datastar") && !part.startsWith("datastar=")) {
        kept.add(part);
      }
    }
    return kept.isEmpty() ? request.path() : request.path() + "?" + String.join("&", kept);
  }

  /** A record's route: for Datastar the drawer's content patched into the page's drawer (or an error flash), else the record as a page of its own. */
  private Response record(
      Request request, Viewer v, String id, String title, @Nullable Failure f, Content drawer, Content page, List<Props.FlashMessage> flashes) {
    if (Views.isDatastar(request)) {
      return views.stream(
          request,
          p -> {
            if (f != null) {
              p.signals(Map.of(AdminViews.DRAWER_SIGNAL, ""));
              p.flash("error", v.t("admin.failure.title"), f.message());
              return;
            }
            p.signals(Map.of(AdminViews.DRAWER_SIGNAL, id));
            p.inner("#" + AdminViews.DRAWER_ID, drawer);
          });
    }
    Content shown = f == null ? page : v.ui().failureAlert(f);
    return render(request, v, title, List.of(new Props.Crumb(title, null)), shown, f == null ? 200 : f.status(), flashes);
  }

  private String title(Messages m, AdminSection s) {
    return STANDARD.contains(s.id()) ? m.t("admin.section." + s.id() + ".title") : s.title();
  }

  private String icon(AdminSection s) {
    String standard = ICONS.get(s.id());
    if (standard != null) {
      return standard;
    }
    String registered = s.icon();
    String name = registered == null ? "" : registered.startsWith("i-lucide-") ? registered.substring("i-lucide-".length()) : registered;
    return !name.isEmpty() && views.assets().hasIcon(name) ? name : "layout-grid";
  }

  // ---- calling the operations ----------------------------------------------------------------------

  /** An operation's answer: the value for a 2xx, else the failure as the page shows it. */
  private record Decoded<T>(@Nullable T value, @Nullable Failure failure) {}

  private OperationResult call(Request request, String opId, Map<String, String> path, Map<String, List<String>> query, @Nullable Object body) {
    Operation<?, ?> op = ops.get(opId);
    if (op == null) {
      throw new IllegalStateException("admin pages: the admin registry has no operation " + opId);
    }
    byte[] bytes = body == null ? new byte[0] : Json.operationMapper().writeValueAsBytes(body);
    try {
      return OperationCalls.call(request, op, new OperationCall(path, query, bytes, MAX_RESPONSE));
    } catch (IllegalStateException e) {
      throw new IllegalStateException(
          "admin pages: the operation " + opId + " is not served here: bind its module's routes in the routes of the admin pages", e);
    }
  }

  private static <T> Decoded<T> decode(Messages m, OperationResult res, Class<T> type) {
    return decode(m, res, WIRE.constructType(type));
  }

  private static <T> Decoded<AdminWire.Page<T>> page(Messages m, OperationResult res, Class<T> item) {
    return decode(m, res, WIRE.getTypeFactory().constructParametricType(AdminWire.Page.class, item));
  }

  private static <T> Decoded<T> decode(Messages m, OperationResult res, JavaType type) {
    if (res.status() >= 200 && res.status() < 300 && !res.tooLarge()) {
      if (res.body().length == 0) {
        return new Decoded<>(null, null);
      }
      try {
        T value = WIRE.readValue(res.body(), type);
        return new Decoded<>(value, null);
      } catch (JacksonException e) {
        // an answer the pages cannot read: shown as a failure
      }
    }
    return new Decoded<>(null, failureOf(m, res));
  }

  private static Failure failureOf(Messages m, OperationResult res) {
    AdminWire.Envelope env = null;
    try {
      env = res.body().length == 0 ? null : WIRE.readValue(res.body(), AdminWire.Envelope.class);
    } catch (JacksonException e) {
      // not an envelope
    }
    String code = env == null || env.error() == null ? "" : env.error();
    String message = env == null || env.message() == null ? "" : env.message();
    Map<String, String> details = env == null || env.details() == null ? Map.of() : env.details();
    int status = res.status();
    boolean shown = (status >= 400 && status < 500) || PLATFORM_CODES.contains(code);
    if (!shown || message.isEmpty()) {
      return new Failure(Math.max(status, 500), code, m.t("admin.failure.generic"), Map.of());
    }
    return new Failure(status, code, message, details);
  }

  private Map<String, List<String>> operationQuery(ListQuery q, String... names) {
    Map<String, List<String>> out = new LinkedHashMap<>();
    out.put("limit", List.of(Integer.toString(size)));
    if (!q.after().isEmpty()) {
      out.put("after", List.of(q.after()));
    }
    for (String n : names) {
      String v = q.get(n);
      if (!v.isEmpty()) {
        out.put(n, List.of(v));
      }
    }
    return out;
  }

  // ---- about and config --------------------------------------------------------------------------

  private Response about(Request request, Viewer v) {
    Decoded<AdminWire.About> d = decode(v.messages(), call(request, "getAdminAbout", Map.of(), Map.of(), null), AdminWire.About.class);
    return render(request, v, v.t("admin.section.about.title"), List.of(), v.ui().aboutPage(d.value(), d.failure()), 200, List.of());
  }

  private Response config(Request request, Viewer v) {
    ListQuery q = ListQuery.read(request, v.section().path(), "state", "q");
    if (!List.of("SET", "DEFAULT", "UNSET").contains(q.get("state"))) {
      q = q.without("state");
    }
    Map<String, List<String>> query = new LinkedHashMap<>();
    for (String n : List.of("state", "q")) {
      if (!q.get(n).isEmpty()) {
        query.put(n, List.of(q.get(n)));
      }
    }
    Decoded<AdminWire.ConfigReport> d = decode(v.messages(), call(request, "listAdminConfig", Map.of(), query, null), AdminWire.ConfigReport.class);
    return list(request, v, v.t("admin.section.config.title"), v.ui().configPage(q, d.value(), d.failure()), List.of());
  }

  // ---- event types and roles ---------------------------------------------------------------------

  private Response eventTypes(Request request, Viewer v) {
    ListQuery q = ListQuery.read(request, v.section().path(), "status", "q");
    if (!List.of("CURRENT", "ARCHIVED").contains(q.get("status"))) {
      q = q.without("status");
    }
    Decoded<AdminWire.Page<AdminWire.EventType>> d =
        page(v.messages(), call(request, "listAdminEventTypes", Map.of(), operationQuery(q, "status", "q"), null), AdminWire.EventType.class);
    return list(request, v, v.t("admin.section.event-types.title"), v.ui().eventTypesPage(q, d.value(), d.failure()), List.of());
  }

  private Response eventType(Request request, Viewer v) {
    String id = request.pathParam("id");
    Decoded<AdminWire.EventTypeDetail> d =
        decode(v.messages(), call(request, "getAdminEventType", Map.of("id", id), Map.of(), null), AdminWire.EventTypeDetail.class);
    AdminWire.EventTypeDetail detail = d.value() != null ? d.value() : new AdminWire.EventTypeDetail(null, null);
    String title = d.failure() != null ? v.t("admin.event_types.drawer") : AdminWire.str(AdminViews.eventType(detail).code());
    AdminViews ui = v.ui();
    return record(request, v, id, title, d.failure(), ui.eventTypeDrawer(detail), ui.eventTypeRecord(detail), List.of());
  }

  private Response roles(Request request, Viewer v) {
    ListQuery q = ListQuery.read(request, v.section().path(), "q");
    Decoded<AdminWire.Page<AdminWire.Role>> d = page(v.messages(), call(request, OP_ROLES, Map.of(), operationQuery(q, "q"), null), AdminWire.Role.class);
    return list(request, v, v.t("admin.section.roles.title"), v.ui().rolesPage(q, d.value(), d.failure()), List.of());
  }

  private Response role(Request request, Viewer v) {
    String name = request.pathParam("name");
    Decoded<AdminWire.RoleDetail> d = decode(v.messages(), call(request, "getAdminRole", Map.of("name", name), Map.of(), null), AdminWire.RoleDetail.class);
    AdminWire.RoleDetail detail = d.value() != null ? d.value() : new AdminWire.RoleDetail(null, null);
    String title = d.failure() != null ? v.t("admin.roles.drawer") : AdminWire.str(AdminViews.role(detail).name());
    AdminViews ui = v.ui();
    return record(request, v, name, title, d.failure(), ui.roleDrawer(detail), ui.roleRecord(detail), List.of());
  }

  // ---- users -------------------------------------------------------------------------------------

  private Response users(Request request, Viewer v) {
    AdminViews.UsersModel m = usersModel(request, v, ListQuery.read(request, v.section().path(), "show", "q"), null);
    return list(request, v, v.t("admin.section.users.title"), v.ui().usersPage(m), doneFlash(v, request.query("done")));
  }

  private AdminViews.UsersModel usersModel(Request request, Viewer v, ListQuery query, AdminViews.@Nullable InviteForm form) {
    ListQuery q = List.of("PENDING", "EXPIRED", "INACTIVE").contains(query.get("show")) ? query : query.without("show");
    boolean canInvite = can(v.cx(), OP_INVITE);
    List<AdminViews.UserRow> rows = new ArrayList<>();
    String next;
    Failure failure;
    String show = q.get("show");
    if (show.equals("PENDING") || show.equals("EXPIRED")) {
      Map<String, List<String>> opQuery = operationQuery(q);
      opQuery.put("status", List.of(show));
      Decoded<AdminWire.Page<AdminWire.Invitation>> d = page(v.messages(), call(request, "listAdminInvitations", Map.of(), opQuery, null), AdminWire.Invitation.class);
      // the platform does not search invitations: the page that came back is filtered here
      String needle = q.get("q").toLowerCase(Locale.ROOT);
      AdminWire.Page<AdminWire.Invitation> p = d.value();
      for (AdminWire.Invitation i : p == null ? List.<AdminWire.Invitation>of() : AdminWire.list(p.items())) {
        String hay = (AdminWire.str(i.name()) + " " + AdminWire.str(i.email())).toLowerCase(Locale.ROOT);
        if (needle.isEmpty() || hay.contains(needle)) {
          rows.add(new AdminViews.UserRow(AdminWire.str(i.userId()), AdminWire.str(i.name()), AdminWire.str(i.email()), AdminWire.list(i.roles()), i.status(), false));
        }
      }
      next = p == null ? null : p.nextCursor();
      failure = d.failure();
    } else {
      Map<String, List<String>> opQuery = operationQuery(q, "q");
      if (show.equals("INACTIVE")) {
        opQuery.put("active", List.of("false"));
      }
      Decoded<AdminWire.Page<AdminWire.User>> d = page(v.messages(), call(request, "listAdminUsers", Map.of(), opQuery, null), AdminWire.User.class);
      AdminWire.Page<AdminWire.User> p = d.value();
      for (AdminWire.User u : p == null ? List.<AdminWire.User>of() : AdminWire.list(p.items())) {
        rows.add(
            new AdminViews.UserRow(AdminWire.str(u.id()), AdminWire.str(u.name()), AdminWire.str(u.email()), AdminWire.list(u.roles()), u.invitation(), !u.active()));
      }
      next = p == null ? null : p.nextCursor();
      failure = d.failure();
    }
    AdminViews.InviteForm invite = form;
    if (invite == null) {
      invite = AdminViews.InviteForm.empty(canInvite ? roleChoices(request, v) : List.of());
    }
    return new AdminViews.UsersModel(q, rows, next, failure, canInvite, invite, null, null);
  }

  /** The application's roles for the invite form, when the viewer may read them; else none, and the form takes the names as text. */
  private List<AdminWire.Role> roleChoices(Request request, Viewer v) {
    if (!can(v.cx(), OP_ROLES)) {
      return List.of();
    }
    Decoded<AdminWire.Page<AdminWire.Role>> d = page(v.messages(), call(request, OP_ROLES, Map.of(), Map.of("limit", List.of("200")), null), AdminWire.Role.class);
    AdminWire.Page<AdminWire.Role> p = d.value();
    return d.failure() != null || p == null ? List.of() : AdminWire.list(p.items());
  }

  /** The message a finished action's redirect names (a fixed key, never text). */
  private static List<Props.FlashMessage> doneFlash(Viewer v, @Nullable String done) {
    if (done == null || !List.of("invited", "resent", "revoked").contains(done)) {
      return List.of();
    }
    return List.of(new Props.FlashMessage("success", v.t("admin.users.done." + done), null, false, null));
  }

  private Response user(Request request, Viewer v) {
    String id = request.pathParam("id");
    Decoded<AdminWire.User> d = loadUser(request, v, id);
    AdminWire.User u = AdminViews.orEmpty(d.value());
    String title = d.failure() != null ? v.t("admin.users.drawer") : AdminWire.str(u.name());
    AdminViews.UserActions acts = userActions(v);
    AdminViews ui = v.ui();
    return record(request, v, id, title, d.failure(), ui.userDrawer(u, acts), ui.userRecord(u, acts), doneFlash(v, request.query("done")));
  }

  private Decoded<AdminWire.User> loadUser(Request request, Viewer v, String id) {
    return decode(v.messages(), call(request, "getAdminUser", Map.of("id", id), Map.of(), null), AdminWire.User.class);
  }

  private AdminViews.UserActions userActions(Viewer v) {
    return new AdminViews.UserActions(can(v.cx(), OP_RESEND), can(v.cx(), OP_REVOKE));
  }

  private Response invite(Request request, Viewer v) {
    if (!can(v.cx(), OP_INVITE)) {
      return refuse(request, v.cx());
    }
    Map<String, List<String>> form = form(request);
    List<String> roles = new ArrayList<>();
    for (String value : form.getOrDefault("roles", List.of())) {
      for (String part : value.split(",")) {
        String r = part.strip();
        if (!r.isEmpty() && !roles.contains(r)) {
          roles.add(r);
        }
      }
    }
    String email = first(form, "email");
    String name = first(form, "name");
    String clientId = first(form, "clientId");
    boolean asLink = !first(form, "link").isEmpty();
    Decoded<AdminWire.InviteResult> d =
        decode(
            v.messages(),
            call(request, OP_INVITE, Map.of(), Map.of(), new AdminWire.InviteBody(email, name, clientId, roles, !asLink, asLink)),
            AdminWire.InviteResult.class);
    Failure f = d.failure();
    if (f != null) {
      AdminViews.InviteForm again =
          new AdminViews.InviteForm(true, email, name, clientId, roles, asLink, roleChoices(request, v), f.details(), f.details().isEmpty() ? f.message() : null);
      if (Views.isDatastar(request)) {
        Content dialog = v.ui().inviteDialog(again);
        return views.stream(request, p -> p.outer(dialog));
      }
      AdminViews.UsersModel m = usersModel(request, v, ListQuery.empty(v.section().path()), again);
      int status = f.status() >= 500 || f.status() == 403 || f.status() == 404 ? f.status() : 422;
      return render(request, v, v.t("admin.section.users.title"), List.of(), v.ui().usersPage(m), status, List.of());
    }
    AdminWire.InviteResult done = d.value();
    String link = done == null ? null : done.inviteLink();
    boolean hasLink = link != null && !link.isEmpty();
    if (!Views.isDatastar(request)) {
      if (!hasLink) {
        return views.seeOther(request, v.section().path() + "?done=invited", null);
      }
      AdminViews.UsersModel base = usersModel(request, v, ListQuery.empty(v.section().path()), null);
      AdminViews.UsersModel m =
          new AdminViews.UsersModel(base.query(), base.rows(), base.next(), base.failure(), base.canInvite(), base.invite(), link, name);
      return noStore(render(request, v, v.t("admin.section.users.title"), List.of(), v.ui().usersPage(m), 200, List.of()));
    }
    AdminViews.UsersModel m = usersModel(request, v, ListQuery.empty(v.section().path()), null);
    AdminViews ui = v.ui();
    Content listRegion = ui.usersList(m);
    Content cleared = ui.inviteDialog(AdminViews.InviteForm.empty(m.invite().choices()));
    Content linkDialog = hasLink ? ui.linkDialog(Objects.requireNonNull(link), name, null) : Html.EMPTY;
    Response answer =
        views.stream(
            request,
            p -> {
              p.outer(listRegion);
              p.replace("#" + AdminViews.INVITE_DIALOG_ID, cleared);
              if (hasLink) {
                p.inner("#" + AdminViews.DIALOGS_ID, linkDialog);
                p.flash("success", v.t("admin.users.done.link"), null);
              } else {
                p.flash("success", v.t("admin.users.done.invited"), email);
              }
            });
    return hasLink ? noStore(answer) : answer;
  }

  private Response resend(Request request, Viewer v) {
    if (!can(v.cx(), OP_RESEND)) {
      return refuse(request, v.cx());
    }
    String id = request.pathParam("id");
    boolean asLink = "true".equals(first(form(request), "link"));
    Decoded<AdminWire.ResendResult> d =
        decode(v.messages(), call(request, OP_RESEND, Map.of("id", id), Map.of(), new AdminWire.ResendBody(asLink)), AdminWire.ResendResult.class);
    AdminWire.ResendResult done = d.value();
    String link = done == null ? null : done.inviteLink();
    Response answer = afterUserAction(request, v, id, d.failure(), "resent", link, done == null ? null : done.expiresAt());
    return link != null && !link.isEmpty() ? noStore(answer) : answer;
  }

  private Response revoke(Request request, Viewer v) {
    if (!can(v.cx(), OP_REVOKE)) {
      return refuse(request, v.cx());
    }
    String id = request.pathParam("id");
    Decoded<Object> d = decode(v.messages(), call(request, OP_REVOKE, Map.of("id", id), Map.of(), null), Object.class);
    return afterUserAction(request, v, id, d.failure(), "revoked", null, null);
  }

  /** A resend or a revoke done: the failure, or the user again with a message and, for a new link, the dialog that shows it once. */
  private Response afterUserAction(
      Request request, Viewer v, String id, @Nullable Failure f, String done, @Nullable String link, @Nullable String expires) {
    if (f != null) {
      if (Views.isDatastar(request)) {
        return views.stream(request, p -> p.flash("error", v.t("admin.failure.title"), f.message()));
      }
      return render(request, v, v.t("admin.users.drawer"), List.of(new Props.Crumb(id, null)), v.ui().failureAlert(f), f.status(), List.of());
    }
    Decoded<AdminWire.User> loaded = loadUser(request, v, id);
    AdminWire.User u = AdminViews.orEmpty(loaded.value());
    AdminViews.UserActions acts = userActions(v);
    AdminViews ui = v.ui();
    boolean hasLink = link != null && !link.isEmpty();
    if (!Views.isDatastar(request)) {
      if (!hasLink) {
        return views.seeOther(request, AdminViews.recordHref(v.section().path(), id) + "?done=" + done, null);
      }
      Content page = loaded.failure() != null ? ui.failureAlert(loaded.failure()) : ui.userRecord(u, acts);
      Content shown = Html.seq(page, ui.linkDialog(Objects.requireNonNull(link), AdminWire.str(u.name()), expires));
      return render(request, v, AdminWire.str(u.name()), List.of(new Props.Crumb(AdminWire.str(u.name()), null)), shown, 200, List.of());
    }
    Content drawer = ui.userDrawer(u, acts);
    Content linkDialog = hasLink ? ui.linkDialog(Objects.requireNonNull(link), AdminWire.str(u.name()), expires) : Html.EMPTY;
    boolean reload = loaded.failure() == null;
    return views.stream(
        request,
        p -> {
          if (reload) {
            p.inner("#" + AdminViews.DRAWER_ID, drawer);
          }
          if (hasLink) {
            p.inner("#" + AdminViews.DIALOGS_ID, linkDialog);
            p.flash("success", v.t("admin.users.done.link"), null);
          } else {
            p.flash("success", v.t("admin.users.done." + done), u.email());
          }
        });
  }

  // ---- activity ----------------------------------------------------------------------------------

  /** The since filter, a datetime-local value read as UTC, as RFC 3339; null when it is not a time. */
  static @Nullable String sinceParam(String value) {
    for (String pattern : List.of("yyyy-MM-dd'T'HH:mm", "yyyy-MM-dd'T'HH:mm:ss")) {
      try {
        return LocalDateTime.parse(value, DateTimeFormatter.ofPattern(pattern, Locale.ROOT)).atOffset(ZoneOffset.UTC).format(DateTimeFormatter.ISO_OFFSET_DATE_TIME);
      } catch (DateTimeParseException e) {
        // the next form
      }
    }
    try {
      return OffsetDateTime.parse(value).withOffsetSameInstant(ZoneOffset.UTC).format(DateTimeFormatter.ISO_OFFSET_DATE_TIME);
    } catch (DateTimeParseException e) {
      return null;
    }
  }

  private static boolean upperWord(String s) {
    return !s.isEmpty() && s.chars().allMatch(c -> (c >= 'A' && c <= 'Z') || c == '_');
  }

  private Response activity(Request request, Viewer v) {
    boolean jobs = "jobs".equals(request.query("view"));
    ListQuery q =
        jobs
            ? ListQuery.read(request, v.section().path(), "view", "status", "code", "since")
            : ListQuery.read(request, v.section().path(), "type", "correlationId", "since");
    if (!q.get("status").isEmpty() && !upperWord(q.get("status"))) {
      q = q.without("status");
    }
    String since = null;
    if (!q.get("since").isEmpty()) {
      since = sinceParam(q.get("since"));
      if (since == null) {
        q = q.without("since");
      }
    }
    Map<String, List<String>> query = operationQuery(q, "status", "code", "type", "correlationId");
    if (since != null) {
      query.put("since", List.of(since));
    }
    if (jobs) {
      Decoded<AdminWire.Page<AdminWire.DispatchJob>> d = page(v.messages(), call(request, "listAdminDispatchJobs", Map.of(), query, null), AdminWire.DispatchJob.class);
      return list(request, v, v.t("admin.section.activity.title"), v.ui().jobsPage(q, d.value(), d.failure()), List.of());
    }
    Decoded<AdminWire.Page<AdminWire.Event>> d = page(v.messages(), call(request, "listAdminEvents", Map.of(), query, null), AdminWire.Event.class);
    return list(request, v, v.t("admin.section.activity.title"), v.ui().eventsPage(q, d.value(), d.failure()), List.of());
  }

  private Response event(Request request, Viewer v) {
    String id = request.pathParam("id");
    Decoded<AdminWire.EventDetail> d = decode(v.messages(), call(request, "getAdminEvent", Map.of("id", id), Map.of(), null), AdminWire.EventDetail.class);
    AdminWire.EventDetail detail = d.value() != null ? d.value() : new AdminWire.EventDetail(null, null, false, null, null, null);
    String title = d.failure() != null ? v.t("admin.activity.event") : AdminWire.str(AdminViews.event(detail).type());
    AdminViews ui = v.ui();
    return record(request, v, id, title, d.failure(), ui.eventDrawer(detail), ui.eventRecord(detail), List.of());
  }

  private Response job(Request request, Viewer v) {
    String id = request.pathParam("id");
    Decoded<AdminWire.DispatchJobDetail> d =
        decode(v.messages(), call(request, "getAdminDispatchJob", Map.of("id", id), Map.of(), null), AdminWire.DispatchJobDetail.class);
    AdminWire.DispatchJobDetail detail = d.value() != null ? d.value() : new AdminWire.DispatchJobDetail(null, null, null, null, null, null, null);
    String title = d.failure() != null ? v.t("admin.activity.job") : AdminWire.str(AdminViews.job(detail).code());
    AdminViews ui = v.ui();
    return record(request, v, id, title, d.failure(), ui.jobDrawer(detail), ui.jobRecord(detail), List.of());
  }

  // ---- platform config (Java only) -----------------------------------------------------------------

  /** {@code {app}:admin:platform-config:all-clients}: the application's code is the section permission's first segment. */
  private static String allClients(AdminSection s) {
    String permission = s.permission();
    return permission.substring(0, permission.indexOf(':')) + ":admin:platform-config:all-clients";
  }

  private static @Nullable String ownClient(Context cx) {
    String own = cx.client().value();
    return NO_CLIENT.equals(own) ? null : own;
  }

  private AdminViews.PlatformConfigModel configModel(Request request, Viewer v, ListQuery q, AdminViews.@Nullable ConfigForm form) {
    Map<String, List<String>> query = new LinkedHashMap<>();
    for (String n : List.of("section", "clientId")) {
      if (!q.get(n).isEmpty()) {
        query.put(n, List.of(q.get(n)));
      }
    }
    Decoded<AdminWire.ConfigList> d = decode(v.messages(), call(request, "listAdminPlatformConfig", Map.of(), query, null), AdminWire.ConfigList.class);
    boolean any = v.cx().hasPermission(allClients(v.section()));
    String own = ownClient(v.cx());
    AdminViews.ConfigForm f = form != null ? form : new AdminViews.ConfigForm(false, "", "", "", false, "", any, own, Map.of(), null);
    AdminWire.ConfigList items = d.value();
    return new AdminViews.PlatformConfigModel(
        q,
        items == null ? List.of() : AdminWire.list(items.items()),
        d.failure(),
        can(v.cx(), OP_CONFIG_SET),
        can(v.cx(), OP_CONFIG_REVEAL),
        any,
        own,
        f);
  }

  private Response platformConfig(Request request, Viewer v) {
    ListQuery q = ListQuery.read(request, v.section().path(), "section", "clientId");
    AdminViews.PlatformConfigModel m = editing(request, v, configModel(request, v, q, null));
    return list(request, v, v.t("admin.section.platform-config.title"), v.ui().platformConfigPage(m), configFlash(v, request.query("done")));
  }

  /** A row's edit ({@code ?edit=section&editProperty=property&editClient=client}): the form open, filled from the row. */
  private AdminViews.PlatformConfigModel editing(Request request, Viewer v, AdminViews.PlatformConfigModel m) {
    String section = request.query("edit");
    String property = request.query("editProperty");
    if (section == null || property == null || !m.canManage()) {
      return m;
    }
    String client = request.query("editClient");
    for (AdminWire.ConfigItem item : m.items()) {
      if (section.equals(item.section()) && property.equals(item.property()) && Objects.equals(client, item.clientId())) {
        AdminViews.ConfigForm form =
            new AdminViews.ConfigForm(
                true,
                section,
                property,
                client == null ? "" : client,
                "SECRET".equals(item.valueType()),
                AdminWire.str(item.description()),
                m.anyClient(),
                m.ownClient(),
                Map.of(),
                null);
        return new AdminViews.PlatformConfigModel(m.query(), m.items(), m.failure(), m.canManage(), m.canReveal(), m.anyClient(), m.ownClient(), form);
      }
    }
    return m;
  }

  private static List<Props.FlashMessage> configFlash(Viewer v, @Nullable String done) {
    if (done == null || !List.of("saved", "deleted").contains(done)) {
      return List.of();
    }
    return List.of(new Props.FlashMessage("success", v.t("admin.platform_config.done." + done), null, false, null));
  }

  /** The client a form named: the free field with {@code all-clients}, else empty (global) or the context's own. */
  private static Map<String, List<String>> clientQuery(@Nullable String client) {
    return client == null || client.isEmpty() ? Map.of() : Map.of("clientId", List.of(client));
  }

  private Response setConfig(Request request, Viewer v) {
    if (!can(v.cx(), OP_CONFIG_SET)) {
      return refuse(request, v.cx());
    }
    Map<String, List<String>> form = form(request);
    String section = first(form, "section");
    String property = first(form, "property");
    String client = first(form, "client");
    boolean secret = !first(form, "secret").isEmpty();
    String value = first(form, "value");
    String description = first(form, "description");
    boolean any = v.cx().hasPermission(allClients(v.section()));
    String own = ownClient(v.cx());
    Map<String, String> errors = new LinkedHashMap<>();
    if (secret && value.equals("***")) {
      errors.put("value", v.t("admin.platform_config.value.mask"));
    }
    if (!any && !client.isEmpty() && !client.equals(own)) {
      errors.put("client", v.t("admin.platform_config.client.refused"));
    }
    Failure f;
    if (!errors.isEmpty()) {
      f = new Failure(400, "INVALID", "", errors);
    } else {
      Decoded<AdminWire.ConfigItem> d =
          decode(
              v.messages(),
              call(
                  request,
                  OP_CONFIG_SET,
                  Map.of("section", section, "property", property),
                  clientQuery(client),
                  new AdminWire.SetBody(value, secret ? "SECRET" : "PLAIN", description.isEmpty() ? null : description)),
              AdminWire.ConfigItem.class);
      f = d.failure();
    }
    if (f != null) {
      AdminViews.ConfigForm again =
          new AdminViews.ConfigForm(true, section, property, client, secret, description, any, own, f.details(), f.details().isEmpty() ? f.message() : null);
      if (Views.isDatastar(request)) {
        Content dialog = v.ui().configDialog(again);
        return views.stream(request, p -> p.outer(dialog));
      }
      AdminViews.PlatformConfigModel m = configModel(request, v, ListQuery.empty(v.section().path()), again);
      int status = f.status() >= 500 || f.status() == 403 || f.status() == 404 ? f.status() : 422;
      return render(request, v, v.t("admin.section.platform-config.title"), List.of(), v.ui().platformConfigPage(m), status, List.of());
    }
    return afterConfigChange(request, v, "saved");
  }

  private Response deleteConfig(Request request, Viewer v) {
    if (!can(v.cx(), OP_CONFIG_DELETE)) {
      return refuse(request, v.cx());
    }
    Map<String, List<String>> form = form(request);
    Decoded<Object> d =
        decode(
            v.messages(),
            call(
                request,
                OP_CONFIG_DELETE,
                Map.of("section", first(form, "section"), "property", first(form, "property")),
                clientQuery(first(form, "clientId")),
                null),
            Object.class);
    if (d.failure() != null) {
      return actionFailed(request, v, d.failure());
    }
    return afterConfigChange(request, v, "deleted");
  }

  private Response afterConfigChange(Request request, Viewer v, String done) {
    if (!Views.isDatastar(request)) {
      return views.seeOther(request, v.section().path() + "?done=" + done, null);
    }
    AdminViews.PlatformConfigModel m = configModel(request, v, ListQuery.empty(v.section().path()), null);
    AdminViews ui = v.ui();
    Content listRegion = ui.platformConfigList(m);
    Content cleared = m.canManage() ? ui.configDialog(m.form()) : Html.EMPTY;
    boolean manage = m.canManage();
    return views.stream(
        request,
        p -> {
          p.outer(listRegion);
          if (manage) {
            p.replace("#" + AdminViews.CONFIG_DIALOG_ID, cleared);
          }
          p.flash("success", v.t("admin.platform_config.done." + done), null);
        });
  }

  private Response revealConfig(Request request, Viewer v) {
    if (!can(v.cx(), OP_CONFIG_REVEAL)) {
      return refuse(request, v.cx());
    }
    Map<String, List<String>> form = form(request);
    String section = first(form, "section");
    String property = first(form, "property");
    Decoded<AdminWire.Revealed> d =
        decode(
            v.messages(),
            call(request, OP_CONFIG_REVEAL, Map.of("section", section, "property", property), clientQuery(first(form, "clientId")), null),
            AdminWire.Revealed.class);
    AdminWire.Revealed revealed = d.value();
    if (d.failure() != null || revealed == null) {
      return actionFailed(request, v, d.failure() != null ? d.failure() : new Failure(500, "", v.t("admin.failure.generic"), Map.of()));
    }
    Content dialog = v.ui().revealedDialog(section + "." + property, AdminWire.str(revealed.value()));
    if (Views.isDatastar(request)) {
      return noStore(views.stream(request, p -> p.inner("#" + AdminViews.DIALOGS_ID, dialog)));
    }
    AdminViews.PlatformConfigModel m = configModel(request, v, ListQuery.empty(v.section().path()), null);
    Content shown = Html.seq(v.ui().platformConfigPage(m), dialog);
    return noStore(render(request, v, v.t("admin.section.platform-config.title"), List.of(), shown, 200, List.of()));
  }

  private Response actionFailed(Request request, Viewer v, Failure f) {
    if (Views.isDatastar(request)) {
      return views.stream(request, p -> p.flash("error", v.t("admin.failure.title"), f.message()));
    }
    return render(request, v, v.t("admin.failure.title"), List.of(new Props.Crumb(v.t("admin.failure.title"), null)), v.ui().failureAlert(f), f.status(), List.of());
  }

  // ---- forms ---------------------------------------------------------------------------------------

  private static Response noStore(Response response) {
    return response.header("Cache-Control", "no-store");
  }

  /** The fields of an {@code application/x-www-form-urlencoded} body, each with its values in order. */
  static Map<String, List<String>> form(Request request) {
    Map<String, List<String>> out = new LinkedHashMap<>();
    String body = request.bodyText();
    for (String pair : body.split("&")) {
      if (pair.isEmpty()) {
        continue;
      }
      int eq = pair.indexOf('=');
      String name = URLDecoder.decode(eq < 0 ? pair : pair.substring(0, eq), StandardCharsets.UTF_8);
      String value = eq < 0 ? "" : URLDecoder.decode(pair.substring(eq + 1), StandardCharsets.UTF_8);
      out.computeIfAbsent(name, k -> new ArrayList<>()).add(value);
    }
    return out;
  }

  private static String first(Map<String, List<String>> form, String name) {
    List<String> values = form.get(name);
    return values == null || values.isEmpty() ? "" : values.get(0).strip();
  }
}
