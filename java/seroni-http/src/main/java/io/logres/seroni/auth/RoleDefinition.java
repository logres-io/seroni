package io.logres.seroni.auth;

import java.util.Collection;

/**
 * One application role's name (without the {@code "<application>:"} prefix, as declared for
 * platform sync) and the permission codes it grants. {@code Definition.Role} in
 * {@code seroni-logres} implements this interface so one role list can drive both
 * platform sync and {@link PermissionMapper#fromRoles}.
 */
public interface RoleDefinition {

  /**
   * Role name without the {@code "<application>:"} prefix (or already prefixed).
   *
   * @return the role name
   */
  String name();

  /**
   * Permission codes granted by this role.
   *
   * @return permission codes
   */
  Collection<String> permissions();
}
