package io.logres.seroni.ui.admin;

import static io.logres.seroni.ui.admin.AdminWire.list;
import static io.logres.seroni.ui.admin.AdminWire.str;
import static io.logres.seroni.ui.admin.Html.attrs;
import static io.logres.seroni.ui.admin.Html.cls;
import static io.logres.seroni.ui.admin.Html.el;
import static io.logres.seroni.ui.admin.Html.seq;
import static io.logres.seroni.ui.admin.Html.text;

import gg.jte.Content;
import io.logres.seroni.http.Json;
import io.logres.seroni.ui.i18n.Messages;
import io.logres.seroni.ui.kit.Kit;
import io.logres.seroni.ui.kit.Markup;
import io.logres.seroni.ui.kit.Props;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;

/**
 * The pages' markup, built from the kit's components (the Java counterpart of Go's templ files in
 * {@code adminui}). One instance renders one request, in its language.
 */
final class AdminViews {

  static final String DRAWER_ID = "admin-drawer";
  static final String DRAWER_BODY_ID = "admin-drawer-body";
  static final String DRAWER_SIGNAL = "adminSel";
  static final String DIALOGS_ID = "admin-dialogs";
  static final String LIST_REGION_ID = "admin-list";
  static final String INVITE_DIALOG_ID = "admin-invite";
  static final String REVOKE_DIALOG_ID = "admin-revoke";
  static final String LINK_DIALOG_ID = "admin-invite-link";
  static final String CONFIG_DIALOG_ID = "admin-platform-config-form";
  static final String REVEALED_DIALOG_ID = "admin-revealed";

  /** Selects a row and loads its drawer: the id travels in data-id, never in the expression. */
  static final String OPEN_RECORD = "$adminSel = el.dataset.id; @get(el.href)";

  /** Closes the page's drawer. */
  static final String CLOSE_DRAWER = "$adminSel = ''";

  /** Submits a list's toolbar through Datastar: the form's fields go in the query string. */
  static final String LIVE_FILTERS = "@get(el.action, {contentType: 'form'})";

  /** Opens a dialog the answer carries as a modal, and removes it from the page when it closes. */
  private static final Map<String, Object> OPENED_ONCE =
      attrs("open", true, "data-init", "el.removeAttribute('open'); el.showModal()", "data-on:close", "el.remove()");

  private final Messages m;

  AdminViews(Messages messages) {
    this.m = messages;
  }

  String t(String key) {
    return m.t(key);
  }

  String t(String key, Map<String, ?> args) {
    return m.t(key, args);
  }

  // ---- helpers -------------------------------------------------------------------------------

  static String sectionPath(String id) {
    return AdminPages.BASE + "/" + id;
  }

  static String recordHref(String path, String id) {
    return path + "/" + URLEncoder.encode(id, StandardCharsets.UTF_8).replace("+", "%20");
  }

  /** A record id made safe for an element id: anything outside {@code [A-Za-z0-9_-]} becomes {@code -}. */
  static String rowId(@Nullable String id) {
    StringBuilder b = new StringBuilder();
    for (char c : str(id).toCharArray()) {
      boolean ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-';
      b.append(ok ? c : '-');
    }
    return b.toString();
  }

  /** An RFC 3339 instant from the wire; null when absent or malformed. */
  static @Nullable Instant at(@Nullable String text) {
    if (text == null || text.isEmpty()) {
      return null;
    }
    try {
      return Instant.parse(text);
    } catch (DateTimeParseException e) {
      return null;
    }
  }

  /** A role without the application prefix ({@code orders:clerk} is {@code clerk}). */
  static String shortRole(String role) {
    int colon = role.indexOf(':');
    return colon < 0 ? role : role.substring(colon + 1);
  }

  String yesNo(boolean b) {
    return t(b ? "admin.yes" : "admin.no");
  }

  static Content badge(String variant, @Nullable String body) {
    return Kit.badge(new Props.Badge(variant, null, null, null), text(body));
  }

  static Content localTime(@Nullable String text, @Nullable String empty) {
    return Kit.localTime(new Props.LocalTime(at(text), false, empty));
  }

  static Content detail(String label, @Nullable String value) {
    return Kit.detailField(new Props.DetailField(label, str(value), false), null);
  }

  static Content detailSpan(String label, @Nullable String value) {
    return Kit.detailField(new Props.DetailField(label, str(value), true), null);
  }

  static Content detail(String label, Content body) {
    return Kit.detailField(new Props.DetailField(label, null, false), body);
  }

  static Content grid(Content... fields) {
    return el("div", cls("fc-detail-grid"), fields);
  }

  static Content muted(String message) {
    return el("p", cls("fc-muted text-sm"), text(message));
  }

  Content section(String title, @Nullable String description, Content body) {
    return Kit.formSection(new Props.FormSection(title, description, false, false), body, null);
  }

  static Props.@Nullable EmptyState emptyIf(boolean empty, String message) {
    return empty ? new Props.EmptyState(message, null, null, false) : null;
  }

  static Props.DataColumn column(String label) {
    return new Props.DataColumn(label, null, null, null, null);
  }

  static Props.DataColumn column(String label, String cls) {
    return new Props.DataColumn(label, null, null, cls, null);
  }

  static Content row(@Nullable String id, Content... cells) {
    return Kit.tableRow(new Props.TR(false, false, id == null ? null : "row-" + rowId(id), null, null), seq(cells));
  }

  static Content cell(Content body) {
    return Kit.tableCell(new Props.TD(0, null, null), body);
  }

  static Content cell(String cls, Content body) {
    return Kit.tableCell(new Props.TD(0, cls, null), body);
  }

  static Content table(String id, List<Props.DataColumn> columns, Props.@Nullable EmptyState empty, List<Content> rows) {
    return Kit.dataTable(new Props.DataTable(id, id + "-rows", columns, empty), seq(rows));
  }

  static Content recordLink(String href, @Nullable String id, @Nullable String label) {
    return el(
        "a",
        attrs("href", href, "data-id", str(id), "class", "font-medium text-foreground no-underline", "data-on:click__prevent", OPEN_RECORD),
        text(label));
  }

  Content closeButton() {
    return el("button", attrs("type", "button", "class", "fc-btn fc-btn-text", "data-on:click", CLOSE_DRAWER), text(t("admin.close")));
  }

  Content drawerFrame(String label) {
    return Kit.drawer(
        new Props.Drawer(DRAWER_ID, DRAWER_SIGNAL, label, null, null, null, null, null, DRAWER_BODY_ID),
        muted(t("admin.drawer.empty")),
        null,
        null);
  }

  Content drawer(String label, @Nullable String size, @Nullable String title, @Nullable String subtitle, @Nullable Content extras, Content body) {
    return Kit.drawerContent(
        new Props.Drawer(DRAWER_ID, DRAWER_SIGNAL, label, size, str(title), str(subtitle), null, null, DRAWER_BODY_ID),
        body,
        extras,
        closeButton());
  }

  Content header(String title, @Nullable String subtitle, @Nullable Content actions) {
    return Kit.pageHeader(new Props.PageHeader(title, subtitle), actions);
  }

