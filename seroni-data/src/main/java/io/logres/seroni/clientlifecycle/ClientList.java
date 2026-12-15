package io.logres.seroni.clientlifecycle;

import java.util.List;

/**
 * The list of the admin section.
 *
 * @param items the clients, in order of code
 */
public record ClientList(List<ClientView> items) {

  /** Copies the list. */
  public ClientList {
    items = List.copyOf(items);
  }
}
