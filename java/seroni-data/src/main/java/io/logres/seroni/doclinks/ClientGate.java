package io.logres.seroni.doclinks;

import io.logres.seroni.context.ClientId;
import java.util.Collection;
import java.util.List;

/**
 * What the route asks about a link's client (contract section 9): which of the clients are {@code
 * ACTIVE}. The client lifecycle's {@code ClientRegistry::onlyActive} is one, so this module does not
 * depend on that one.
 */
@FunctionalInterface
public interface ClientGate {

  /**
   * The clients of {@code clients} that are served.
   *
   * @param clients the clients asked about
   * @return those that are {@code ACTIVE}
   * @throws Exception when the answer cannot be had: the route answers {@code 503} and spends no use
   */
  List<ClientId> onlyActive(Collection<ClientId> clients) throws Exception;
}