  /** Every admin page: the breadcrumbs, the content and the place a dialog the server opens goes. */
  static Content adminPage(List<Props.Crumb> crumbs, Content content) {
    return el(
        "div",
        cls("flex flex-col gap-4"),
        Kit.breadcrumb(new Props.Breadcrumb(crumbs)),
        content,
        el("div", attrs("id", DIALOGS_ID)));
  }

  Content refusedPage() {
    return Kit.alert(new Props.Alert("destructive", null, "lock", t("admin.refused.title"), t("admin.refused.detail"), "admin-refused", null), null);
  }

  Content failureAlert(Failure f) {
    return Kit.alert(new Props.Alert("destructive", null, "triangle-alert", t("admin.failure.title"), f.message(), "admin-failure", null), null);
  }

  Content withSignal(Content body) {
    return el("div", attrs("data-signals:admin-sel", "''"), body);
  }

  /** A list page's toolbar: the search, the filters and the live submit. */
  Content toolbar(ListQuery q, @Nullable String search, @Nullable Content filters, List<Props.HiddenField> hidden) {
    int count = q.filters().size();
    if (!q.get("q").isEmpty()) {
      count--;
    }
    for (Props.HiddenField h : hidden) {
      if (h.name() != null && !q.get(h.name()).isEmpty()) {
        count--;
      }
    }
    return Kit.tableToolbar(
        new Props.TableToolbar(
            "admin-filters",
            q.path(),
            search,
            q.get("q"),
            search == null,
            null,
            false,
            q.clearHref(),
            null,
            count,
            hidden.isEmpty() ? null : hidden,
            null,
            attrs("data-on:submit", LIVE_FILTERS)),
        filters);
  }

  Content pager(ListQuery q, @Nullable String next, int rows) {
    String newest = q.after().isEmpty() ? null : q.url("");
    String older = next == null || next.isEmpty() ? null : q.url(next);
    return Kit.cursorPager(
        new Props.CursorPager(
            "admin-pager", t("admin.pager.rows", Map.of("count", rows)), newest, older, attrs("data-on:click__prevent", "@get(el.href)")));
  }

  Content filterSelect(String name, String label, String placeholder, String selected, List<Props.Option> options) {
    return Kit.filterSelect(new Props.FilterSelect(name, label, placeholder, options, selected.isEmpty() ? null : selected, true, null));
  }

  Content textFilter(String name, String label, String value, @Nullable String placeholder) {
    String id = "admin-filter-" + name;
    return Kit.field(
        new Props.Field(label, id, null, null, null, null, false, null, null),
        Kit.input(new Props.Input(id, name, null, value, placeholder, false, false, false, null, null, null)));
  }

  Content applyButton() {
    return el("div", cls("pt-2"), Kit.button(new Props.Button("primary", "sm", "submit", null, false, null, null, null), text(t("admin.filters.apply"))));
  }

  /** A JSON text: pretty when it is valid JSON, as it came otherwise (a cut payload). */
  static Content jsonText(String text, String label) {
    try {
      JsonNode node = Json.mapper().readTree(text);
      return Kit.jsonBlock(new Props.JsonBlock(node, null, null));
    } catch (JacksonException e) {
      return Kit.codeBlock(new Props.CodeBlock(null, label, null), text(text));
    }
  }

  static String checkVariant(@Nullable String status) {
    return switch (str(status)) {
      case "UP" -> "success";
      case "TIMED_OUT" -> "warn";
      default -> "destructive";
    };
  }

  Content readyBadge(boolean ready) {
    return ready ? badge("success", t("admin.health.ready")) : badge("destructive", t("admin.health.not_ready"));
  }

  Content checksTable(List<AdminWire.Check> checks) {
    List<Content> rows = new ArrayList<>();
    for (AdminWire.Check c : checks) {
      rows.add(row(null, cell("fc-code", text(c.name())), cell(badge(checkVariant(c.status()), c.status())), cell(text(yesNo(c.critical())))));
    }
    return table(
        "admin-checks",
        List.of(column(t("admin.health.check")), column(t("admin.health.status")), column(t("admin.health.critical"))),
        emptyIf(checks.isEmpty(), t("admin.health.none")),
        rows);
  }

  // ---- about and config --------------------------------------------------------------------------

  Content aboutPage(AdminWire.@Nullable About a, @Nullable Failure f) {
    Content head = header(t("admin.section.about.title"), t("admin.about.subtitle"), null);
    if (f != null || a == null) {
      return seq(head, f == null ? Html.EMPTY : failureAlert(f));
    }
    Content app =
        Kit.formSection(
            new Props.FormSection(t("admin.about.application"), null, false, true),
            el(
                "div",
                attrs("class", "fc-detail-grid", "id", "admin-about"),
                detail(t("admin.about.name"), a.application()),
                detail(t("admin.about.environment"), a.environment()),
                detail(t("admin.about.framework"), a.framework()),
                detail(t("admin.about.started"), localTime(a.startedAt(), null))),
            readyBadge(a.ready()));
    return seq(head, app, section(t("admin.health.title"), null, checksTable(list(a.checks()))));
  }

  static String stateVariant(@Nullable String state) {
    return switch (str(state)) {
      case "SET" -> "success";
      case "DEFAULT" -> "info";
      default -> "warn";
    };
  }

  Content configPage(ListQuery q, AdminWire.@Nullable ConfigReport c, @Nullable Failure f) {
    Content filters =
        filterSelect(
            "state",
            t("admin.config.state"),
            t("admin.config.any_state"),
            q.get("state"),
            List.of(
                new Props.Option("SET", t("admin.config.state.SET")),
                new Props.Option("DEFAULT", t("admin.config.state.DEFAULT")),
                new Props.Option("UNSET", t("admin.config.state.UNSET"))));
    List<Content> region = new ArrayList<>();
    region.add(toolbar(q, t("admin.config.search"), filters, List.of()));
    if (f != null || c == null) {
      region.add(f == null ? Html.EMPTY : failureAlert(f));
    } else {
      Map<String, Object> counts = new LinkedHashMap<>();
      counts.put("environment", str(c.environment()));
      counts.put("set", c.set());
      counts.put("defaulted", c.defaulted());
      counts.put("unset", c.unset());
      region.add(el("p", attrs("class", "fc-muted text-sm", "id", "admin-config-counts"), text(t("admin.config.counts", counts))));
      List<Content> rows = new ArrayList<>();
      for (AdminWire.ConfigSetting s : list(c.settings())) {
        Content key =
            seq(
                el("div", cls("fc-code"), text(s.key())),
                s.description() == null || s.description().isEmpty() ? Html.EMPTY : el("div", cls("fc-muted text-xs"), text(s.description())));
        Content value =
            s.withheld()
                ? el("span", cls("fc-muted"), text(t("admin.config.withheld")))
                : text(s.value());
        rows.add(
            row(
                null,
                cell(key),
                cell(text(s.module())),
                cell(badge(stateVariant(s.state()), t("admin.config.state." + str(s.state())))),
                cell("text-sm", text(s.source())),
                cell("fc-code", value)));
      }
      region.add(
          table(
              "admin-config",
              List.of(
                  column(t("admin.config.key")),
                  column(t("admin.config.module")),
                  column(t("admin.config.state")),
                  column(t("admin.config.source")),
                  column(t("admin.config.value"))),
              emptyIf(rows.isEmpty(), t("admin.config.empty")),
              rows));
      AdminWire.Health health = c.health() == null ? new AdminWire.Health(false, List.of()) : c.health();
      region.add(
          Kit.formSection(
              new Props.FormSection(t("admin.health.title"), null, false, false), checksTable(list(health.checks())), readyBadge(health.ready())));
    }
    return seq(
        header(t("admin.section.config.title"), t("admin.config.subtitle"), null),
        el("div", attrs("id", LIST_REGION_ID, "class", "flex flex-col gap-4"), seq(region)));
  }

