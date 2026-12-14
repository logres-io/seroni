package io.logres.tarva.auth;

class MemorySessionStoreTest extends SessionStoreContract {

  @Override
  protected SessionStore newStore(MutableClock clock) {
    return MemorySessionStore.create(clock);
  }
}
