package io.logres.seroni.flowcatalyst;

import io.logres.seroni.admin.Admin;
import io.logres.seroni.admin.AdminApi;
import io.logres.seroni.admin.AdminSection;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.flowcatalyst.PlatformAdminApi.AdminEventType;
import io.logres.seroni.flowcatalyst.PlatformAdminApi.AdminEventTypeDetail;
import io.logres.seroni.flowcatalyst.PlatformAdminApi.AdminRole;
import io.logres.seroni.flowcatalyst.PlatformAdminApi.AdminRoleDetail;
import io.logres.seroni.flowcatalyst.PlatformAdminApi.AdminSpecVersion;
import io.logres.seroni.flowcatalyst.PlatformAdminApi.EventTypeStatus;
import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.Outcome;
import io.logres.seroni.http.Routes;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.function.Supplier;
import org.jspecify.annotations.Nullable;

/** Implementation of the platform-projected {@code event-types} and {@code roles} admin sections. */
final class PlatformEventTypesAndRolesAdmin {

  static final String ID = "admin-platform";

  private final ApplicationCode application;
  private final PlatformAdminApi.Operations operations;
  private final AdminSection eventTypes;
  private final AdminSection roles;

  PlatformEventTypesAndRolesAdmin(ApplicationCode application) {
    this.application = application;
    String eventTypesView = eventTypesView(application);
    String rolesView = rolesView(application);
    this.operations = new PlatformAdminApi.Operations(eventTypesView, rolesView);
    this.eventTypes =
        AdminSection.of("event-types", "Event types", "/admin/event-types", eventTypesView)
            .icon("i-lucide-zap")
            .description("The event types this application publishes, as the platform holds them.")
            .serving(operations.listEventTypes, operations.getEventType);
    this.roles =
        AdminSection.of("roles", "Roles", "/admin/roles", rolesView)
            .icon("i-lucide-key-round")
            .description("This application's roles and the permissions each grants.")
            .serving(operations.listRoles, operations.getRole);
  }

  static String eventTypesView(ApplicationCode application) {
    return application.value() + ":admin:event-types:view";
  }

  static String rolesView(ApplicationCode application) {
    return application.value() + ":admin:roles:view";
  }

  void declare(Declarer d) {
    Admin.section(d, eventTypes, roles);
  }