  // ---- event types and roles -------------------------------------------------------------------

  static String eventTypeVariant(@Nullable String status) {
    return "CURRENT".equals(status) ? "success" : "secondary";
  }

  Content eventTypesPage(ListQuery q, AdminWire.@Nullable Page<AdminWire.EventType> page, @Nullable Failure f) {
    Content filters =
        filterSelect(
            "status",
            t("admin.event_types.status"),
            t("admin.event_types.any_status"),
            q.get("status"),
            List.of(new Props.Option("CURRENT", "CURRENT"), new Props.Option("ARCHIVED", "ARCHIVED")));
    List<Content> region = new ArrayList<>();
    region.add(toolbar(q, t("admin.event_types.search"), filters, List.of()));
    if (f != null || page == null) {
      region.add(f == null ? Html.EMPTY : failureAlert(f));
    } else {
      List<Content> rows = new ArrayList<>();
      for (AdminWire.EventType e : list(page.items())) {
        rows.add(
            row(
                e.id(),
                cell("fc-code", recordLink(recordHref(q.path(), str(e.id())), e.id(), e.code())),
                cell(text(e.name())),
                cell(badge(eventTypeVariant(e.status()), e.status())),
                cell("text-right tabular-nums", text(Integer.toString(e.versionCount())))));
      }
      region.add(
          table(
              "admin-event-types",
              List.of(
                  column(t("admin.event_types.code")),
                  column(t("admin.event_types.name")),
                  column(t("admin.event_types.status")),
                  column(t("admin.event_types.versions"), "text-right")),
              emptyIf(rows.isEmpty(), t("admin.event_types.empty")),
              rows));
      region.add(pager(q, page.nextCursor(), rows.size()));
    }
    return withSignal(
        seq(
            header(t("admin.section.event-types.title"), t("admin.event_types.subtitle"), null),
            el("div", attrs("id", LIST_REGION_ID, "class", "flex flex-col gap-4"), seq(region)),
            drawerFrame(t("admin.event_types.drawer"))));
  }

  Content eventTypeDrawer(AdminWire.EventTypeDetail d) {
    AdminWire.EventType e = eventType(d);
    return drawer(t("admin.event_types.drawer"), null, e.code(), e.name(), badge(eventTypeVariant(e.status()), e.status()), eventTypeBody(d));
  }

  Content eventTypeRecord(AdminWire.EventTypeDetail d) {
    AdminWire.EventType e = eventType(d);
    return seq(header(str(e.code()), e.name(), badge(eventTypeVariant(e.status()), e.status())), eventTypeBody(d));
  }

  static AdminWire.EventType eventType(AdminWire.EventTypeDetail d) {
    AdminWire.EventType e = d.eventType();
    return e != null ? e : new AdminWire.EventType(null, null, null, null, null, null, null, null, 0);
  }

  Content eventTypeBody(AdminWire.EventTypeDetail d) {
    AdminWire.EventType e = eventType(d);
    Content fields =
        grid(
            detail(t("admin.event_types.subdomain"), e.subdomain()),
            detail(t("admin.event_types.aggregate"), e.aggregate()),
            detail(t("admin.event_types.event"), e.event()),
            detailSpan(t("admin.event_types.description"), e.description()));
    List<Content> versions = new ArrayList<>();
    if (list(d.versions()).isEmpty()) {
      versions.add(muted(t("admin.event_types.no_versions")));
    }
    for (AdminWire.SpecVersion v : list(d.versions())) {
      versions.add(
          el(
              "div",
              attrs("class", "flex flex-col gap-2", "data-version", str(v.version())),
              el("div", cls("flex items-center gap-2"), el("span", cls("fc-code"), text(v.version())), badge("outline", v.status())),
              v.schema() == null ? Html.EMPTY : jsonText(v.schema(), t("admin.event_types.schema"))));
    }
    return seq(section(t("admin.details"), null, fields), section(t("admin.event_types.versions"), null, seq(versions)));
  }

  Content rolesPage(ListQuery q, AdminWire.@Nullable Page<AdminWire.Role> page, @Nullable Failure f) {
    List<Content> region = new ArrayList<>();
    region.add(toolbar(q, t("admin.roles.search"), null, List.of()));
    if (f != null || page == null) {
      region.add(f == null ? Html.EMPTY : failureAlert(f));
    } else {
      List<Content> rows = new ArrayList<>();
      for (AdminWire.Role r : list(page.items())) {
        rows.add(
            row(
                r.name(),
                cell("fc-code", recordLink(recordHref(q.path(), str(r.name())), r.name(), r.name())),
                cell(text(r.displayName())),
                cell(text(r.source())),
                cell(text(yesNo(r.clientManaged()))),
                cell("text-right tabular-nums", text(Integer.toString(r.permissionCount())))));
      }
      region.add(
          table(
              "admin-roles",
              List.of(
                  column(t("admin.roles.name")),
                  column(t("admin.roles.display_name")),
                  column(t("admin.roles.source")),
                  column(t("admin.roles.client_managed")),
                  column(t("admin.roles.permissions"), "text-right")),
              emptyIf(rows.isEmpty(), t("admin.roles.empty")),
              rows));
      region.add(pager(q, page.nextCursor(), rows.size()));
    }
    return withSignal(
        seq(
            header(t("admin.section.roles.title"), t("admin.roles.subtitle"), null),
            el("div", attrs("id", LIST_REGION_ID, "class", "flex flex-col gap-4"), seq(region)),
            drawerFrame(t("admin.roles.drawer"))));
  }

  static AdminWire.Role role(AdminWire.RoleDetail d) {
    AdminWire.Role r = d.role();
    return r != null ? r : new AdminWire.Role(null, null, null, null, null, false, 0);
  }

  Content roleDrawer(AdminWire.RoleDetail d) {
    AdminWire.Role r = role(d);
    return drawer(t("admin.roles.drawer"), null, r.displayName(), r.name(), null, roleBody(d));
  }

  Content roleRecord(AdminWire.RoleDetail d) {
    AdminWire.Role r = role(d);
    return seq(header(str(r.displayName()), r.name(), null), roleBody(d));
  }

