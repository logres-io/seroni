package io.logres.seroni.usecase;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.context.PrincipalKind;
import java.util.Optional;
import java.util.Set;
import org.junit.jupiter.api.Test;

class AuthorizeTest {

  private static final String MANAGE = "logistics:shipments:shipment:manage";
  private static final Context NOBODY = Context.of(new ClientId("clt_acme"));
  private static final Context ADA =
      NOBODY.withPrincipal(new PrincipalId("prn_ada"), PrincipalKind.USER);

  @Test
  void aHeldPermissionGrants() throws Exception {
    Context held = ADA.withPermissions(Set.of(MANAGE));
    assertThat(Authorize.permission(MANAGE).check(held, "any command")).isEmpty();
    assertThat(Authorize.requirePermission(held, MANAGE)).isEmpty();
  }

  @Test
  void aMissingPermissionIsRefusedByNameWithOrWithoutAPrincipal() throws Exception {
    for (Context cx : new Context[] {ADA, NOBODY}) {
      Optional<UseCaseError> refused = Authorize.permission(MANAGE).check(cx, "any command");
      assertThat(refused).isPresent();
      assertThat(refused.get().kind()).isEqualTo(ErrorKind.AUTHORIZATION);
      assertThat(refused.get().code()).isEqualTo("PERMISSION_REQUIRED");
      assertThat(refused.get().message())
          .isEqualTo("The permission " + MANAGE + " is required.");
    }
  }
}
