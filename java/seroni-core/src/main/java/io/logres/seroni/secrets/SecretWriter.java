package io.logres.seroni.secrets;

import io.logres.seroni.config.Secret;
import io.logres.seroni.context.ClientId;

/**
 * The optional capability of a {@link SecretStore} that can also store a secret (secrets contract
 * section 4, "Writing a secret"): the platform driver ({@code PlatformSecrets.store()}) and the
 * {@link MemorySecretStore} of tests have it; the {@code env} and {@code file} stores do not. A
 * store is asked for it through {@link SecretResolver#writable} and written through {@link
 * SecretResolver#put}; the cache in front of a store passes both on.
 *
 * <p>It exists for the data-protection module, which stores a client's key ring on the first
 * protected write and replaces it with a marker when the key is destroyed (data-protection contract
 * sections 7 and 8). An application's own credentials are set by an operator, not written through
 * this.
 */
public interface SecretWriter {

  /**
   * Stores a value as the secret {@code name} of the client, replacing whatever is there.
   *
   * @param client the client the caller acts for
   * @param name a name matching {@code [a-z0-9]+(-[a-z0-9]+)*}
   * @param value the value, never empty
   * @throws SecretStoreException when the store could not be written; the message carries no value.
   *     After a failure the caller must not assume the old value is still there
   */
  void put(ClientId client, String name, Secret value);
}