  Content roleBody(AdminWire.RoleDetail d) {
    AdminWire.Role r = role(d);
    Content fields =
        grid(
            detail(t("admin.roles.source"), r.source()),
            detail(t("admin.roles.client_managed"), yesNo(r.clientManaged())),
            detailSpan(t("admin.roles.description"), r.description()));
    List<String> perms = list(d.permissions());
    Content permissions;
    if (perms.isEmpty()) {
      permissions = muted(t("admin.roles.no_permissions"));
    } else {
      List<Content> items = new ArrayList<>();
      for (String p : perms) {
        items.add(el("li", cls("fc-code"), text(p)));
      }
      permissions = el("ul", attrs("class", "flex flex-col gap-1", "id", "admin-role-permissions"), seq(items));
    }
    return seq(section(t("admin.details"), null, fields), section(t("admin.roles.permissions"), null, permissions));
  }

  // ---- users -----------------------------------------------------------------------------------

  /** One row of the users page, whichever list it came from. */
  record UserRow(
      String id, String name, String email, List<String> roles, @Nullable String invitation, boolean inactive) {}

  /** The invite dialog's state: the values, the roles to choose from and the errors. */
  record InviteForm(
      boolean open,
      String email,
      String name,
      String clientId,
      List<String> roles,
      boolean asLink,
      List<AdminWire.Role> choices,
      Map<String, String> errors,
      @Nullable String formError) {

    static InviteForm empty(List<AdminWire.Role> choices) {
      return new InviteForm(false, "", "", "", List.of(), false, choices, Map.of(), null);
    }

    String err(String field) {
      return errors.getOrDefault(field, "");
    }
  }

  /** What the users page renders. */
  record UsersModel(
      ListQuery query,
      List<UserRow> rows,
      @Nullable String next,
      @Nullable Failure failure,
      boolean canInvite,
      InviteForm invite,
      @Nullable String link,
      @Nullable String linkFor) {}

  /** What the user drawer may offer. */
  record UserActions(boolean canResend, boolean canRevoke) {}

  static String invitationVariant(@Nullable String status) {
    return "EXPIRED".equals(status) ? "warn" : "info";
  }

  Content usersPage(UsersModel model) {
    Content invite =
        model.canInvite()
            ? Kit.button(
                new Props.Button(
                    "primary",
                    null,
                    null,
                    null,
                    false,
                    "user-plus",
                    null,
                    attrs("id", "admin-invite-open", "data-on:click", Markup.showModal(INVITE_DIALOG_ID), "aria-haspopup", "dialog")),
                text(t("admin.users.invite")))
            : null;
    return withSignal(
        seq(
            header(t("admin.section.users.title"), t("admin.users.subtitle"), invite),
            usersList(model),
            drawerFrame(t("admin.users.drawer")),
            model.canInvite() ? inviteDialog(model.invite()) : Html.EMPTY,
            model.link() == null ? Html.EMPTY : linkDialog(model.link(), str(model.linkFor()), null)));
  }

  Content usersList(UsersModel model) {
    ListQuery q = model.query();
    Content filters =
        filterSelect(
            "show",
            t("admin.users.show"),
            t("admin.users.show.any"),
            q.get("show"),
            List.of(
                new Props.Option("PENDING", t("admin.users.show.PENDING")),
                new Props.Option("EXPIRED", t("admin.users.show.EXPIRED")),
                new Props.Option("INACTIVE", t("admin.users.show.INACTIVE"))));
    List<Content> region = new ArrayList<>();
    region.add(toolbar(q, t("admin.users.search"), filters, List.of()));
    if (model.failure() != null) {
      region.add(failureAlert(model.failure()));
    } else {
      List<Content> rows = new ArrayList<>();
      for (UserRow u : model.rows()) {
        Content invitation =
            u.invitation() != null && !u.invitation().isEmpty()
                ? badge(invitationVariant(u.invitation()), u.invitation())
                : u.inactive() ? el("span", cls("fc-muted text-sm"), text(t("admin.users.inactive"))) : Html.EMPTY;
        List<String> roles = new ArrayList<>();
        for (String r : u.roles()) {
          roles.add(shortRole(r));
        }
        rows.add(
            row(
                u.id(),
                cell(recordLink(recordHref(q.path(), u.id()), u.id(), u.name())),
                cell(text(u.email())),
                cell("text-sm", text(String.join(", ", roles))),
                cell(invitation)));
      }
      region.add(
          table(
              "admin-users",
              List.of(column(t("admin.users.name")), column(t("admin.users.email")), column(t("admin.users.roles")), column(t("admin.users.invitation"))),
              emptyIf(rows.isEmpty(), t("admin.users.empty")),
              rows));
      region.add(pager(q, model.next(), rows.size()));
    }
    return el("div", attrs("id", LIST_REGION_ID, "class", "flex flex-col gap-4"), seq(region));
  }

  private static @Nullable String describedBy(InviteForm f, String field) {
    return f.err(field).isEmpty() ? null : "admin-invite-" + field + "-err";
  }

  private Content inviteField(InviteForm f, String field, String label, @Nullable String help, @Nullable String type, String value, String maxLength) {
    String id = "admin-invite-" + field;
    String error = f.err(field);
    return Kit.field(
        new Props.Field(label, id, null, help, error.isEmpty() ? null : error, error.isEmpty() ? null : id + "-err", true, null, null),
        Kit.input(
            new Props.Input(id, field, type, value, null, true, false, !error.isEmpty(), describedBy(f, field), null, attrs("autocomplete", "off", "maxlength", maxLength))));
  }

  Content inviteDialog(InviteForm f) {
    List<Content> body = new ArrayList<>();
    body.add(inviteField(f, "email", t("admin.users.email"), null, "email", f.email(), "254"));
    body.add(inviteField(f, "name", t("admin.users.name"), null, null, f.name(), "200"));
    body.add(inviteField(f, "clientId", t("admin.users.client"), t("admin.users.client.help"), null, f.clientId(), "100"));
    if (!f.choices().isEmpty()) {
      List<Content> boxes = new ArrayList<>();
      boxes.add(
          el(
              "legend",
              cls("fc-field-label"),
              text(t("admin.users.roles") + " "),
              el("span", attrs("class", "fc-required", "aria-hidden", "true"), text("*"))));
      if (!f.err("roles").isEmpty()) {
        boxes.add(el("p", attrs("id", "admin-invite-roles-err", "class", "fc-field-error", "role", "alert"), text(f.err("roles"))));
      }
      int i = 0;
      for (AdminWire.Role role : f.choices()) {
        String name = str(role.name());
        boxes.add(
            Kit.checkbox(
                new Props.Checkbox(
                    "admin-invite-role-" + i++, "roles", name, f.roles().contains(name), false, str(role.displayName()) + " (" + shortRole(name) + ")", null, null)));
      }
      body.add(el("fieldset", attrs("class", "flex flex-col gap-2", "aria-describedby", describedBy(f, "roles")), seq(boxes)));
    } else {
      body.add(inviteField(f, "roles", t("admin.users.roles"), t("admin.users.roles.help"), null, String.join(", ", f.roles()), "1000"));
    }
    body.add(Kit.switchControl(new Props.Switch("admin-invite-as-link", "link", "on", f.asLink(), false, t("admin.users.invite.as_link"), null, null)));
    body.add(muted(t("admin.users.invite.as_link.help")));
    return Kit.formDialog(
        new Props.FormDialog(
            INVITE_DIALOG_ID,
            t("admin.users.invite.title"),
            t("admin.users.invite.description"),
            null,
            sectionPath(AdminPages.USERS),
            t("admin.users.invite.submit"),
            "adminInvite",
            false,
            f.open(),
            f.formError(),
            null),
        seq(body));
  }

