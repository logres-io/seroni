package io.logres.seroni.objectstore;

import io.logres.seroni.config.Config;
import io.logres.seroni.config.Secret;
import io.logres.seroni.config.Setting;
import io.logres.seroni.config.SettingStatus;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.App;
import io.logres.seroni.core.LoopOptions;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import java.net.URI;
import java.net.URISyntaxException;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The object stores of an application, by name.
 */
public final class ObjectStores implements AutoCloseable {

  /** The module id. */
  public static final String ID = "object-stores";

  /** The default of {@link #SIGNED_URLS_PATH}. */
  public static final String DEFAULT_SIGNED_PATH = "/object-stores";

  /** The name of the loop that aborts abandoned multipart uploads. */
  public static final String CLEANUP_LOOP = "object-stores-upload-cleanup";

  /** {@code object-stores.signed-urls.key}: the keys that sign the URLs of the memory and folder stores. */
  public static final Setting<Secret> SIGNED_URLS_KEY =
      Setting.secret("object-stores.signed-urls.key")
          .describedAs(
              "The keys that sign the URLs of the memory and folder stores: <kid>:<base64url of 32 to 64 random bytes>,"
                  + " comma-separated, the current key first, then the previous one. Without it each process signs with"
                  + " a random key of its own (allowed only when APP_ENV is local or test).");

  /** {@code object-stores.signed-urls.public-base-url}: where clients reach the application. */
  public static final Setting<String> SIGNED_URLS_PUBLIC_BASE_URL =
      Setting.string("object-stores.signed-urls.public-base-url")
          .describedAs(
              "Where clients reach the application (an absolute URL), for the signed URLs of the memory and folder"
                  + " stores; defaults to auth.public-base-url.");

  /** {@code object-stores.signed-urls.path}: the base path of the signed routes. */
  public static final Setting<String> SIGNED_URLS_PATH =
      Setting.string("object-stores.signed-urls.path")
          .withDefault(DEFAULT_SIGNED_PATH)
          .describedAs("The base path of the signed routes of the memory and folder stores.");

  /** {@code object-stores.uploads.max-age}: an unfinished multipart upload older than this is aborted. */
  public static final Setting<Duration> UPLOADS_MAX_AGE =
      Setting.duration("object-stores.uploads.max-age")
          .withDefault(Duration.ofHours(24))
          .checked(Setting.between(Duration.ofHours(1), Duration.ofHours(168)))
          .describedAs("An unfinished multipart upload older than this is aborted (1h to 168h).");

  /** {@code object-stores.uploads.cleanup-interval}: how often abandoned uploads are looked for. */
  public static final Setting<Duration> UPLOADS_CLEANUP_INTERVAL =
      Setting.duration("object-stores.uploads.cleanup-interval")
          .withDefault(Duration.ofHours(1))
          .checked(Setting.between(Duration.ofMinutes(1), Duration.ofHours(24)))
          .describedAs("How often abandoned uploads are looked for (1m to 24h).");

  private static final Logger LOG = LoggerFactory.getLogger(ObjectStores.class);
  private static final Pattern NAME = Pattern.compile("[a-z][a-z0-9-]*");
  private static final Pattern SIGNED_PATH = Pattern.compile("(/[A-Za-z0-9][A-Za-z0-9._-]*)+");

  /** Factory building one named {@link ObjectStore} during linear boot. */
  @FunctionalInterface
  public interface BootFactory {
    ObjectStore create(String name, Boot boot);
  }

  /** Declares the {@code object-stores} component and its settings on an application. */
  public static void declare(App app) {
    Declarer d = app.module(ID);
    d.claimComponent("object-stores");
    d.declare(SIGNED_URLS_KEY);
    d.declare(SIGNED_URLS_PUBLIC_BASE_URL);
    d.declare(SIGNED_URLS_PATH);
    d.declare(UPLOADS_MAX_AGE);
    d.declare(UPLOADS_CLEANUP_INTERVAL);
  }

  /** Starts a linear builder for {@link ObjectStores}. */
  public static Builder builder(Boot boot) {
    return new Builder(boot);
  }

