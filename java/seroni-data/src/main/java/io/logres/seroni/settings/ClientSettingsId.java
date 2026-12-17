package io.logres.seroni.settings;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.usecase.AggregateId;

/**
 * The id of a client's settings: the client's code (there is one settings aggregate per client).
 *
 * @param value the client's code
 */
public record ClientSettingsId(String value) implements AggregateId {

  /**
   * The id for a client.
   *
   * @param client the client
   * @return its settings id
   */
  public static ClientSettingsId of(ClientId client) {
    return new ClientSettingsId(client.value());
  }
}
