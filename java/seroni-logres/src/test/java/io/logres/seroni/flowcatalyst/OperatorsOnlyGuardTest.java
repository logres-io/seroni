package io.logres.seroni.flowcatalyst;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.admin.Admin;
import io.logres.seroni.admin.AdminSection;
import io.logres.seroni.auth.PermissionMapper;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.flowcatalyst.DefinitionSync.Mode;
import io.logres.seroni.http.NoBody;
import io.logres.seroni.http.Operation;
import io.logres.seroni.http.Outcome;
import io.logres.seroni.http.Routes;
import io.logres.seroni.partitions.admin.PartitionsAdmin;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * A role a client's own administrators may assign (client-managed) must not carry the permission of
 * an operators-only admin section (admin contract section 3a, rules 4 and 6): not in its
 * definition, and not through the application's permission mapping, wildcards included. Start-up
 * refuses it, and so does the sync, before it sends anything.
 */
class OperatorsOnlyGuardTest {

  static final ApplicationCode APP = new ApplicationCode("orders");
  static final String PARTITIONS_VIEW = "orders:admin:partitions:view";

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

  record Done(boolean done) {}

  static final Operation<NoBody, Done> RUN =
      Operation.post("/api/admin/partitions/run", Done.class)
          .id("runPartitions")
          .tag("admin")
          .permission("orders:admin:partitions:manage")
          .operatorsOnly()
          .build();

  interface Extra {
    void declare(App app);

    default void mount(Routes routes) {}
  }

  /** Registers an operators-only section whose permissions are view (the section's) and manage (an operation's). */
  static Extra operatorsSection() {
    return new Extra() {
      @Override
      public void declare(App app) {
        Admin.section(
            app.module("partitions-stand-in"),
            AdminSection.of("partitions", "Partitions", "/admin/partitions", PARTITIONS_VIEW).operatorsOnly().serving(RUN));
      }

      @Override
      public void mount(Routes routes) {
        routes.forModule("partitions-stand-in").bind(RUN, r -> Outcome.ok(new Done(true)));
      }
    };
  }

  /**
   * The real partitions section (its five operations and permissions, as an application declares
   * {@code PartitionsAdmin}), registered without the partitions module behind it: the guard reads
   * the registry, not the handlers.
   */
  static Extra realPartitionsSection() {
    return app -> Admin.section(app.module("partitions-section"), PartitionsAdmin.section(APP));
  }

  static Extra define(Consumer<Definitions> contribute) {
    return app -> Contributor.of("own", contribute).declare(app);
  }

  Running<FlowCatalyst.Service> start(Consumer<FlowCatalyst.Builder> configure, Extra... extra) {
    return startWith(Map.of(), configure, extra);
  }

  Running<FlowCatalyst.Service> startWith(
      Map<String, String> more, Consumer<FlowCatalyst.Builder> configure, Extra... extra) {
    Map<String, String> env = new HashMap<>(Contributor.env(platform));
    env.putAll(more);
    App fw = App.create("orders", AppOptions.builder().configDirectory(dir).environment(env).build());
    var admin = Admin.declare(fw, APP).config();
    for (Extra e : extra) {
      e.declare(fw);
    }
    FlowCatalyst.declare(fw);
    return fw.start(
        b -> {
          Routes routes = new Routes();
          admin.mount(b, routes);
          for (Extra e : extra) {
            e.mount(routes);
          }
          FlowCatalyst.Builder fb = FlowCatalyst.builder(b).routes(routes);
          configure.accept(fb);
          return fb.build();
        });
  }

  static PermissionMapper mapping(String role, String... permissions) {
    return PermissionMapper.byRole(Map.of(role, Set.of(permissions)));
  }

  // ---- the refusals ------------------------------------------------------------------------------

  @Test
  void aClientManagedRoleWithAnOperatorsOnlyPermissionByItsDefinitionFailsStartUp() {
    assertThatThrownBy(
            () ->
                start(
                    fc -> {},
                    operatorsSection(),
                    define(
                        d ->
                            d.permission(PARTITIONS_VIEW, "View partitions")
                                .role(Definition.Role.of("operator", PARTITIONS_VIEW).withClientManaged()))))
        .isInstanceOf(StartupException.class)
        .hasMessageContaining("role 'orders:operator'")
        .hasMessageContaining("client-managed")
        .hasMessageContaining("the role's definition")
        .hasMessageContaining("'" + PARTITIONS_VIEW + "'");
  }

  @Test
  void theManagePermissionAmongOthersIsRefusedToo() {
    assertThatThrownBy(
            () ->
                start(
                    fc -> {},
                    operatorsSection(),
                    define(
                        d ->
                            d.permission("orders:sales:order:read", "Read orders")
                                .permission("orders:admin:partitions:manage", "Manage partitions")
                                .role(
                                    Definition.Role.of("clerk", "orders:sales:order:read", "orders:admin:partitions:manage")
                                        .withClientManaged()))))
        .isInstanceOf(StartupException.class)
        .hasMessageContaining("role 'orders:clerk'")
        .hasMessageContaining("'orders:admin:partitions:manage'");
  }