  /** Linear builder for {@link ObjectStores}. */
  public static final class Builder {
    private final Boot boot;
    private final Map<String, BootFactory> stores = new LinkedHashMap<>();
    private @Nullable String defaultStore;

    private Builder(Boot boot) {
      this.boot = boot;
    }

    public Builder store(String name, ObjectStore store) {
      return storeFactory(name, (n, b) -> store);
    }

    public Builder storeFactory(String name, BootFactory factory) {
      if (!NAME.matcher(name).matches()) {
        throw new IllegalArgumentException(
            "object store name must match [a-z][a-z0-9-]*, was '" + name + "'");
      }
      if (stores.putIfAbsent(name, factory) != null) {
        throw new IllegalArgumentException("object store '" + name + "' is already given");
      }
      return this;
    }

    public Builder store(String name, ObjectStoreFactories.MemoryStore mem) {
      return storeFactory(name, mem::create);
    }

    public Builder store(String name, ObjectStoreFactories.FolderStore folder) {
      return storeFactory(name, folder::create);
    }

    public Builder defaultStore(String name) {
      this.defaultStore = name;
      return this;
    }

    public ObjectStores build() {
      String chosen = defaultStore;
      String names = stores.isEmpty() ? "(none)" : String.join(", ", stores.keySet());
      if (chosen != null && !stores.containsKey(chosen)) {
        throw new IllegalArgumentException(
            "defaultStore '" + chosen + "' is not a store; stores: " + names);
      }
      if (chosen == null && stores.size() == 1) {
        chosen = stores.keySet().iterator().next();
      }
      if (chosen == null && stores.size() > 1) {
        throw new IllegalArgumentException(
            "several object stores (" + names + "): name the default with defaultStore");
      }
      Map<String, ObjectStore> built = new LinkedHashMap<>();
      List<Problem> problems = new ArrayList<>();
      for (Map.Entry<String, BootFactory> e : stores.entrySet()) {
        try {
          ObjectStore store = e.getValue().create(e.getKey(), boot);
          if (store == null) {
            throw new IllegalStateException("the factory returned null");
          }
          built.put(e.getKey(), store);
        } catch (StartupException se) {
          problems.addAll(se.problems());
        } catch (Exception ex) {
          problems.add(
              new Problem(ID, "object store '" + e.getKey() + "'", null, "failed: " + describe(ex), ex));
        }
      }
      UrlSigner signer = null;
      String path = DEFAULT_SIGNED_PATH;
      if (problems.isEmpty()) {
        Config config = boot.config();
        path = config.get(SIGNED_URLS_PATH);
        try {
          signer = createSigner(built, config, boot.clock(), path);
        } catch (IllegalArgumentException | IllegalStateException e) {
          problems.add(Problem.of(ID, "object-stores.signed-urls", String.valueOf(e.getMessage())));
        }
      }
      if (!problems.isEmpty()) {
        for (ObjectStore s : built.values()) {
          if (s instanceof AutoCloseable c) {
            try {
              c.close();
            } catch (Exception ignored) {
              // start-up is failing anyway
            }
          }
        }
        throw new StartupException(problems);
      }
      Map<String, ObjectStore> traced = new LinkedHashMap<>();
      for (Map.Entry<String, ObjectStore> e : built.entrySet()) {
        traced.put(e.getKey(), TracedObjectStore.wrap(e.getValue(), boot.monotonicClock(), boot.metrics()));
      }
      ObjectStores result = new ObjectStores(traced, chosen, signer, path);
      boot.onClose(ID, result);
      registerCleanupLoop(boot, result);
      return result;
    }
  }

