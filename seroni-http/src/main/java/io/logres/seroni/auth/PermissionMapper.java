package io.logres.seroni.auth;

import io.logres.seroni.context.ApplicationCode;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Turns a principal into the permissions its {@code Context} carries (contract section 7.3).
 * Behaviour in code: the platform's id_token carries roles, not permissions, and only the
 * application knows what its roles mean.
 *
 * <pre>{@code
 * PermissionMapper.scopes().and(PermissionMapper.byRole(Map.of(
 *     "ingestor:operator", Set.of("ingestor:ingestion:view", "ingestor:ingestion:manage"),
 *     "ingestor:viewer", Set.of("ingestor:ingestion:view"))))
 * }</pre>
 */
@FunctionalInterface
public interface PermissionMapper {

  /**
   * The permissions of a principal. Called on every authenticated request, so a change of mapping
   * takes effect at once.
   *
   * @param principal the principal
   * @return the permissions, possibly empty
   */
  Set<String> permissions(Principal principal);

  /**
   * The default: the {@code scope} of a bearer access token. A browser session gets none.
   *
   * @return the mapper
   */
  static PermissionMapper scopes() {
    return Principal::scopes;
  }

  /**
   * Nothing granted.
   *
   * @return the mapper
   */
  static PermissionMapper none() {
    return principal -> Set.of();
  }

  /**
   * Builds a {@link PermissionMapper} from an application's role definitions, prefixing each role
   * name with {@code "<application>:"} (as the platform sends it in tokens) unless it already
   * starts with that prefix. Share one role list between platform sync definitions and request
   * permission mapping so they cannot drift apart.
   *
   * @param application the application code
   * @param roles the role definitions
   * @return the mapper
   */
  static PermissionMapper fromRoles(
      ApplicationCode application, Collection<? extends RoleDefinition> roles) {
    String prefix = application.value() + ":";
    Map<String, Collection<String>> table = new LinkedHashMap<>();
    for (RoleDefinition role : roles) {
      String key = role.name().startsWith(prefix) ? role.name() : prefix + role.name();
      table.put(key, role.permissions());
    }
    return byRole(table);
  }

  /**
   * Varargs overload of {@link #fromRoles(ApplicationCode, Collection)}.
   *
   * @param application the application code
   * @param roles the role definitions
   * @return the mapper
   */
  static PermissionMapper fromRoles(ApplicationCode application, RoleDefinition... roles) {
    return fromRoles(application, List.of(roles));
  }

  /**
   * A table from role name ({@code <application>:<role>}, as the platform sends it) to
   * permissions.
   *
   * @param table the table; copied
   * @return the mapper
   */
  static PermissionMapper byRole(Map<String, ? extends Collection<String>> table) {
    Map<String, Set<String>> copy = new LinkedHashMap<>();
    table.forEach((role, permissions) -> copy.put(role, Set.copyOf(permissions)));
    Map<String, Set<String>> frozen = Map.copyOf(copy);
    return principal -> {
      Set<String> out = new LinkedHashSet<>();
      for (String role : principal.roles()) {
        Set<String> granted = frozen.get(role);
        if (granted != null) {
          out.addAll(granted);
        }
      }
      return out;
    };
  }

  /**
   * The union with another mapping.
   *
   * @param other the other mapping
   * @return the mapper
   */
  default PermissionMapper and(PermissionMapper other) {
    PermissionMapper self = this;
    return principal -> {
      Set<String> out = new LinkedHashSet<>(self.permissions(principal));
      out.addAll(other.permissions(principal));
      return out;
    };
  }
}