  @Test
  void theExactPermissionThroughThePermissionMappingIsRefused() {
    Consumer<FlowCatalyst.Builder> fc =
        b -> b.permissionMapping(mapping("orders:operator", "orders:sales:order:read", PARTITIONS_VIEW));

    assertThatThrownBy(
            () ->
                start(
                    fc,
                    operatorsSection(),
                    define(d -> d.role(Definition.Role.of("operator", "orders:sales:order:read").withClientManaged()))))
        .isInstanceOf(StartupException.class)
        .hasMessageContaining("role 'orders:operator'")
        .hasMessageContaining("the application's permission mapping")
        .hasMessageContaining("'" + PARTITIONS_VIEW + "'");
  }

  @Test
  void aWildcardThroughThePermissionMappingIsRefusedForEveryPermissionItGrants() {
    Consumer<FlowCatalyst.Builder> fc = b -> b.permissionMapping(mapping("orders:operator", "orders:admin:*:*"));

    assertThatThrownBy(
            () ->
                start(
                    fc,
                    operatorsSection(),
                    define(d -> d.role(Definition.Role.of("operator", "orders:sales:order:read").withClientManaged()))))
        .isInstanceOf(StartupException.class)
        .hasMessageContaining("role 'orders:operator'")
        .hasMessageContaining("'" + PARTITIONS_VIEW + "'")
        .hasMessageContaining("(through 'orders:admin:*:*')");
  }

  @Test
  void aWildcardOfOneSegmentIsRefused() {
    Consumer<FlowCatalyst.Builder> fc = b -> b.permissionMapping(mapping("orders:operator", "orders:admin:partitions:*"));

    assertThatThrownBy(
            () ->
                start(
                    fc,
                    operatorsSection(),
                    define(d -> d.role(Definition.Role.of("operator", "orders:sales:order:read").withClientManaged()))))
        .isInstanceOf(StartupException.class)
        .hasMessageContaining("'" + PARTITIONS_VIEW + "'")
        .hasMessageContaining("(through 'orders:admin:partitions:*')");
  }

  @Test
  void aDisabledModuleRefusesToo() {
    assertThatThrownBy(
            () ->
                startWith(
                    Map.of("FLOWCATALYST_ENABLED", "false"),
                    fc -> {},
                    operatorsSection(),
                    define(d -> d.role(Definition.Role.of("operator", PARTITIONS_VIEW).withClientManaged()))))
        .isInstanceOf(StartupException.class)
        .hasMessageContaining("'" + PARTITIONS_VIEW + "'");
  }

  // ---- the real partitions section ---------------------------------------------------------------

  @Test
  void theRealPartitionsSectionRefusesAClientManagedRoleThatHoldsItsViewOrManagePermission() {
    for (String permission : new String[] {"orders:admin:partitions:view", "orders:admin:partitions:manage"}) {
      assertThatThrownBy(
              () ->
                  start(
                      fc -> {},
                      realPartitionsSection(),
                      define(d -> d.permission(permission, "Partitions").role(Definition.Role.of("operator", permission).withClientManaged()))))
          .as(permission)
          .isInstanceOf(StartupException.class)
          .hasMessageContaining("role 'orders:operator'")
          .hasMessageContaining("client-managed")
          .hasMessageContaining("'" + permission + "'");
    }
  }

  @Test
  void theRealPartitionsSectionRefusesTheAdminWildcardAndTheSectionWildcardThroughTheMapping() {
    for (String wildcard : new String[] {"orders:admin:*:*", "orders:admin:partitions:*"}) {
      Consumer<FlowCatalyst.Builder> fc = b -> b.permissionMapping(mapping("orders:operator", wildcard));
      assertThatThrownBy(
              () ->
                  start(
                      fc,
                      realPartitionsSection(),
                      define(d -> d.role(Definition.Role.of("operator", "orders:sales:order:read").withClientManaged()))))
          .as(wildcard)
          .isInstanceOf(StartupException.class)
          .hasMessageContaining("role 'orders:operator'")
          .hasMessageContaining("'orders:admin:partitions:view'")
          .hasMessageContaining("'orders:admin:partitions:manage'")
          .hasMessageContaining("(through '" + wildcard + "')");
    }
  }

