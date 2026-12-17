package io.logres.seroni.database;

import io.logres.seroni.core.Declarer;
import java.util.regex.Pattern;

/**
 * A module's migrations: its module id and the classpath directory holding
 * {@code V<version>__<description>.sql} files.
 *
 * @param module the contributing module's id; the history table is keyed by it
 * @param loader the class loader that can see the directory
 * @param location the classpath directory, for example {@code db/migration/locks}
 */
public record MigrationSet(String module, ClassLoader loader, String location) {

  private static final Pattern LOCATION = Pattern.compile("[A-Za-z0-9._/-]+");

  /** Validates the location. */
  public MigrationSet {
    if (!LOCATION.matcher(location).matches() || location.startsWith("/")) {
      throw new IllegalArgumentException("invalid migration location: " + location);
    }
    location = location.endsWith("/") ? location.substring(0, location.length() - 1) : location;
  }

  /** Contributes a module's migrations through a linear {@link Declarer}. */
  public static void contribute(Declarer declarer, Class<?> owner, String location) {
    ClassLoader loader = owner.getClassLoader();
    if (loader == null) {
      throw new IllegalArgumentException(owner + " has no class loader");
    }
    declarer.contribute(MigrationSet.class, new MigrationSet(declarer.moduleId(), loader, location));
  }
}
