package io.logres.seroni.usecase;

import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalKind;
import java.util.Objects;
import java.util.Optional;

/** Authorization helpers for use case definitions. */
public final class Authorize {

  /**
   * Declares an operation deliberately open: the use case is authorized for anyone. A use case
   * must still say so; leaving authorization out fails when the use case is defined.
   */
  public static final Check<Object> PUBLIC = (context, command) -> Optional.empty();

  /**
   * Grants only a service principal ({@link #requireService}): for operations that a receiver, a
   * process or a verified inbound webhook runs, never a person or a field worker.
   */
  public static final Check<Object> SERVICE = (context, command) -> requireService(context);

  private Authorize() {}

  /**
   * Grants when the context's principal is a service ({@code PrincipalKind.SERVICE}): the
   * receivers' contexts, and {@code Context.ofService(..)} for an inbound webhook.
   *
   * @param context who is acting
   * @return empty when granted, else an {@code AUTHORIZATION} error {@code SERVICE_REQUIRED}
   */
  public static Optional<UseCaseError> requireService(Context context) {
    return context.principal() != null && context.principalKind() == PrincipalKind.SERVICE
        ? Optional.empty()
        : Optional.of(UseCaseError.authorization("SERVICE_REQUIRED", "Only a service may do this."));
  }

  /**
   * Grants when the context holds {@code permission} ({@link #requirePermission}).
   *
   * <pre>{@code
   * .authorize(Authorize.permission("logistics:shipments:shipment:manage"))
   * }</pre>
   *
   * @param permission the permission
   * @return the check
   */
  public static Check<Object> permission(String permission) {
    Objects.requireNonNull(permission, "permission");
    return (context, command) -> requirePermission(context, permission);
  }

  /**
   * Grants when the context holds {@code permission}. A context without a principal holds none.
   *
   * @param context who is acting
   * @param permission the permission
   * @return empty when granted, else an {@code AUTHORIZATION} error {@code PERMISSION_REQUIRED}
   */
  public static Optional<UseCaseError> requirePermission(Context context, String permission) {
    return context.hasPermission(permission)
        ? Optional.empty()
        : Optional.of(
            UseCaseError.authorization(
                "PERMISSION_REQUIRED", "The permission " + permission + " is required."));
  }
}
