package io.logres.seroni.settings;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.core.App;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.MigrationSet;
import java.sql.Connection;
import java.sql.SQLException;

/**
 * Reads a client's setting values (contract section 4). No cache: every call reads the database.
 */
public final class ClientSettingsStore {

  /** The module id; the migration history is keyed by it. */
  public static final String ID = "client-settings";

  private final Database database;

  /** Declares the {@code fw_client_settings} migration on an application for linear assembly. */
  public static void declare(App app) {
    MigrationSet.contribute(
        app.module(ID),
        ClientSettingsStore.class,
        "db/migration/client-settings");
  }

  /** Creates a store over {@code database}. */
  public static ClientSettingsStore create(Database database) {
    return new ClientSettingsStore(database);
  }

  public ClientSettingsStore(Database database) {
    this.database = database;
  }

  /**
   * The client's value of a setting, or the setting's default when the client has none.
   *
   * @param <T> the value type
   * @param client the client
   * @param setting the definition
   * @return the value
   * @throws SQLException on a database error
   * @throws IllegalStateException when the stored value does not decode as the setting's type
   */
  public <T> T get(ClientId client, ClientSetting<T> setting) throws SQLException {
    try (Connection c = database.dataSource().getConnection()) {
      return ClientSettingsRepository.read(c, client).map(s -> s.get(setting)).orElseGet(setting::defaultValue);
    }
  }
}