  private static @Nullable UrlSigner createSigner(
      Map<String, ObjectStore> built, Config config, InstantSource clock, String path) {
    List<RouteSigned> routed = new ArrayList<>();
    for (ObjectStore s : built.values()) {
      if (s instanceof RouteSigned r) {
        routed.add(r);
      }
    }
    if (routed.isEmpty()) {
      return null;
    }
    String environment = config.environment();
    boolean local = environment.equals("local") || environment.equals("test");
    List<UrlSigner.SigningKey> keys = new ArrayList<>();
    String keyText = config.find(SIGNED_URLS_KEY).map(Secret::reveal).orElse("");
    if (!keyText.isBlank()) {
      try {
        keys.addAll(UrlSigner.parseKeys(keyText));
      } catch (IllegalArgumentException e) {
        throw new IllegalArgumentException(SIGNED_URLS_KEY.key() + ": " + e.getMessage(), e);
      }
    }
    String base = config.find(SIGNED_URLS_PUBLIC_BASE_URL).map(String::strip).orElse("");
    if (base.isEmpty()) {
      for (SettingStatus s : config.statuses()) {
        String value = s.value();
        if (s.key().equals("auth.public-base-url") && value != null) {
          base = value.strip();
          break;
        }
      }
    }
    if (!SIGNED_PATH.matcher(path).matches()) {
      throw new IllegalArgumentException(
          SIGNED_URLS_PATH.key() + ": starts with / and does not end with one, of literal segments: '" + path + "'");
    }
    String routes = "";
    if (!base.isEmpty()) {
      String problem = checkBaseUrl(base, local);
      if (problem != null) {
        throw new IllegalArgumentException(SIGNED_URLS_PUBLIC_BASE_URL.key() + ": " + problem);
      }
      routes = (base.endsWith("/") ? base.substring(0, base.length() - 1) : base) + path;
    }
    if (keys.isEmpty()) {
      if (!routes.isEmpty() && !local) {
        throw new IllegalArgumentException(
            SIGNED_URLS_KEY.key()
                + ": required when APP_ENV is not local or test (it is '"
                + environment
                + "') and a store signs URLs of the application's routes: a process without it would sign with a key"
                + " no other process has");
      }
      keys.add(UrlSigner.randomKey());
      LOG.info(
          "object-stores.signed-urls.key is not set: this process signs the URLs of its memory and folder stores with a"
              + " random key of its own, which no other process can verify");
    }
    UrlSigner signer = new UrlSigner(keys, routes, clock);
    for (RouteSigned r : routed) {
      r.bindSigner(signer);
    }
    return signer;
  }

  private static @Nullable String checkBaseUrl(String raw, boolean local) {
    URI u;
    try {
      u = new URI(raw);
    } catch (URISyntaxException e) {
      return "must be an absolute URL without user, query or fragment";
    }
    if (u.getScheme() == null
        || u.getHost() == null
        || u.getHost().isEmpty()
        || u.getRawUserInfo() != null
        || u.getRawQuery() != null
        || u.getRawFragment() != null) {
      return "must be an absolute URL without user, query or fragment";
    }
    String scheme = u.getScheme();
    if (scheme.equals("https") || (scheme.equals("http") && local)) {
      return null;
    }
    if (scheme.equals("http")) {
      return "must be https (http is allowed only when APP_ENV is local or test)";
    }
    return "must be an https URL";
  }

  private static void registerCleanupLoop(Boot boot, ObjectStores stores) {
    Map<String, Multiparter> cleaned = new LinkedHashMap<>();
    for (String name : stores.names()) {
      if (stores.get(name) instanceof Multiparter m && m.cleansUploads()) {
        cleaned.put(name, m);
      }
    }
    if (cleaned.isEmpty()) {
      return;
    }
    Duration maxAge = boot.config().get(UPLOADS_MAX_AGE);
    Duration interval = boot.config().get(UPLOADS_CLEANUP_INTERVAL);
    InstantSource clock = boot.clock();
    boot.background()
        .loop(
            CLEANUP_LOOP,
            LoopOptions.every(interval).jitter(interval.dividedBy(10)),
            tick -> cleanUploads(cleaned, clock.instant().minus(maxAge)));
  }

  private static void cleanUploads(Map<String, Multiparter> cleaned, Instant before) {
    List<String> failed = new ArrayList<>();
    for (Map.Entry<String, Multiparter> e : cleaned.entrySet()) {
      try {
        int n = e.getValue().abortUploadsBefore(before);
        if (n > 0) {
          LOG.info("aborted abandoned multipart uploads: store={} uploads={}", e.getKey(), n);
        }
      } catch (RuntimeException ex) {
        LOG.warn("abandoned multipart uploads could not be cleaned: store={} error={}", e.getKey(), ex.getMessage());
        failed.add("object store '" + e.getKey() + "': " + ex.getMessage());
      }
    }
    if (!failed.isEmpty()) {
      throw new ObjectStoreException(String.join("; ", failed));
    }
  }