  /** An invitation link shown once: opened by the answer that carries it, removed when it closes. */
  Content linkDialog(String link, String who, @Nullable String expires) {
    Content body =
        seq(
            Kit.input(
                new Props.Input(
                    "admin-invite-link-value", null, null, link, null, false, false, false, null, null, attrs("readonly", true, "aria-label", t("admin.users.link.title")))),
            expires == null || expires.isEmpty()
                ? Html.EMPTY
                : el("p", cls("fc-muted text-sm pt-2"), text(t("admin.users.link.expires") + " "), localTime(expires, null)));
    Content footer =
        el("button", attrs("type", "button", "class", "fc-btn fc-btn-primary", "data-on:click", Markup.CLOSE_DIALOG), text(t("admin.close")));
    return Kit.dialog(
        new Props.Dialog(
            LINK_DIALOG_ID, t("admin.users.link.title"), t("admin.users.link.description", Map.of("name", who)), null, null, true, true, null, OPENED_ONCE),
        body,
        footer);
  }

  static AdminWire.User orEmpty(AdminWire.@Nullable User u) {
    return u != null ? u : new AdminWire.User(null, null, null, false, null, null, null, null, null, null);
  }

  private static Content invitationBadge(AdminWire.User u) {
    return u.invitation() == null || u.invitation().isEmpty() ? Html.EMPTY : badge(invitationVariant(u.invitation()), u.invitation());
  }

  Content userDrawer(AdminWire.User u, UserActions acts) {
    return drawer(t("admin.users.drawer"), null, u.name(), u.email(), invitationBadge(u), userBody(u, acts));
  }

  Content userRecord(AdminWire.User u, UserActions acts) {
    return seq(header(str(u.name()), u.email(), invitationBadge(u)), userBody(u, acts));
  }

  private static String invitationText(AdminWire.User u) {
    if (!u.active()) {
      return "admin.users.invitation.revoked";
    }
    return "PENDING".equals(u.invitation()) ? "admin.users.invitation.pending" : "admin.users.invitation.expired";
  }

  Content userBody(AdminWire.User u, UserActions acts) {
    Content fields =
        grid(
            detail(t("admin.users.name"), u.name()),
            detail(t("admin.users.email"), u.email()),
            detail(t("admin.users.client"), u.clientId()),
            detail(t("admin.users.sign_in"), t("OIDC".equals(u.idpType()) ? "admin.users.sign_in.OIDC" : "admin.users.sign_in.password")),
            detail(t("admin.users.account"), t(u.active() ? "admin.users.active" : "admin.users.inactive")),
            detail(t("admin.users.last_login"), localTime(u.lastLoginAt(), t("admin.users.never"))),
            detail(t("admin.users.created"), localTime(u.createdAt(), null)));
    List<String> roles = list(u.roles());
    Content roleList;
    if (roles.isEmpty()) {
      roleList = muted(t("admin.users.no_roles"));
    } else {
      List<Content> items = new ArrayList<>();
      for (String r : roles) {
        items.add(el("li", cls("fc-code"), text(r)));
      }
      roleList = el("ul", attrs("class", "flex flex-col gap-1", "id", "admin-user-roles"), seq(items));
    }
    List<Content> out = new ArrayList<>();
    out.add(section(t("admin.users.user"), null, fields));
    out.add(section(t("admin.users.roles"), t("admin.users.roles.description"), roleList));
    if (u.invitation() != null && !u.invitation().isEmpty()) {
      Content actions = Html.EMPTY;
      if (u.active() && (acts.canResend() || acts.canRevoke())) {
        List<Content> buttons = new ArrayList<>();
        String base = recordHref(sectionPath(AdminPages.USERS), str(u.id()));
        if (acts.canResend()) {
          buttons.add(resendForm(base, false));
          buttons.add(resendForm(base, true));
        }
        if (acts.canRevoke()) {
          buttons.add(
              Kit.button(
                  new Props.Button(
                      "destructive",
                      null,
                      null,
                      null,
                      false,
                      "ban",
                      null,
                      attrs("id", "admin-revoke-open", "data-on:click", Markup.showModal(REVOKE_DIALOG_ID), "aria-haspopup", "dialog")),
                  text(t("admin.users.revoke"))));
          buttons.add(
              Kit.confirmDialog(
                  new Props.ConfirmDialog(
                      REVOKE_DIALOG_ID,
                      base + "/revoke",
                      t("admin.users.revoke.title"),
                      t("admin.users.revoke.message", Map.of("name", str(u.name()))),
                      t("admin.users.revoke"),
                      "danger",
                      null,
                      attrs("data-on:submit", Markup.SUBMIT_CONFIRM))));
        }
        actions = el("div", attrs("class", "flex flex-wrap gap-2", "id", "admin-invitation-actions"), seq(buttons));
      }
      out.add(section(t("admin.users.invitation"), t(invitationText(u)), actions));
    }
    return seq(out);
  }

  private Content resendForm(String base, boolean asLink) {
    return el(
        "form",
        attrs("method", "post", "action", base + "/resend", "data-on:submit", Markup.SUBMIT_FORM),
        Html.voidEl("input", attrs("type", "hidden", "name", "link", "value", asLink ? "true" : "false")),
        Kit.button(
            new Props.Button(
                "outline", null, "submit", null, false, asLink ? "link" : "mail", null, attrs("id", asLink ? "admin-resend-link" : "admin-resend-email")),
            text(t(asLink ? "admin.users.resend_link" : "admin.users.resend_email"))));
  }

  // ---- activity --------------------------------------------------------------------------------

  static String jobVariant(@Nullable String status) {
    return switch (str(status)) {
      case "COMPLETED" -> "success";
      case "FAILED", "ERROR" -> "destructive";
      case "QUEUED", "IN_PROGRESS" -> "info";
      case "PENDING", "CANCELLED" -> "secondary";
      default -> "outline";
    };
  }

  private Content activitySwitch(boolean jobs) {
    String events = sectionPath(AdminPages.ACTIVITY);
    String jobsHref = events + "?view=jobs";
    return el(
        "nav",
        attrs("class", "flex gap-2", "aria-label", t("admin.activity.show"), "id", "admin-activity-switch"),
        Kit.button(
            new Props.Button(jobs ? "outline" : "primary", "sm", null, events, false, null, null, jobs ? null : attrs("aria-current", "page")),
            text(t("admin.activity.events"))),
        Kit.button(
            new Props.Button(jobs ? "primary" : "outline", "sm", null, jobsHref, false, null, null, jobs ? attrs("aria-current", "page") : null),
            text(t("admin.activity.jobs"))));
  }

