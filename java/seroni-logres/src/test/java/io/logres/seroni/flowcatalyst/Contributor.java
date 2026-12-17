package io.logres.seroni.flowcatalyst;

import io.logres.seroni.core.App;
import java.util.HashMap;
import java.util.Map;
import java.util.function.Consumer;

/** A helper that contributes definitions to an {@link App}, plus environment helpers for {@link FakePlatform}. */
final class Contributor {

  private final String id;
  private final Consumer<Definitions> contribute;

  private Contributor(String id, Consumer<Definitions> contribute) {
    this.id = id;
    this.contribute = contribute;
  }

  static Contributor of(String id, Consumer<Definitions> contribute) {
    return new Contributor(id, contribute);
  }

  void declare(App app) {
    contribute.accept(Definitions.in(app.module(id)));
  }

  /** Environment pointing the module at a fake platform, as application {@code orders}. */
  static Map<String, String> env(FakePlatform platform) {
    Map<String, String> env = new HashMap<>();
    env.put("LOGRES_BASE_URL", platform.baseUrl());
    env.put("LOGRES_APPLICATION", "orders");
    env.put("LOGRES_CLIENT_ID", FakePlatform.CLIENT_ID);
    env.put("LOGRES_CLIENT_SECRET", FakePlatform.CLIENT_SECRET);
    return env;
  }
}