  private static String describe(Throwable t) {
    StringBuilder sb = new StringBuilder();
    Throwable cur = t;
    for (int depth = 0; cur != null && depth < 4; depth++) {
      if (depth > 0) {
        sb.append(" <- ");
      }
      String m = cur.getMessage();
      String first = m == null ? "" : m.lines().findFirst().orElse("");
      sb.append(cur.getClass().getSimpleName());
      if (!first.isEmpty()) {
        sb.append(": ").append(first);
      }
      cur = cur.getCause() == cur ? null : cur.getCause();
    }
    return sb.toString();
  }

  private final Map<String, ObjectStore> stores;
  private final @Nullable String defaultName;
  private final @Nullable UrlSigner signer;
  private final String signedPath;

  ObjectStores(Map<String, ObjectStore> stores, @Nullable String defaultName) {
    this(stores, defaultName, null, DEFAULT_SIGNED_PATH);
  }

  ObjectStores(Map<String, ObjectStore> stores, @Nullable String defaultName, @Nullable UrlSigner signer, String signedPath) {
    this.stores = Collections.unmodifiableMap(new LinkedHashMap<>(stores));
    this.defaultName = defaultName;
    this.signer = signer;
    this.signedPath = signedPath;
  }

  /**
   * A store by name.
   *
   * @param name the name given to {@link ObjectStoresModule.Builder#store}
   * @return the store
   * @throws IllegalArgumentException when there is no such store
   */
  public ObjectStore get(String name) {
    ObjectStore store = stores.get(name);
    if (store == null) {
      throw new IllegalArgumentException(
          "no ObjectStore named '"
              + name
              + "'; known stores: "
              + (stores.isEmpty() ? "(none)" : String.join(", ", stores.keySet())));
    }
    return store;
  }

  /**
   * The default store.
   *
   * @return the store
   * @throws IllegalStateException when none is configured
   */
  public ObjectStore defaultInstance() {
    String name = defaultName;
    if (name == null) {
      throw new IllegalStateException("no ObjectStore is configured");
    }
    return get(name);
  }

  /**
   * The names of every store.
   *
   * @return names, in the order they were added
   */
  public Set<String> names() {
    return stores.keySet();
  }

  /**
   * Checks a request to the signed routes of the {@code memory} and {@code folder} stores
   * (contract section 13.3). {@code framework-objectstore-routes} calls it; an application has no
   * need to.
   *
   * @param method the request's method ({@code HEAD} is verified as {@code GET})
   * @param store the {@code {store}} of its path
   * @param rawQuery its query string, as sent
   * @return what the URL allows, that it has expired, or that it is not a URL this application
   *     signed
   */
  public SignedUrlCheck verifySignedRequest(String method, String store, @Nullable String rawQuery) {
    UrlSigner s = signer;
    if (s == null) {
      return new SignedUrlCheck.Invalid("this application signs no URLs");
    }
    return s.verify(method, store, rawQuery, n -> stores.get(n) instanceof ObjectStore o && o instanceof RouteSigned ? o : null);
  }

  /**
   * The base path of the signed routes ({@code object-stores.signed-urls.path}).
   *
   * @return the path, for example {@code /object-stores}
   */
  public String signedPath() {
    return signedPath;
  }

  /**
   * The largest body a signed write may carry: the largest stream limit among the stores the signed
   * routes serve.
   *
   * @return the limit in bytes, 0 when the routes serve no store
   */
  public long maxSignedBody() {
    long most = 0;
    for (ObjectStore s : stores.values()) {
      if (s instanceof RouteSigned r) {
        most = Math.max(most, r.streamLimit());
      }
    }
    return most;
  }

  /** Closes every store that is {@link AutoCloseable}; a failure is logged and does not stop the rest. */
  @Override
  public void close() {
    for (Map.Entry<String, ObjectStore> e : stores.entrySet()) {
      if (e.getValue() instanceof AutoCloseable closeable) {
        try {
          closeable.close();
        } catch (Exception ex) {
          LOG.warn("closing object store '{}' failed", e.getKey(), ex);
        }
      }
    }
  }
}
