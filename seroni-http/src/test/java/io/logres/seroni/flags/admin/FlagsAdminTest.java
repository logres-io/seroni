package io.logres.seroni.flags.admin;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.admin.Admin;
import io.logres.seroni.admin.AdminSection;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.context.PrincipalKind;
import io.logres.seroni.core.App;
import io.logres.seroni.flags.BoolFlag;
import io.logres.seroni.flags.FakeFlags;
import io.logres.seroni.flags.FlagDefinition.Governance;
import io.logres.seroni.flags.Flags;
import io.logres.seroni.flags.admin.FlagsAdminApi.AdminFlagClientOverrideBody;
import io.logres.seroni.flags.admin.FlagsAdminApi.AdminFlagSimulateBody;
import io.logres.seroni.flags.admin.FlagsAdminApi.AdminFlagSimulateResult;
import io.logres.seroni.flags.admin.FlagsAdminApi.AdminFlagUpdateBody;
import io.logres.seroni.flags.admin.FlagsAdminApi.FlagValue;
import io.logres.seroni.http.HttpException;
import java.time.InstantSource;
import java.util.List;
import java.util.Set;
import org.junit.jupiter.api.Test;

final class FlagsAdminTest {

  private static final ApplicationCode APP = new ApplicationCode("haul");
  private static final BoolFlag OP_FLAG = BoolFlag.of("samples.enabled", false).governance(Governance.OPERATORS_ONLY);
  private static final BoolFlag CLIENT_FLAG =
      BoolFlag.of("haul-link.auto-dispatch", false).governance(Governance.CLIENT_MANAGED);

  @Test
  void operatorsOnlyConflictsCatchManagePermissionAndWildcards() {
    List<AdminSection> sections = List.of(FlagsAdmin.declare(App.create("haul"), APP).section());

    assertThat(
            Admin.operatorsOnlyConflicts(
                sections, List.of(FlagsAdmin.view(APP), FlagsAdmin.manageClient(APP))))
        .isEmpty();

    assertThat(Admin.operatorsOnlyConflicts(sections, List.of(FlagsAdmin.manage(APP))))
        .containsExactly(FlagsAdmin.manage(APP));
    assertThat(Admin.operatorsOnlyConflicts(sections, List.of("haul:admin:flags:*")))
        .containsExactly(FlagsAdmin.manage(APP));
    assertThat(Admin.operatorsOnlyConflicts(sections, List.of("haul:admin:*:*")))
        .containsExactly(FlagsAdmin.manage(APP));
  }

  @Test
  void governanceLockingAndSimulation() {
    FakeFlags fake = new FakeFlags();
    fake.syncDefinitions(List.of(OP_FLAG.definition(), CLIENT_FLAG.definition()));
    Flags flags =
        new Flags(
            List.of(OP_FLAG.definition(), CLIENT_FLAG.definition()),
            fake,
            fake,
            "memory",
            InstantSource.system(),
            null,
            Flags.DEFAULT_POLL_INTERVAL,
            Flags.DEFAULT_STALE_THRESHOLD);
    flags.refresh();
    FlagsAdminService svc = new FlagsAdminService(flags, FlagsAdmin.manage(APP));

    Context clientAdmin =
        Context.of(new ClientId("acme"))
            .withPrincipal(new PrincipalId("prn_CLIENT"), PrincipalKind.USER)
            .withTier("CLIENT")
            .withPermissions(Set.of(FlagsAdmin.view(APP), FlagsAdmin.manageClient(APP)));

    Context operator =
        Context.of(ClientId.PLATFORM)
            .withPrincipal(new PrincipalId("prn_OP"), PrincipalKind.USER)
            .withTier(Context.TIER_ANCHOR)
            .withPermissions(Set.of(FlagsAdmin.view(APP), FlagsAdmin.manageClient(APP), FlagsAdmin.manage(APP)));

    // Client admin only sees CLIENT_MANAGED flag.
    assertThat(svc.list(clientAdmin)).extracting(f -> f.key()).containsExactly(CLIENT_FLAG.key());

    // Client admin can toggle own client.
    svc.setClientOverride(
        clientAdmin,
        CLIENT_FLAG.key(),
        "acme",
        new AdminFlagClientOverrideBody(FlagValue.ofBool(true), true, false, null, false, null));
    assertThat(flags.enabled(Context.of(new ClientId("acme")), CLIENT_FLAG)).isTrue();

    // Cross-client refused.
    assertThatThrownBy(
            () ->
                svc.setClientOverride(
                    clientAdmin,
                    CLIENT_FLAG.key(),
                    "beta",
                    new AdminFlagClientOverrideBody(FlagValue.ofBool(true), true, false, null, false, null)))
        .isInstanceOf(HttpException.class)
        .extracting(e -> ((HttpException) e).code())
        .isEqualTo("CLIENT_FORBIDDEN");

    // Operator locks acme -> client admin blocked with FLAG_LOCKED.
    svc.setClientOverride(
        operator,
        CLIENT_FLAG.key(),
        "acme",
        new AdminFlagClientOverrideBody(FlagValue.ofBool(false), true, false, null, false, true));
    assertThatThrownBy(
            () ->
                svc.setClientOverride(
                    clientAdmin,
                    CLIENT_FLAG.key(),
                    "acme",
                    new AdminFlagClientOverrideBody(FlagValue.ofBool(true), true, false, null, false, null)))
        .isInstanceOf(HttpException.class)
        .extracting(e -> ((HttpException) e).code())
        .isEqualTo("FLAG_LOCKED");

    // Operator kills flag and simulates.
    svc.update(operator, CLIENT_FLAG.key(), new AdminFlagUpdateBody(true, null, false, false, null, false));
    AdminFlagSimulateResult sim =
        svc.simulate(operator, CLIENT_FLAG.key(), new AdminFlagSimulateBody("acme", null, null, null, null, null));
    assertThat(sim.reason()).isEqualTo("KILLED");
    assertThat(sim.value().raw()).isEqualTo(Boolean.FALSE);
  }
}