  @Test
  void theRealPartitionsSectionIsHeldByARoleThatIsNotClientManagedAndBySuggestedAdminRole() {
    Consumer<FlowCatalyst.Builder> fc = b -> b.permissionMapping(mapping("orders:admin", "orders:admin:*:*"));
    try (Running<FlowCatalyst.Service> app =
        start(
            fc,
            realPartitionsSection(),
            define(
                d ->
                    d.permission("orders:admin:partitions:view", "View partitions")
                        .permission("orders:admin:partitions:manage", "Manage partitions")
                        .role(Definition.Role.of("dba", "orders:admin:partitions:view", "orders:admin:partitions:manage"))))) {
      assertThat(app.services().catalog().roles()).extracting(Definition.Role::name).contains("dba", "admin");
    }
  }

  // ---- what may carry them -----------------------------------------------------------------------

  @Test
  void aRoleThatIsNotClientManagedMayHoldThePermissionsAndTheMappingsWildcard() {
    Consumer<FlowCatalyst.Builder> fc =
        b ->
            b.permissionMapping(
                PermissionMapper.byRole(
                    Map.of(
                        "orders:admin", Set.of("orders:admin:*:*"),
                        "orders:operator", Set.of("orders:sales:order:read", "orders:admin:config:view", "orders:admin:console:view"))));
    try (Running<FlowCatalyst.Service> app =
        start(
            fc,
            operatorsSection(),
            define(
                d ->
                    d.permission(PARTITIONS_VIEW, "View partitions")
                        .role(Definition.Role.of("owner", PARTITIONS_VIEW, "orders:admin:partitions:manage"))))) {
      assertThat(app.services().catalog().roles()).extracting(Definition.Role::name).contains("owner", "admin");
    }
  }

  @Test
  void aClientManagedRoleWithOtherPermissionsIncludingAnotherAdminSectionsIsAccepted() {
    Consumer<FlowCatalyst.Builder> fc =
        b ->
            b.permissionMapping(
                PermissionMapper.byRole(
                    Map.of(
                        "orders:admin", Set.of("orders:admin:*:*"),
                        "orders:operator", Set.of("orders:sales:order:read", "orders:admin:config:view", "orders:admin:console:view"))));
    try (Running<FlowCatalyst.Service> app =
        start(
            fc,
            operatorsSection(),
            define(
                d ->
                    d.permission("orders:sales:order:read", "Read orders")
                        .permission("orders:admin:config:view", "View config")
                        .role(Definition.Role.of("operator", "orders:sales:order:read", "orders:admin:config:view").withClientManaged())))) {
      assertThat(app.services().catalog().roles()).extracting(Definition.Role::name).contains("operator");
    }
  }

  @Test
  void theMappingsWildcardBelongsToTheRoleItNamesNotToAClientManagedOne() {
    // the wildcard is the mapping's for orders:admin, not for the client-managed orders:operator
    Consumer<FlowCatalyst.Builder> fc = b -> b.permissionMapping(mapping("orders:admin", "orders:admin:*:*"));
    try (Running<FlowCatalyst.Service> app =
        start(
            fc,
            operatorsSection(),
            define(d -> d.role(Definition.Role.of("operator", "orders:sales:order:read").withClientManaged())))) {
      assertThat(app.services().catalog().roles()).extracting(Definition.Role::name).contains("operator");
    }
  }

  @Test
  void withoutAnOperatorsOnlySectionTheGuardChecksNothing() {
    Consumer<FlowCatalyst.Builder> fc = b -> b.permissionMapping(mapping("orders:operator", "orders:admin:*:*"));
    try (Running<FlowCatalyst.Service> app =
        start(
            fc,
            define(
                d ->
                    d.permission(PARTITIONS_VIEW, "View partitions")
                        .role(Definition.Role.of("operator", PARTITIONS_VIEW).withClientManaged())))) {
      assertThat(app.services().catalog().roles()).extracting(Definition.Role::name).contains("operator");
    }
  }

  // ---- the operators-only area -------------------------------------------------------------------

  /** The area: only the framework's own about section, so console:view is an operators-only permission. */
  Running<FlowCatalyst.Service> startArea(Consumer<FlowCatalyst.Builder> configure, Extra... extra) {
    App fw =
        App.create(
            "orders",
            AppOptions.builder().configDirectory(dir).environment(Contributor.env(platform)).build());
    var admin = Admin.declare(fw, APP, Admin.Option.OPERATORS_ONLY);
    for (Extra e : extra) {
      e.declare(fw);
    }
    FlowCatalyst.declare(fw);
    return fw.start(
        b -> {
          Routes routes = new Routes();
          admin.mount(b, routes);
          for (Extra e : extra) {
            e.mount(routes);
          }
          FlowCatalyst.Builder fb = FlowCatalyst.builder(b).routes(routes);
          configure.accept(fb);
          return fb.build();
        });
  }