  void mount(Routes allRoutes, PlatformClient client) {
    if (client.isEnabled() && !client.application().equals(application)) {
      throw new IllegalStateException(
          "PlatformAdmin is for application '"
              + application.value()
              + "' but flowcatalyst.application is '"
              + client.application().value()
              + "'");
    }
    Routes routes = allRoutes.forModule(ID);
    String own = application.value();

    routes.bind(
        operations.listEventTypes,
        r -> {
          EventTypeStatus status = r.query(PlatformAdminApi.ET_STATUS);
          String subdomain = r.query(PlatformAdminApi.ET_SUBDOMAIN);
          String aggregate = r.query(PlatformAdminApi.ET_AGGREGATE);
          String q = lower(r.query(PlatformAdminApi.Q));
          List<PlatformClient.EventTypeInfo> found =
              platform(client, () -> client.eventTypes(own, status == null ? null : status.name(), subdomain, aggregate));
          List<AdminEventType> items = new ArrayList<>();
          for (PlatformClient.EventTypeInfo e : found) {
            if (!e.application().equals(own)
                || (status != null && !status.name().equalsIgnoreCase(e.status()))
                || (subdomain != null && !subdomain.equals(e.subdomain()))
                || (aggregate != null && !aggregate.equals(e.aggregate()))
                || !matches(q, e.code(), e.name(), e.description())) {
              continue;
            }
            items.add(eventType(e));
          }
          items.sort(Comparator.comparing(AdminEventType::code));
          String after = r.query(PlatformAdminApi.AFTER);
          int limit = r.query(PlatformAdminApi.LIMIT);
          return Outcome.ok(AdminApi.page(items, AdminEventType::code, after, limit));
        });

    routes.bind(
        operations.getEventType,
        r -> {
          PlatformClient.EventTypeInfo e =
              platformOrNotFound(
                  client,
                  () -> client.eventType(r.path(PlatformAdminApi.ID)),
                  "EVENT_TYPE_NOT_FOUND",
                  "there is no such event type");
          if (!e.application().equals(own)) {
            throw new HttpException(404, "EVENT_TYPE_NOT_FOUND", "there is no such event type");
          }
          List<AdminSpecVersion> versions = new ArrayList<>();
          for (PlatformClient.SpecVersion v : e.specVersions()) {
            versions.add(new AdminSpecVersion(v.version(), v.status(), v.schema()));
          }
          return Outcome.ok(new AdminEventTypeDetail(eventType(e), List.copyOf(versions)));
        });

    routes.bind(
        operations.listRoles,
        r -> {
          String source = r.query(PlatformAdminApi.ROLE_SOURCE);
          String q = lower(r.query(PlatformAdminApi.Q));
          List<AdminRole> items = new ArrayList<>();
          for (PlatformClient.RoleInfo role : platform(client, client::roles)) {
            if (!ownsRole(own, role)) {
              continue;
            }
            if (source != null && !source.equalsIgnoreCase(role.source())) {
              continue;
            }
            if (!matches(q, role.name(), role.displayName(), role.description())) {
              continue;
            }
            items.add(role(role));
          }
          items.sort(Comparator.comparing(AdminRole::name));
          String after = r.query(PlatformAdminApi.AFTER);
          int limit = r.query(PlatformAdminApi.LIMIT);
          return Outcome.ok(AdminApi.page(items, AdminRole::name, after, limit));
        });

    routes.bind(
        operations.getRole,
        r -> {
          String name = r.path(PlatformAdminApi.NAME);
          if (!name.startsWith(own + ":")) {
            throw new HttpException(404, "ROLE_NOT_FOUND", "there is no such role");
          }
          PlatformClient.RoleInfo role =
              platformOrNotFound(
                  client, () -> client.role(name), "ROLE_NOT_FOUND", "there is no such role");
          if (!ownsRole(own, role)) {
            throw new HttpException(404, "ROLE_NOT_FOUND", "there is no such role");
          }
          List<String> permissions = new ArrayList<>(role.permissions());
          permissions.sort(Comparator.naturalOrder());
          return Outcome.ok(new AdminRoleDetail(role(role), List.copyOf(permissions)));
        });
  }

  private static boolean ownsRole(String own, PlatformClient.RoleInfo role) {
    String owner = role.application().isBlank() ? role.name().split(":", 2)[0] : role.application();
    return owner.equals(own) && role.name().startsWith(own + ":");
  }

  private static AdminEventType eventType(PlatformClient.EventTypeInfo e) {
    EventTypeStatus status =
        "ARCHIVED".equalsIgnoreCase(e.status()) ? EventTypeStatus.ARCHIVED : EventTypeStatus.CURRENT;
    return new AdminEventType(
        e.id(),
        e.code(),
        e.name(),
        blankToNull(e.description()),
        e.subdomain(),
        e.aggregate(),
        e.event(),
        status,
        e.specVersions().size());
  }

  private static AdminRole role(PlatformClient.RoleInfo r) {
    return new AdminRole(
        r.id(),
        r.name(),
        r.displayName(),
        blankToNull(r.description()),
        r.source(),
        r.clientManaged(),
        r.permissions().size());
  }

  private static @Nullable String blankToNull(@Nullable String text) {
    return text == null || text.isBlank() ? null : text;
  }

  private static @Nullable String lower(@Nullable String text) {
    return text == null || text.isBlank() ? null : text.toLowerCase(Locale.ROOT);
  }

  private static boolean matches(@Nullable String needle, @Nullable String... fields) {
    if (needle == null) {
      return true;
    }
    for (String f : fields) {
      if (f != null && f.toLowerCase(Locale.ROOT).contains(needle)) {
        return true;
      }
    }
    return false;
  }

  private static <T> T platform(PlatformClient client, Supplier<T> read) {
    return AdminPlatform.call(client, read, null, null);
  }

  private static <T> T platformOrNotFound(
      PlatformClient client,
      Supplier<T> read,
      @Nullable String notFoundCode,
      @Nullable String notFoundMessage) {
    return AdminPlatform.call(client, read, notFoundCode, notFoundMessage);
  }
}
