package io.logres.seroni.secrets;

import io.logres.seroni.config.Secret;
import io.logres.seroni.context.ClientId;
import java.util.HashMap;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.locks.ReentrantLock;

/**
 * Keeps secrets in the process: a store that can be written to ({@link SecretWriter}), for tests
 * and for running an application on a laptop. Everything in it is gone when the process ends, so
 * {@link SecretStores#memory} refuses to start it unless {@code APP_ENV} is {@code local} or {@code
 * test}. A test seeds it with {@link #set}, reads what the code under test stored with {@link
 * #lookup}, and may share one store between two applications to stand for two replicas of one
 * service.
 */
public final class MemorySecretStore implements SecretStore, SecretWriter {

  private record Key(String client, String name) {}

  private final ReentrantLock lock = new ReentrantLock();
  private final Map<Key, String> values = new HashMap<>();

  /** An empty store. */
  public MemorySecretStore() {}

  /**
   * Stores a secret, replacing what is there; an empty value removes it.
   *
   * @param client the client
   * @param name the secret's name
   * @param value the value, or empty to remove it
   */
  public void set(ClientId client, String name, String value) {
    Key key = new Key(client.value(), name);
    lock.lock();
    try {
      if (value.isEmpty()) {
        values.remove(key);
      } else {
        values.put(key, value);
      }
    } finally {
      lock.unlock();
    }
  }

  /**
   * Removes a secret.
   *
   * @param client the client
   * @param name the secret's name
   */
  public void delete(ClientId client, String name) {
    set(client, name, "");
  }

  /**
   * What the store holds.
   *
   * @param client the client
   * @param name the secret's name
   * @return the value, or empty when the store holds nothing
   */
  public Optional<Secret> lookup(ClientId client, String name) {
    lock.lock();
    try {
      String value = values.get(new Key(client.value(), name));
      return value == null ? Optional.empty() : Optional.of(Secret.of(value));
    } finally {
      lock.unlock();
    }
  }

  @Override
  public SecretResult find(ClientId client, String name) {
    Names.check(name);
    return lookup(client, name).<SecretResult>map(SecretResult.Found::new).orElseGet(SecretResult.NotFound::new);
  }

  @Override
  public void put(ClientId client, String name, Secret value) {
    Names.check(name);
    set(client, name, value.reveal());
  }

  @Override
  public String toString() {
    return "MemorySecretStore";
  }
}