  private Content sinceFilter(ListQuery q) {
    return Kit.field(
        new Props.Field(t("admin.activity.since"), "admin-filter-since", null, null, null, null, false, null, null),
        Kit.input(new Props.Input("admin-filter-since", "since", "datetime-local", q.get("since"), null, false, false, false, null, null, null)));
  }

  Content eventsPage(ListQuery q, AdminWire.@Nullable Page<AdminWire.Event> page, @Nullable Failure f) {
    Content filters =
        el(
            "div",
            cls("flex flex-col gap-3"),
            textFilter("type", t("admin.activity.type"), q.get("type"), t("admin.activity.type.placeholder")),
            textFilter("correlationId", t("admin.activity.correlation"), q.get("correlationId"), null),
            sinceFilter(q),
            applyButton());
    List<Content> region = new ArrayList<>();
    region.add(toolbar(q, null, filters, List.of()));
    if (f != null || page == null) {
      region.add(f == null ? Html.EMPTY : failureAlert(f));
    } else {
      List<Content> rows = new ArrayList<>();
      for (AdminWire.Event e : list(page.items())) {
        rows.add(
            row(
                e.id(),
                cell("fc-code", recordLink(recordHref(q.path() + "/events", str(e.id())), e.id(), e.type())),
                cell(text(e.subject())),
                cell(text(e.clientId())),
                cell(localTime(e.time(), null))));
      }
      region.add(
          table(
              "admin-events",
              List.of(column(t("admin.activity.type")), column(t("admin.activity.subject")), column(t("admin.activity.client")), column(t("admin.activity.time"))),
              emptyIf(rows.isEmpty(), t("admin.activity.no_events")),
              rows));
      region.add(pager(q, page.nextCursor(), rows.size()));
    }
    return withSignal(
        seq(
            header(t("admin.section.activity.title"), t("admin.activity.subtitle"), activitySwitch(false)),
            el("div", attrs("id", LIST_REGION_ID, "class", "flex flex-col gap-4"), seq(region)),
            drawerFrame(t("admin.activity.event"))));
  }

  Content jobsPage(ListQuery q, AdminWire.@Nullable Page<AdminWire.DispatchJob> page, @Nullable Failure f) {
    Content filters =
        el(
            "div",
            cls("flex flex-col gap-3"),
            textFilter("status", t("admin.activity.state"), q.get("status"), "FAILED"),
            textFilter("code", t("admin.activity.code"), q.get("code"), t("admin.activity.type.placeholder")),
            sinceFilter(q),
            applyButton());
    List<Content> region = new ArrayList<>();
    region.add(toolbar(q, null, filters, List.of(new Props.HiddenField("view", "jobs", null))));
    if (f != null || page == null) {
      region.add(f == null ? Html.EMPTY : failureAlert(f));
    } else {
      List<Content> rows = new ArrayList<>();
      for (AdminWire.DispatchJob j : list(page.items())) {
        rows.add(
            row(
                j.id(),
                cell("fc-code", recordLink(recordHref(q.path() + "/jobs", str(j.id())), j.id(), j.code())),
                cell(badge(jobVariant(j.status()), j.status())),
                cell(text(j.kind())),
                cell("text-right tabular-nums", text(Integer.toString(j.attemptCount()))),
                cell(localTime(j.createdAt(), null))));
      }
      region.add(
          table(
              "admin-jobs",
              List.of(
                  column(t("admin.activity.code")),
                  column(t("admin.activity.state")),
                  column(t("admin.activity.kind")),
                  column(t("admin.activity.attempts"), "text-right"),
                  column(t("admin.activity.created"))),
              emptyIf(rows.isEmpty(), t("admin.activity.no_jobs")),
              rows));
      region.add(pager(q, page.nextCursor(), rows.size()));
    }
    return withSignal(
        seq(
            header(t("admin.section.activity.title"), t("admin.activity.subtitle"), activitySwitch(true)),
            el("div", attrs("id", LIST_REGION_ID, "class", "flex flex-col gap-4"), seq(region)),
            drawerFrame(t("admin.activity.job"))));
  }

  static AdminWire.Event event(AdminWire.EventDetail d) {
    AdminWire.Event e = d.event();
    return e != null ? e : new AdminWire.Event(null, null, null, null, null, null, null, null);
  }

  Content eventDrawer(AdminWire.EventDetail d) {
    AdminWire.Event e = event(d);
    return drawer(t("admin.activity.event"), "wide", e.type(), e.id(), null, eventBody(d));
  }

  Content eventRecord(AdminWire.EventDetail d) {
    AdminWire.Event e = event(d);
    return seq(header(str(e.type()), e.id(), null), eventBody(d));
  }

  Content eventBody(AdminWire.EventDetail d) {
    AdminWire.Event e = event(d);
    List<Content> out = new ArrayList<>();
    out.add(
        section(
            t("admin.details"),
            null,
            grid(
                detail(t("admin.activity.source"), e.source()),
                detail(t("admin.activity.subject"), e.subject()),
                detail(t("admin.activity.time"), localTime(e.time(), null)),
                detail(t("admin.activity.client"), e.clientId()),
                detail(t("admin.activity.message_group"), e.messageGroup()),
                detail(t("admin.activity.correlation"), e.correlationId()),
                detail(t("admin.activity.causation"), d.causationId()))));
    List<AdminWire.ContextEntry> context = list(d.context());
    if (!context.isEmpty()) {
      List<Content> entries = new ArrayList<>();
      for (AdminWire.ContextEntry c : context) {
        entries.add(detail(str(c.key()), c.value()));
      }
      out.add(section(t("admin.activity.context"), null, grid(entries.toArray(Content[]::new))));
    }
    Content payload;
    if (d.data() == null) {
      payload = muted(t("admin.activity.no_payload"));
    } else {
      payload =
          seq(
              d.dataTruncated()
                  ? el("p", attrs("class", "fc-muted text-sm", "id", "admin-payload-cut"), text(t("admin.activity.payload_cut")))
                  : Html.EMPTY,
              jsonText(d.data(), t("admin.activity.payload")));
    }
    out.add(section(t("admin.activity.payload"), null, payload));
    List<AdminWire.DispatchJob> jobs = list(d.dispatchJobs());
    Content jobList;
    if (jobs.isEmpty()) {
      jobList = muted(t("admin.activity.no_jobs"));
    } else {
      List<Content> items = new ArrayList<>();
      for (AdminWire.DispatchJob j : jobs) {
        items.add(
            el(
                "li",
                cls("flex items-center gap-2"),
                recordLink(recordHref(sectionPath(AdminPages.ACTIVITY) + "/jobs", str(j.id())), j.id(), j.code()),
                badge(jobVariant(j.status()), j.status())));
      }
      jobList = el("ul", attrs("class", "flex flex-col gap-1", "id", "admin-event-jobs"), seq(items));
    }
    out.add(section(t("admin.activity.jobs"), null, jobList));
    return seq(out);
  }

  static AdminWire.DispatchJob job(AdminWire.DispatchJobDetail d) {
    AdminWire.DispatchJob j = d.job();
    return j != null ? j : new AdminWire.DispatchJob(null, null, null, null, null, null, null, null, null, null, null, 0);
  }

