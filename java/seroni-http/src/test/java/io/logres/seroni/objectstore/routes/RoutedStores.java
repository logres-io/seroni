package io.logres.seroni.objectstore.routes;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.http.Http;
import io.logres.seroni.objectstore.ObjectStoreFactories;
import io.logres.seroni.objectstore.ObjectStores;
import java.nio.file.Path;
import java.time.InstantSource;
import java.util.HashMap;
import java.util.Map;
import java.util.function.Consumer;

/** Starts an application with one store, the signed routes and a real server on port 0. */
final class RoutedStores {

  /** The public base URL the tests sign with; requests go to the real server instead. */
  static final String PUBLIC = "http://objects.example.test";

  record Services(ObjectStores stores, Http.Server http) {}

  private RoutedStores() {}

  static Map<String, String> env(String... kv) {
    Map<String, String> env = new HashMap<>();
    env.put("HTTP_PORT", "0");
    env.put("HTTP_HOST", "127.0.0.1");
    env.put("APP_ENV", "test");
    env.put("OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", PUBLIC);
    for (int i = 0; i < kv.length; i += 2) {
      if (kv[i + 1] == null) {
        env.remove(kv[i]);
      } else {
        env.put(kv[i], kv[i + 1]);
      }
    }
    return env;
  }

  static Running<Services> start(
      Path config, String store, ObjectStoreFactories.MemoryStore factory, Map<String, String> env) {
    return start(config, store, factory::create, env, InstantSource.system(), fw -> {});
  }

  static Running<Services> start(
      Path config,
      String store,
      ObjectStoreFactories.MemoryStore factory,
      Map<String, String> env,
      InstantSource clock) {
    return start(config, store, factory::create, env, clock, fw -> {});
  }

  static Running<Services> start(
      Path config,
      String store,
      ObjectStoreFactories.MemoryStore factory,
      Map<String, String> env,
      Consumer<App> more) {
    return start(config, store, factory::create, env, InstantSource.system(), more);
  }

  static Running<Services> start(
      Path config, String store, ObjectStoreFactories.FolderStore factory, Map<String, String> env) {
    return start(config, store, factory::create, env, InstantSource.system(), fw -> {});
  }

  static Running<Services> start(
      Path config, String store, ObjectStores.BootFactory factory, Map<String, String> env) {
    return start(config, store, factory, env, InstantSource.system(), fw -> {});
  }

  static Running<Services> start(
      Path config,
      String store,
      ObjectStores.BootFactory factory,
      Map<String, String> env,
      InstantSource clock,
      Consumer<App> more) {
    App fw =
        App.create(
            "object-stores-test",
            AppOptions.builder()
                .configDirectory(config)
                .environment(env)
                .instantSource(clock)
                .build());
    ObjectStores.declare(fw);
    more.accept(fw);
    Http.declare(fw);
    return fw.start(
        boot -> {
          ObjectStores stores = ObjectStores.builder(boot).storeFactory(store, factory).build();
          Http.Server http = Http.build(boot);
          ObjectRoutes.mount(stores, http.routes());
          return new Services(stores, http);
        });
  }

  /** The URL rewritten to reach the application's server. */
  static String local(Running<Services> app, String url) {
    return url.replace(PUBLIC, "http://127.0.0.1:" + app.services().http().port());
  }
}
