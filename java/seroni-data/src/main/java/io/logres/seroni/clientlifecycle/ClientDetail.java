package io.logres.seroni.clientlifecycle;

import java.util.List;

/**
 * One client with the proofs of its purges.
 *
 * @param client the client's row
 * @param proofs the proofs, newest first
 */
public record ClientDetail(ClientView client, List<PurgeRecord> proofs) {

  /** Copies the list. */
  public ClientDetail {
    proofs = List.copyOf(proofs);
  }
}