  @Test
  void inAnOperatorsOnlyAreaAClientManagedRoleMayNotOpenTheConsole() {
    record Case(String name, Consumer<Definitions> define, PermissionMapper mapping, List<String> want) {}
    List<Case> cases =
        List.of(
            new Case(
                "in the role's definition",
                d ->
                    d.permission("orders:admin:console:view", "Open the admin area")
                        .role(Definition.Role.of("clerk", "orders:admin:console:view").withClientManaged()),
                null,
                List.of("role 'orders:clerk'", "client-managed", "the role's definition", "'orders:admin:console:view'")),
            new Case(
                "through the permission mapping",
                d -> d.role(Definition.Role.of("clerk", "orders:sales:order:read").withClientManaged()),
                mapping("orders:clerk", "orders:sales:order:read", "orders:admin:console:view"),
                List.of("role 'orders:clerk'", "the application's permission mapping", "'orders:admin:console:view'")),
            new Case(
                "through the wildcard in the mapping",
                d -> d.role(Definition.Role.of("clerk", "orders:sales:order:read").withClientManaged()),
                mapping("orders:clerk", "orders:admin:*:*"),
                List.of("role 'orders:clerk'", "'orders:admin:console:view'", "(through 'orders:admin:*:*')")));
    for (Case c : cases) {
      Consumer<FlowCatalyst.Builder> fc = c.mapping() == null ? b -> {} : b -> b.permissionMapping(c.mapping());
      assertThatThrownBy(() -> startArea(fc, define(c.define())))
          .as(c.name())
          .isInstanceOf(StartupException.class)
          .satisfies(e -> c.want().forEach(w -> assertThat(e.getMessage()).as(c.name()).contains(w)));
      // the same role is accepted when the area is not operators-only (today's behaviour)
      try (Running<FlowCatalyst.Service> app = start(fc, define(c.define()))) {
        assertThat(app.services().catalog().roles()).as(c.name()).extracting(Definition.Role::name).contains("clerk");
      }
    }
  }

  @Test
  void theSuggestedRoleMayHoldOperatorsOnlyPermissionsUnderAnyName() {
    for (String name : new String[] {"admin", "platform-operator"}) {
      Consumer<FlowCatalyst.Builder> fc =
          b -> b.adminRoleName(name).permissionMapping(mapping("orders:" + name, "orders:admin:*:*"));
      try (Running<FlowCatalyst.Service> app = startArea(fc)) {
        List<Definition.Role> roles = app.services().catalog().roles();
        assertThat(roles).hasSize(1);
        assertThat(roles.get(0).name()).isEqualTo(name);
        assertThat(roles.get(0).clientManaged()).isFalse();
        assertThat(roles.get(0).permissions()).contains("orders:admin:console:view");
      }
    }
  }

  // ---- the sync ----------------------------------------------------------------------------------

  @Test
  void theSyncRefusesAClientManagedRoleWithAnOperatorsOnlyPermissionAndSendsNothing() {
    List<AdminSection> sections = List.of(AdminSection.of("partitions", "Partitions", "/admin/partitions", PARTITIONS_VIEW).operatorsOnly());
    PermissionMapper wildcard = mapping("orders:clerk", "orders:admin:*:*");
    record Case(String name, Definition.Role role, String want) {}
    List<Case> cases =
        List.of(
            new Case("by definition", Definition.Role.of("operator", PARTITIONS_VIEW).withClientManaged(), "role 'orders:operator'"),
            new Case("by the mapping's wildcard", Definition.Role.of("clerk", "orders:sales:order:read").withClientManaged(), "(through 'orders:admin:*:*')"),
            new Case("not client-managed", Definition.Role.of("clerk", PARTITIONS_VIEW), ""),
            new Case("another permission", Definition.Role.of("operator", "orders:sales:order:read").withClientManaged(), ""));
    for (Case c : cases) {
      DefinitionCatalog catalog =
          DefinitionCatalog.build(
              List.of(new Definitions.Contribution("own", new Definition.Permission(PARTITIONS_VIEW, "x")), new Definitions.Contribution("own", c.role())),
              APP,
              false);
      // a disabled client: past the guard, that is what stops the sync
      DefinitionSync sync = new DefinitionSync(PlatformClient.disabled(), catalog, () -> new JobTargets(null, false, false, "/fc"), new OperatorsOnlyGuard(sections, wildcard, "orders"));
      if (c.want().isEmpty()) {
        assertThatThrownBy(() -> sync.run(Mode.APPLY)).as(c.name()).hasMessageContaining("disabled");
      } else {
        assertThatThrownBy(() -> sync.run(Mode.APPLY))
            .as(c.name())
            .isInstanceOf(IllegalStateException.class)
            .hasMessageContaining("the definitions are not sent")
            .hasMessageContaining(c.want())
            .hasMessageContaining("operators-only");
      }
    }
    assertThat(platform.syncRequests()).isEmpty();
  }
}