  Content jobDrawer(AdminWire.DispatchJobDetail d) {
    AdminWire.DispatchJob j = job(d);
    return drawer(t("admin.activity.job"), "wide", j.code(), j.id(), badge(jobVariant(j.status()), j.status()), jobBody(d));
  }

  Content jobRecord(AdminWire.DispatchJobDetail d) {
    AdminWire.DispatchJob j = job(d);
    return seq(header(str(j.code()), j.id(), badge(jobVariant(j.status()), j.status())), jobBody(d));
  }

  private static @Nullable String opt(@Nullable Integer n) {
    return n == null ? null : n.toString();
  }

  Content jobBody(AdminWire.DispatchJobDetail d) {
    AdminWire.DispatchJob j = job(d);
    List<Content> fields = new ArrayList<>();
    fields.add(detail(t("admin.activity.kind"), j.kind()));
    fields.add(detail(t("admin.activity.mode"), j.mode()));
    fields.add(detail(t("admin.activity.client"), j.clientId()));
    fields.add(detail(t("admin.activity.message_group"), j.messageGroup()));
    fields.add(detail(t("admin.activity.created"), localTime(j.createdAt(), null)));
    fields.add(detail(t("admin.activity.completed"), localTime(j.completedAt(), null)));
    if (j.eventId() != null && !j.eventId().isEmpty()) {
      fields.add(
          detail(t("admin.activity.event"), recordLink(recordHref(sectionPath(AdminPages.ACTIVITY) + "/events", j.eventId()), j.eventId(), j.eventId())));
    }
    List<Content> out = new ArrayList<>();
    out.add(section(t("admin.details"), null, grid(fields.toArray(Content[]::new))));
    out.add(
        section(
            t("admin.activity.target"),
            t("admin.activity.target.description"),
            el("p", attrs("class", "fc-mono", "id", "admin-job-target"), text(j.targetUrl()))));
    out.add(
        section(
            t("admin.activity.retries"),
            null,
            grid(
                detail(t("admin.activity.protocol"), d.protocol()),
                detail(t("admin.activity.timeout"), opt(d.timeoutSeconds())),
                detail(t("admin.activity.max_retries"), opt(d.maxRetries())),
                detail(t("admin.activity.strategy"), d.retryStrategy()),
                detailSpan(t("admin.activity.last_error"), d.lastError()))));
    List<Content> attempts = new ArrayList<>();
    if (list(d.attempts()).isEmpty()) {
      attempts.add(muted(t("admin.activity.no_attempts")));
    }
    for (AdminWire.Attempt a : list(d.attempts())) {
      List<Content> line = new ArrayList<>();
      line.add(el("span", cls("font-medium"), text(t("admin.activity.attempt", Map.of("number", a.attemptNumber())))));
      line.add(a.success() ? badge("success", t("admin.activity.succeeded")) : badge("destructive", t("admin.activity.failed")));
      if (a.responseCode() != null) {
        line.add(el("span", cls("tabular-nums"), text(a.responseCode().toString())));
      }
      if (a.durationMillis() != null) {
        line.add(el("span", cls("fc-muted tabular-nums"), text(a.durationMillis() + " ms")));
      }
      line.add(localTime(a.attemptedAt(), null));
      List<Content> block = new ArrayList<>();
      block.add(el("div", cls("flex flex-wrap items-center gap-2 text-sm"), seq(line)));
      if (a.errorMessage() != null && !a.errorMessage().isEmpty()) {
        block.add(el("p", cls("text-sm text-destructive"), text(str(a.errorType()) + " " + a.errorMessage())));
      }
      if (a.responseBody() != null) {
        if (a.responseBodyTruncated()) {
          block.add(muted(t("admin.activity.response_cut")));
        }
        block.add(Kit.codeBlock(new Props.CodeBlock(null, t("admin.activity.response"), null), text(a.responseBody())));
      }
      attempts.add(el("div", attrs("class", "flex flex-col gap-1", "data-attempt", Integer.toString(a.attemptNumber())), seq(block)));
    }
    out.add(section(t("admin.activity.attempts"), null, seq(attempts)));
    return seq(out);
  }

  // ---- platform config (Java only) -----------------------------------------------------------------

  /** The property form's state: its values, which client choices it offers, and the errors. */
  record ConfigForm(
      boolean open,
      String section,
      String property,
      String client,
      boolean secret,
      String description,
      boolean anyClient,
      @Nullable String ownClient,
      Map<String, String> errors,
      @Nullable String formError) {

    String err(String field) {
      return errors.getOrDefault(field, "");
    }
  }

  /** What the platform-config page renders. */
  record PlatformConfigModel(
      ListQuery query,
      List<AdminWire.ConfigItem> items,
      @Nullable Failure failure,
      boolean canManage,
      boolean canReveal,
      boolean anyClient,
      @Nullable String ownClient,
      ConfigForm form) {}

  Content platformConfigPage(PlatformConfigModel model) {
    Content add =
        model.canManage()
            ? Kit.button(
                new Props.Button(
                    "primary",
                    null,
                    null,
                    null,
                    false,
                    "plus",
                    null,
                    attrs("id", "admin-config-add", "data-on:click", Markup.showModal(CONFIG_DIALOG_ID), "aria-haspopup", "dialog")),
                text(t("admin.platform_config.add")))
            : null;
    return seq(
        header(t("admin.section.platform-config.title"), t("admin.platform_config.subtitle"), add),
        model.anyClient() ? Html.EMPTY : el("p", attrs("class", "fc-muted text-sm", "id", "admin-config-scope"), text(t("admin.platform_config.own_only"))),
        platformConfigList(model),
        model.canManage() ? configDialog(model.form()) : Html.EMPTY);
  }

