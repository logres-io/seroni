package io.logres.tarva.flowcatalyst;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.tarva.admin.Admin;
import io.logres.tarva.context.ApplicationCode;
import io.logres.tarva.core.AppOptions;
import io.logres.tarva.core.App;
import io.logres.tarva.core.Running;
import io.logres.tarva.flowcatalyst.CategoryResult.Outcome;
import io.logres.tarva.flowcatalyst.DefinitionSync.Category;
import io.logres.tarva.flowcatalyst.DefinitionSync.Mode;
import io.logres.tarva.http.Routes;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;

/**
 * The admin sections' permissions and the suggested {@code admin} role reach the platform through
 * the definition sync (M4e): explicit permissions, the platform's role-name rules, a dry run that
 * calls nothing.
 */
class AdminDefinitionsTest {

  static final ApplicationCode APP = new ApplicationCode("orders");
  static final List<String> ADMIN_PERMISSIONS =
      List.of(
          "orders:admin:config:view",
          "orders:admin:console:view",
          "orders:admin:event-types:view",
          "orders:admin:roles:view");

  @TempDir Path dir;

  FakePlatform platform;

  @BeforeEach
  void startPlatform() {
    platform = FakePlatform.start();
  }

  @AfterEach
  void stopPlatform() {
    platform.close();
  }

  Running<FlowCatalyst.Service> start(Contributor... extra) {
    App fw =
        App.create(
            "orders",
            AppOptions.builder().configDirectory(dir).environment(Contributor.env(platform)).build());
    var admin = Admin.declare(fw, APP).config();
    var pa = PlatformAdmin.declareEventTypesAndRoles(fw, APP);
    for (Contributor c : extra) {
      c.declare(fw);
    }
    FlowCatalyst.declare(fw);
    return fw.start(
        b -> {
          Routes routes = new Routes();
          admin.mount(b, routes);
          FlowCatalyst.Service fc = FlowCatalyst.builder(b).routes(routes).build();
          pa.mount(routes, fc.client());
          return fc;
        });
  }

  @Test
  void theCatalogHoldsTheAdminPermissionsAndOneAdminRoleGrantingThemExplicitly() {
    try (Running<FlowCatalyst.Service> app = start()) {
      DefinitionCatalog catalog = app.services().catalog();

      assertThat(catalog.permissions()).extracting(Definition.Permission::code).containsExactlyElementsOf(ADMIN_PERMISSIONS);
      assertThat(catalog.roles()).hasSize(1);
      Definition.Role role = catalog.roles().get(0);
      assertThat(role.name()).isEqualTo("admin");
      assertThat(role.displayName()).isEqualTo("Administrator");
      // explicit: the definition sync does not accept a wildcard in a role's permissions
      assertThat(role.permissions()).containsExactlyElementsOf(ADMIN_PERMISSIONS).noneMatch(p -> p.contains("*"));
    }
  }

  @Test
  void theNamesObeyThePlatformsRules() {
    try (Running<FlowCatalyst.Service> app = start()) {
      DefinitionCatalog catalog = app.services().catalog();
      // letters, digits and _.- per segment, colon-separated, no whitespace; the role has no prefix (the platform adds it)
      assertThat(catalog.roles().get(0).name()).matches("[A-Za-z0-9_.-]+");
      assertThat(catalog.permissions()).allSatisfy(p -> assertThat(p.code()).matches("[a-z0-9_-]+(:[a-z0-9_-]+){3}"));
    }
  }

  @Test
  void aDryRunReportsTheAdminRoleAndCallsNothing() {
    try (Running<FlowCatalyst.Service> app = start()) {
      SyncReport report = app.services().sync().run(Mode.DRY_RUN);

      assertThat(platform.syncRequests()).isEmpty();
      assertThat(report.of(Category.ROLES).outcome()).isEqualTo(Outcome.WOULD_SYNC);
      assertThat(report.of(Category.ROLES).codes()).containsExactly("admin");
    }
  }

  @Test
  void applyingSendsTheRoleWithAllAdminPermissions() {
    try (Running<FlowCatalyst.Service> app = start()) {
      app.services().sync().run(Mode.APPLY);

      JsonNode role =
          platform.syncRequests().stream().filter(r -> r.isSyncOf("roles")).findFirst().orElseThrow().json().get("roles").get(0);
      assertThat(role.get("name").asString()).isEqualTo("admin");
      assertThat(role.get("permissions").valueStream().map(JsonNode::asString)).containsExactlyElementsOf(ADMIN_PERMISSIONS);
    }
  }

  @Test
  void anApplicationThatDeclaresItsOwnAdminRoleKeepsIt() {
    Contributor own =
        Contributor.of("own", d -> d.permission("orders:admin:console:view", "Open the admin").role("admin", "orders:admin:console:view"));
    try (Running<FlowCatalyst.Service> app = start(own)) {
      DefinitionCatalog catalog = app.services().catalog();

      assertThat(catalog.roles()).hasSize(1);
      assertThat(catalog.roles().get(0).permissions()).containsExactly("orders:admin:console:view");
      assertThat(catalog.permissions()).hasSize(1);
    }
  }

  @Test
  void withoutAdminSectionsNothingIsAdded() {
    App fw =
        App.create(
            "orders",
            AppOptions.builder().configDirectory(dir).environment(Contributor.env(platform)).build());
    FlowCatalyst.declare(fw);
    try (Running<FlowCatalyst.Service> app = fw.start(b -> FlowCatalyst.builder(b).build())) {
      assertThat(app.services().catalog().roles()).isEmpty();
      assertThat(app.services().catalog().permissions()).isEmpty();
    }
  }
}