  Content platformConfigList(PlatformConfigModel model) {
    ListQuery q = model.query();
    Content filters =
        el(
            "div",
            cls("flex flex-col gap-3"),
            textFilter("section", t("admin.platform_config.section"), q.get("section"), null),
            textFilter("clientId", t("admin.platform_config.client"), q.get("clientId"), null),
            applyButton());
    List<Content> region = new ArrayList<>();
    region.add(toolbar(q, null, filters, List.of()));
    if (model.failure() != null) {
      region.add(failureAlert(model.failure()));
    } else {
      List<Content> rows = new ArrayList<>();
      int i = 0;
      for (AdminWire.ConfigItem item : model.items()) {
        boolean secret = "SECRET".equals(item.valueType());
        Content value =
            secret
                ? el(
                    "span",
                    attrs("class", "fc-muted inline-flex items-center gap-1", "aria-label", t("admin.platform_config.secret")),
                    Kit.icon("lock", "size-3.5", null),
                    text("••••••"))
                : el("span", cls("fc-code"), text(item.value()));
        List<Content> actions = new ArrayList<>();
        if (secret && model.canReveal()) {
          actions.add(rowAction(i, "reveal", item, t("admin.platform_config.reveal"), "eye", "outline"));
        }
        if (model.canManage()) {
          actions.add(
              Kit.button(
                  new Props.Button("outline", "sm", null, editHref(item), false, "pencil", null, attrs("id", "admin-config-edit-" + i)),
                  text(t("admin.platform_config.edit"))));
          actions.add(rowAction(i, "delete", item, t("admin.platform_config.delete"), "trash-2", "destructive-outline"));
        }
        rows.add(
            row(
                "cfg-" + i,
                cell("fc-code", text(item.section())),
                cell("fc-code", text(item.property())),
                cell(text(item.clientId() == null ? t("admin.platform_config.global") : item.clientId())),
                cell(badge(secret ? "warn" : "secondary", item.valueType())),
                cell(value),
                cell(localTime(item.updatedAt(), null)),
                cell(el("div", cls("flex flex-wrap gap-2"), seq(actions)))));
        i++;
      }
      region.add(
          table(
              "admin-platform-config",
              List.of(
                  column(t("admin.platform_config.section")),
                  column(t("admin.platform_config.property")),
                  column(t("admin.platform_config.client")),
                  column(t("admin.platform_config.type")),
                  column(t("admin.platform_config.value")),
                  column(t("admin.platform_config.updated")),
                  column("")),
              emptyIf(rows.isEmpty(), t("admin.platform_config.empty")),
              rows));
    }
    return el("div", attrs("id", LIST_REGION_ID, "class", "flex flex-col gap-4"), seq(region));
  }

  /** A row's edit: the page with the form open and filled from the row (never its value). */
  static String editHref(AdminWire.ConfigItem item) {
    String href =
        sectionPath(AdminPages.PLATFORM_CONFIG)
            + "?edit="
            + ListQuery.enc(str(item.section()))
            + "&editProperty="
            + ListQuery.enc(str(item.property()));
    return item.clientId() == null ? href : href + "&editClient=" + ListQuery.enc(item.clientId());
  }

  /**
   * A row's reveal or delete: a form posting the row's keys, confirmed first by the browser's own
   * dialog element (the kit's confirm dialog, one per row).
   */
  private Content rowAction(int index, String action, AdminWire.ConfigItem item, String label, String icon, String variant) {
    String dialog = "admin-config-" + action + "-" + index;
    List<Props.HiddenField> hidden = new ArrayList<>();
    hidden.add(new Props.HiddenField("section", str(item.section()), null));
    hidden.add(new Props.HiddenField("property", str(item.property()), null));
    if (item.clientId() != null) {
      hidden.add(new Props.HiddenField("clientId", item.clientId(), null));
    }
    String message =
        action.equals("reveal")
            ? t("admin.platform_config.reveal.message", Map.of("property", str(item.section()) + "." + str(item.property())))
            : t("admin.platform_config.delete.message", Map.of("property", str(item.section()) + "." + str(item.property())));
    return seq(
        Kit.button(
            new Props.Button(variant, "sm", null, null, false, icon, null, attrs("id", dialog + "-open", "data-on:click", Markup.showModal(dialog), "aria-haspopup", "dialog")),
            text(label)),
        Kit.confirmDialog(
            new Props.ConfirmDialog(
                dialog,
                sectionPath(AdminPages.PLATFORM_CONFIG) + "/" + action,
                label,
                message,
                label,
                action.equals("delete") ? "danger" : "warn",
                hidden,
                attrs("data-on:submit", Markup.SUBMIT_CONFIRM))));
  }

  Content configDialog(ConfigForm f) {
    List<Content> body = new ArrayList<>();
    body.add(configField(f, "section", t("admin.platform_config.section"), t("admin.platform_config.section.help"), f.section(), "64"));
    body.add(configField(f, "property", t("admin.platform_config.property"), null, f.property(), "128"));
    if (f.anyClient()) {
      body.add(configField(f, "client", t("admin.platform_config.client"), t("admin.platform_config.client.any"), f.client(), "100"));
    } else if (f.ownClient() != null) {
      body.add(
          Kit.field(
              new Props.Field(t("admin.platform_config.client"), "admin-config-client", null, null, null, null, false, null, null),
              Kit.select(
                  new Props.Select(
                      "admin-config-client",
                      "client",
                      List.of(
                          new Props.Option("", t("admin.platform_config.global")),
                          new Props.Option(f.ownClient(), t("admin.platform_config.own", Map.of("client", f.ownClient())))),
                      f.client(),
                      null,
                      false,
                      false,
                      false,
                      null,
                      null,
                      null))));
    }
    body.add(Kit.switchControl(new Props.Switch("admin-config-secret", "secret", "on", f.secret(), false, t("admin.platform_config.as_secret"), null, null)));
    String error = f.err("value");
    body.add(
        Kit.field(
            new Props.Field(
                t("admin.platform_config.value"),
                "admin-config-value",
                null,
                t("admin.platform_config.value.help"),
                error.isEmpty() ? null : error,
                error.isEmpty() ? null : "admin-config-value-err",
                true,
                null,
                null),
            Kit.input(
                new Props.Input(
                    "admin-config-value",
                    "value",
                    "password",
                    null,
                    null,
                    true,
                    false,
                    !error.isEmpty(),
                    error.isEmpty() ? null : "admin-config-value-err",
                    null,
                    attrs("autocomplete", "off", "maxlength", "65536")))));
    body.add(configField(f, "description", t("admin.platform_config.description"), null, f.description(), "500"));
    return Kit.formDialog(
        new Props.FormDialog(
            CONFIG_DIALOG_ID,
            t("admin.platform_config.form.title"),
            t("admin.platform_config.form.description"),
            null,
            sectionPath(AdminPages.PLATFORM_CONFIG),
            t("admin.platform_config.form.submit"),
            "adminConfig",
            false,
            f.open(),
            f.formError(),
            null),
        seq(body));
  }

  private Content configField(ConfigForm f, String field, String label, @Nullable String help, String value, String maxLength) {
    String id = "admin-config-" + field;
    String error = f.err(field);
    boolean required = !field.equals("description") && !field.equals("client");
    return Kit.field(
        new Props.Field(label, id, null, help, error.isEmpty() ? null : error, error.isEmpty() ? null : id + "-err", required, null, null),
        Kit.input(
            new Props.Input(
                id, field, null, value, null, required, false, !error.isEmpty(), error.isEmpty() ? null : id + "-err", null, attrs("autocomplete", "off", "maxlength", maxLength))));
  }

  /** A revealed secret, shown once. */
  Content revealedDialog(String property, String value) {
    Content body =
        Kit.input(
            new Props.Input("admin-revealed-value", null, null, value, null, false, false, false, null, null, attrs("readonly", true, "aria-label", property)));
    Content footer =
        el("button", attrs("type", "button", "class", "fc-btn fc-btn-primary", "data-on:click", Markup.CLOSE_DIALOG), text(t("admin.close")));
    return Kit.dialog(
        new Props.Dialog(
            REVEALED_DIALOG_ID,
            t("admin.platform_config.revealed.title"),
            t("admin.platform_config.revealed.description", Map.of("property", property)),
            null,
            null,
            true,
            true,
            null,
            OPENED_ONCE),
        body,
        footer);
  }
}
