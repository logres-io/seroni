package io.logres.seroni.ui;

import gg.jte.Content;
import io.logres.seroni.context.Context;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.Response;
import io.logres.seroni.http.RouteOptions;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.datastar.Datastar;
import io.logres.seroni.ui.i18n.Bundle;
import io.logres.seroni.ui.i18n.LocaleResolver;
import io.logres.seroni.ui.i18n.Messages;
import io.logres.seroni.ui.kit.Kit;
import io.logres.seroni.ui.kit.Markup;
import io.logres.seroni.ui.kit.Nav;
import io.logres.seroni.ui.kit.Props;
import io.logres.seroni.ui.kit.Theme;
import io.logres.seroni.ui.theme.ThemeFile;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.function.Function;
import java.util.function.UnaryOperator;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The view response helper: one page template answers a browser navigation with a full HTML
 * document and a Datastar request with an element patch of the same content, so a link, a form post
 * and a live update all use one template.
 *
 * <pre>{@code
 * Views views = Views.builder(assets).titleSuffix(" - Orders").shell(r -> shellFor(r)).build();
 * routes.get("/orders", r -> views.page(r, "Orders", ordersPage(listing(r))));
 * }</pre>
 *
 * <p>The page content is wrapped in {@code <div id="fw-page">}. A navigation gets the document
 * (head with the stylesheet and Datastar, the app shell when the builder has one, the flash stack,
 * then the content) with the page policy ({@link ViewCsp}) and security headers; a request that
 * carries {@code Datastar-Request: true} gets a {@code text/event-stream} whose one patch morphs
 * {@code #fw-page}. A Datastar answer is always {@code 200} (Datastar applies no other status).
 */
public final class Views {

  /** The id of the element the page content is wrapped in; a Datastar page answer morphs it. */
  public static final String PAGE_ID = "fw-page";

  /** The id of the flash stack in the shell. */
  public static final String FLASH_STACK_ID = "flash-stack";

  /**
   * The cookie that carries a flash message across a redirect (contract section 9). It holds a
   * key, never message text: the application maps keys to messages in code ({@link
   * Builder#flash}).
   */
  public static final String FLASH_COOKIE = "fw_flash";

  /**
   * The path of a client's stylesheet (contract section 18 rule 10), under the assets' prefix. Its
   * route ({@link #register}) finds the client from the request's own context.
   */
  public static final String CLIENT_THEME_PATH = UiAssets.PREFIX + "client/theme.css";

  private static final Logger LOG = LoggerFactory.getLogger(Views.class);

  private static final int FLASH_MAX_AGE_SECONDS = 60;
  private static final Pattern FLASH_KEY = Pattern.compile("[a-z0-9-]{1,64}");

  /** The asset name of the island that defines the {@code <fc-push>} element. */
  public static final String PUSH_SCRIPT = "fc-push.js";

  private final UiAssets assets;
  private final String titleSuffix;
  private final @Nullable Function<Request, Props.AppShell> shell;
  private final @Nullable String loginPath;
  private final String loginParam;
  private final Map<String, Props.FlashMessage> flashes;
  private final boolean plainCookies;
  private final String csp;
  private final @Nullable String pushGateway;
  private final boolean pushGatewayLoopback;
  private final List<String> documentScripts;
  private final LocaleResolver locales;
  private final Bundle bundle;
  private final List<String> themeUrls;
  private final @Nullable ClientThemeSource clientTheme;

  private Views(Builder b) {
    this.locales = b.locales;
    this.bundle = b.bundle;
    this.assets = b.assets;
    this.titleSuffix = b.titleSuffix;
    this.shell = b.shell;
    this.loginPath = b.loginPath;
    this.loginParam = b.loginParam;
    this.flashes = Map.copyOf(b.flashes);
    this.plainCookies = b.plainCookies;
    List<String> connectSources = new ArrayList<>(b.connectSources);
    List<String> documentScripts = new ArrayList<>(b.documentScripts);
    String gateway = pushGateway(b, connectSources, documentScripts);
    this.pushGateway = gateway;
    this.pushGatewayLoopback = gateway != null && Props.PushListener.loopbackGatewayOrigin(gateway) != null;
    this.csp = ViewCsp.policy(b.scriptHashes, b.imageSources, connectSources, b.loopbackConnectSources);
    scriptUrls(documentScripts); // refuses a name that is not a JavaScript asset
    this.documentScripts = List.copyOf(documentScripts);
    String theme = b.theme;
    if (theme != null) {
      byte[] css = b.assets.content(theme);
      if (css == null || !theme.endsWith(".css")) {
        throw new IllegalArgumentException(
            "theme " + Markup.escape(theme) + " is not a CSS asset (assets: " + b.assets.names() + ")");
      }
      try {
        ThemeFile.check(new String(css, StandardCharsets.UTF_8));
      } catch (IllegalArgumentException e) {
        throw new IllegalArgumentException("theme " + theme + ": " + e.getMessage(), e);
      }
      this.themeUrls = List.of(b.assets.url(theme));
    } else {
      this.themeUrls = List.of();
    }
    this.clientTheme = b.clientTheme;
  }

  /**
   * Checks the configured push gateway ({@link Builder#pushGateway}) and, for a usable one, adds
   * its origin to the connect sources and {@code fc-push.js} to the scripts of every document.
   *
   * @return the gateway's base URL, or null when there is none
   */
  private static @Nullable String pushGateway(Builder b, List<String> connectSources, List<String> documentScripts) {
    String gateway = b.pushGateway;
    if (gateway == null || gateway.isEmpty()) {
      return null;
    }
    String origin = Props.PushListener.gatewayOrigin(gateway);
    String loopbackOrigin = Props.PushListener.loopbackGatewayOrigin(gateway);
    boolean local = b.loopbackConnectSources;
    if (origin == null && loopbackOrigin != null) {
      if (!local) {
        throw new IllegalArgumentException(
            "a plain-http push gateway on a loopback host is for the local and test environments only; "
                + "the push gateway must be https://host[:port] followed by path segments, for example https://platform.example.com/api");
      }
      origin = loopbackOrigin;
    }
    if (origin == null) {
      if (local && gateway.startsWith("http://") && Props.PushListener.gatewayOrigin("https://" + gateway.substring("http://".length())) != null) {
        LOG.warn(
            "ui: the push gateway is plain http on a host that is not localhost or 127.0.0.1, which the page policy does not allow;"
                + " pages use the polling bridge");
        return null;
      }
      throw new IllegalArgumentException(
          "the push gateway must be https://host[:port] followed by path segments, for example https://platform.example.com/api"
              + (local
                  ? ", or in local and test http://localhost[:port] or http://127.0.0.1[:port] followed by path segments (write [::1] as localhost)"
                  : ""));
    }
    // the element may be patched into any page, so every document loads its script, and the policy
    // lets a script reach the gateway's origin and nothing else
    connectSources.add(origin);
    documentScripts.add(PUSH_SCRIPT);
    return gateway;
  }

  /**
   * Starts a builder.
   *
   * @param assets the assets the pages reference
   * @return the builder
   */
  public static Builder builder(UiAssets assets) {
    return new Builder(assets);
  }

  /** Builds {@link Views}. */
  public static final class Builder {
    private final UiAssets assets;
    private String titleSuffix = "";
    private @Nullable Function<Request, Props.AppShell> shell;
    private @Nullable String loginPath;
    private String loginParam = Props.Document.DEFAULT_LOGIN_PARAM;
    private final Map<String, Props.FlashMessage> flashes = new LinkedHashMap<>();
    private boolean plainCookies;
    private final List<String> scriptHashes = new ArrayList<>();
    private final List<String> imageSources = new ArrayList<>();
    private final List<String> connectSources = new ArrayList<>();
    private final List<String> documentScripts = new ArrayList<>();
    private @Nullable String pushGateway;
    private boolean loopbackConnectSources;
    private LocaleResolver locales = LocaleResolver.englishOnly();
    private Bundle bundle = Bundle.kit();
    private @Nullable String theme;
    private @Nullable ClientThemeSource clientTheme;

    private Builder(UiAssets assets) {
      this.assets = assets;
    }

    /**
     * Text appended to every page title.
     *
     * @param suffix for example {@code " - Orders"}
     * @return this
     */
    public Builder titleSuffix(String suffix) {
      this.titleSuffix = suffix;
      return this;
    }

    /**
     * Wraps pages in the app shell (sidebar, user menu, top bar) built from the request.
     *
     * @param shell the shell for a request
     * @return this
     */
    public Builder shell(Function<Request, Props.AppShell> shell) {
      this.shell = shell;
      return this;
    }

    /**
     * Sends a user whose session expired (a Datastar action answered 401) to this local path, with
     * {@code ?returnTo=} the current page (sessions contract 4.1).
     *
     * @param path for example {@code /auth/login}
     * @return this
     * @throws IllegalArgumentException unless the path matches {@code /[A-Za-z0-9/_-]*} and does
     *     not start with {@code //}
     */
    public Builder sessionExpiredLogin(String path) {
      return sessionExpiredLogin(path, Props.Document.DEFAULT_LOGIN_PARAM);
    }

    /**
     * As {@link #sessionExpiredLogin(String)}, naming the query parameter that carries the page to
     * return to, for an application whose own sign-in uses another one.
     *
     * @param path for example {@code /auth/login}
     * @param param starts with a letter, then letters, digits and {@code _}
     * @return this
     * @throws IllegalArgumentException for a path or parameter that is not plain
     */
    public Builder sessionExpiredLogin(String path, String param) {
      this.loginPath = Markup.path(path);
      this.loginParam = Props.Document.loginParam(param);
      return this;
    }

    /**
     * Registers the message a flash key stands for (contract section 9). The cookie carries only
     * the key, so no request data is ever rendered as a message.
     *
     * @param key {@code [a-z0-9-]{1,64}}
     * @param message the message shown on the next document (its kind is success, info, warn or
     *     error)
     * @return this
     * @throws IllegalArgumentException for a key that does not match, or an unknown kind
     */
    public Builder flash(String key, Props.FlashMessage message) {
      if (!FLASH_KEY.matcher(key).matches()) {
        throw new IllegalArgumentException("a flash key must match [a-z0-9-]{1,64}");
      }
      io.logres.seroni.ui.kit.Flash.kind(message.kind());
      this.flashes.put(key, message);
      return this;
    }

    /**
     * Resolves the locale of every request the views render (contract i18n.md section 3): the
     * document's {@code lang} and the kit's texts follow it. Without this, pages are English.
     *
     * @param locales the resolver, with the languages the application supports
     * @return this
     */
    public Builder locales(LocaleResolver locales) {
      this.locales = locales;
      return this;
    }

    /**
     * The catalogs the pages use: the kit's, with the application's layered on top ({@link
     * Bundle#with}). Default: the kit's own.
     *
     * @param bundle the bundle
     * @return this
     */
    public Builder catalogs(Bundle bundle) {
      this.bundle = bundle;
      return this;
    }

    /**
     * Lets the flash cookie go without {@code Secure}. Only for an application running over plain
     * HTTP in local or test (the same condition as an {@code http://} public base URL): this
     * module cannot see the connection (TLS ends in front of the server), so without this call the
     * cookie is always {@code Secure}.
     *
     * @return this
     */
    public Builder plainHttpCookies() {
      this.plainCookies = true;
      return this;
    }

    /**
     * Allows an inline script of the application by its hash. The module itself uses none.
     *
     * @param hash {@code sha256-...}, without quotes
     * @return this
     */
    public Builder scriptHash(String hash) {
      this.scriptHashes.add(hash);
      return this;
    }

    /**
     * Lets pages load images from another host, for example a map's tile server: the source is
     * added to the policy's {@code img-src} after {@code 'self' data:} (contract section 6 rule 1,
     * amended 2026-11-12). Nothing else in the policy changes. Call it once per host; a host given
     * twice appears once, where it was first given.
     *
     * @param source an {@code https} origin, {@code https://host} or {@code https://host:port},
     *     optionally with one leading wildcard label ({@code https://*.example.org}), with nothing
     *     after the host or port; checked by {@link #build()} ({@link ViewCsp#policy(List, List)})
     * @return this
     */
    public Builder imageSource(String source) {
      this.imageSources.add(source);
      return this;
    }

    /**
     * Lets a script of a page send requests to another host: the source is added to the policy's
     * {@code connect-src} after {@code 'self'} (contract section 6 rule 1, amended 2026-12-18).
     * The one use the module has for it is the platform's push gateway, which {@link
     * #pushGateway} adds itself. Call it once per host; a host given twice appears once, where it
     * was first given. Nothing else in the policy changes.
     *
     * @param source an {@code https} origin, as {@link #imageSource} takes; with {@link
     *     #loopbackConnectSources()} a plain-{@code http} origin on {@code localhost} or {@code
     *     127.0.0.1} too; checked by {@link #build()} ({@link ViewCsp#policy(List, List, List)})
     * @return this
     */
    public Builder connectSource(String source) {
      this.connectSources.add(source);
      return this;
    }

    /**
     * Says the application runs in local or test, where the platform may be on the developer's own
     * machine: the page policy then also takes a plain-{@code http} connect source on {@code
     * localhost} or {@code 127.0.0.1} ({@link #connectSource}, and the gateway of {@link
     * #pushGateway}). Nothing here reads the environment: the application's wiring calls this, as
     * it calls {@link #plainHttpCookies()}, from its own environment and never in a deployed one.
     *
     * @return this
     */
    public Builder loopbackConnectSources() {
      this.loopbackConnectSources = true;
      return this;
    }

    /**
     * Lists an island script that every document loads, by asset name, after Datastar and before a
     * page's own: for an element that a patch may add to any page. {@link #pushGateway} lists
     * {@code fc-push.js} this way.
     *
     * @param assetName a JavaScript asset of {@link UiAssets}, for example {@code fc-push.js}
     * @return this
     */
    public Builder documentScript(String assetName) {
      this.documentScripts.add(assetName);
      return this;
    }

    /**
     * Tells the views where the platform's push gateway is, so pages can update the moment a push
     * arrives (server-rendered-ui contract section 21): the gateway's public base URL, {@code
     * {platform}/api}, as the browser reaches it ({@code PlatformClient.pushBaseUrl()} in {@code
     * seroni-logres} gives the configured one; this module does not depend on it, so the
     * application passes the value). {@link #build()} adds the gateway's origin to the page
     * policy's {@code connect-src} and loads {@code fc-push.js} in every document. Null or empty is
     * no gateway: pages then stay live through the polling bridge ({@link PushLive}).
     *
     * <p>The URL is {@code https://host[:port]} followed by path segments, lower case, with no
     * wildcard, user-info, query, fragment or trailing slash; anything else fails {@link
     * #build()}. For a platform on a developer's own machine, when {@link
     * #loopbackConnectSources()} says the environment is local or test: a plain-{@code http} URL on
     * {@code localhost} or {@code 127.0.0.1} ({@code [::1]} is written as {@code localhost}) is a
     * gateway like any other, with its origin in the policy; a plain-{@code http} URL on any other
     * host cannot be one, so {@link #build()} logs one warning and goes on without a gateway.
     * Without {@link #loopbackConnectSources()} any plain-{@code http} URL fails {@link #build()}.
     *
     * <p>The gateway answers a browser only from an origin in the platform's allowed origins: an
     * operator adds the service's origin there. Nothing registers it.
     *
     * @param baseUrl the gateway's base URL, or null or empty for none
     * @return this
     */
    public Builder pushGateway(@Nullable String baseUrl) {
      this.pushGateway = baseUrl;
      return this;
    }

    /**
     * Links the application's theme, one CSS file of design token values added to the assets with
     * {@link UiAssets#withFile}, after the kit's stylesheet (contract server-rendered-ui.md section
     * 18 rules 7 and 8). {@link #build()} checks it with {@link ThemeFile#check}.
     *
     * @param assetName the file's asset name, for example {@code app-theme.css}
     * @return this
     */
    public Builder theme(String assetName) {
      this.theme = assetName;
      return this;
    }

    /**
     * Lets each client override token values and the shell's logo (contract section 18 rules 9 to
     * 12). A document of a route that resolved a context, whose client's theme has tokens, links
     * the client's stylesheet ({@link #CLIENT_THEME_PATH} with {@code ?v=} its version) after every
     * other stylesheet; the application registers its route with {@link Views#register}. A
     * client's brand fills the kit's shell when the shell's props have none. A failing source and a
     * theme that fails {@link ClientTheme#problem()} drop the override (the page renders with the
     * application's theme) and are logged without the values. Without this nothing is called and
     * documents are unchanged.
     *
     * @param source the theme of the context's client
     * @return this
     */
    public Builder clientTheme(ClientThemeSource source) {
      this.clientTheme = source;
      return this;
    }

    /**
     * Builds the helper.
     *
     * @return the views
     * @throws IllegalArgumentException for a malformed script hash, image source, connect source or
     *     push gateway, for a document script that is not a JavaScript asset, and for a theme
     *     that is not a CSS asset or fails {@link ThemeFile#check} (naming the line and the rule)
     */
    public Views build() {
      return new Views(this);
    }
  }

  /**
   * The push gateway's base URL the views were built with ({@link Builder#pushGateway}).
   *
   * @return the URL, empty when there is no gateway
   */
  public Optional<String> pushGateway() {
    return Optional.ofNullable(pushGateway);
  }

  /**
   * Whether the push gateway is a plain-{@code http} loopback one ({@link
   * Builder#loopbackConnectSources()}): the listeners then carry {@code allowLoopback}.
   *
   * @return true for a loopback gateway
   */
  boolean pushGatewayLoopback() {
    return pushGatewayLoopback;
  }

  /**
   * The messages for a request: its resolved locale over the views' catalogs. An application
   * translating its own texts in a handler uses {@code views.messages(request).t(key)}.
   *
   * @param request the request
   * @return the messages
   */
  public Messages messages(Request request) {
    return bundle.messages(locales.resolve(request));
  }

  /**
   * The assets the pages reference (the stylesheet, Datastar, the icon sprite).
   *
   * @return the assets
   */
  public UiAssets assets() {
    return assets;
  }

  /**
   * Whether the request came from a Datastar action.
   *
   * @param request the request
   * @return true when it carries {@code Datastar-Request: true}
   */
  public static boolean isDatastar(Request request) {
    return "true".equalsIgnoreCase(request.header("Datastar-Request"));
  }

  /**
   * A page: the full document for a navigation, a patch of {@code #fw-page} for a Datastar request.
   *
   * @param request the request
   * @param title the page title (without the suffix)
   * @param content the page content
   * @return the response
   */
  public Response page(Request request, String title, Content content) {
    return page(request, 200, title, content);
  }

  /**
   * A page with a status for the navigation case (a re-rendered form is {@code 422}); a Datastar
   * answer is {@code 200} whatever the status.
   *
   * @param request the request
   * @param status the status of the full document
   * @param title the page title (without the suffix)
   * @param content the page content
   * @return the response
   */
  public Response page(Request request, int status, String title, Content content) {
    return page(request, status, title, content, List.of());
  }

  /**
   * A page with flash messages rendered into its flash stack (the flash after a redirect: map a
   * fixed key to text on the server, never render text from the request). A Datastar answer ignores
   * them; patch a message with {@link Patches#flash}.
   *
   * @param request the request
   * @param status the status of the full document
   * @param title the page title (without the suffix)
   * @param content the page content
   * @param flashes the messages to show
   * @return the response
   */
  public Response page(
      Request request, int status, String title, Content content, List<Props.FlashMessage> flashes) {
    return page(request, status, title, content, flashes, List.of());
  }

  /**
   * A page that uses island scripts (the code editor, the diagram): each name becomes a {@code
   * <script type="module">} in the head of the document, after Datastar. A Datastar answer ignores
   * them (the document already loaded them). Those two scripts write a {@code <style>} element, so
   * the policy of a document with one of them allows inline styles.
   *
   * @param request the request
   * @param status the status of the full document
   * @param title the page title (without the suffix)
   * @param content the page content
   * @param flashes the messages to show, after the one a flash cookie carried
   * @param scripts asset names such as {@code fc-code-editor.js}; each must be a JavaScript asset
   *     of {@link UiAssets}
   * @return the response
   * @throws IllegalArgumentException for a name that is not a JavaScript asset
   */
  public Response page(
      Request request,
      int status,
      String title,
      Content content,
      List<Props.FlashMessage> flashes,
      List<String> scripts) {
    return page(request, status, title, content, flashes, scripts, UnaryOperator.identity());
  }

  /**
   * A page whose shell is edited for this page only (server-rendered UI contract section 19): the
   * edit gets what the application's shell function answered for the request, before the theme is
   * filled in, and answers the props to draw. Without a shell it is not called; a Datastar answer
   * patches {@code #fw-page} only, so it is not called either. The admin pages use it to put their
   * navigation in the application's shell.
   *
   * @param request the request
   * @param status the status of the full document
   * @param title the page title (without the suffix)
   * @param content the page content
   * @param flashes the messages to show, after the one a flash cookie carried
   * @param scripts asset names of island scripts, as {@link #page(Request, int, String, Content,
   *     List, List)}
   * @param shellEdit the edit of the shell's props
   * @return the response
   * @throws IllegalArgumentException for a name that is not a JavaScript asset
   */
  public Response page(
      Request request,
      int status,
      String title,
      Content content,
      List<Props.FlashMessage> flashes,
      List<String> scripts,
      UnaryOperator<Props.AppShell> shellEdit) {
    Objects.requireNonNull(shellEdit);
    List<String> urls = scriptUrls(java.util.stream.Stream.concat(documentScripts.stream(), scripts.stream()).toList());
    Content wrapped = wrap(content);
    if (isDatastar(request)) {
      return stream(request, patches -> patches.outer(wrapped));
    }
    return document(request, status, title, wrapped, flashes, urls, shellEdit);
  }

  /** The page policy of a document with the scripts at these URLs. */
  private String policyFor(List<String> scriptUrls) {
    boolean styled = ViewCsp.STYLE_SCRIPTS.stream().anyMatch(s -> scriptUrls.contains(assets.url(s)));
    return styled ? ViewCsp.withInlineStyles(csp) : csp;
  }

  /** The URLs of the named island scripts; Datastar and repeats are loaded once. */
  private List<String> scriptUrls(List<String> names) {
    List<String> urls = new ArrayList<>();
    for (String name : names) {
      if (!name.endsWith(".js") || !assets.names().contains(name)) {
        throw new IllegalArgumentException(
            "script " + Markup.escape(name) + " is not a JavaScript asset (assets: " + assets.names() + ")");
      }
      String url = assets.url(name);
      if (!name.equals("datastar.js") && !urls.contains(url)) {
        urls.add(url);
      }
    }
    return urls;
  }

  // ---- flash after a redirect (contract section 9) ------------------------------------------------

  /**
   * Queues the message registered under the key for the next document this browser is sent: adds the
   * {@code fw_flash} cookie to the response (call it on the {@code 303}). The key is a programming
   * constant, never request data.
   *
   * @param response the response to add the cookie to
   * @param key a key registered with {@link Builder#flash}
   * @return the response with the cookie
   * @throws IllegalArgumentException for a key that is not {@code [a-z0-9-]{1,64}} or was not
   *     registered: it would render nothing, so a typo is refused instead of skipped
   */
  public Response setFlash(Response response, String key) {
    if (!FLASH_KEY.matcher(key).matches()) {
      throw new IllegalArgumentException("a flash key must match [a-z0-9-]{1,64}");
    }
    if (!flashes.containsKey(key)) {
      throw new IllegalArgumentException("flash key " + Markup.escape(key) + " is not registered (Views.Builder.flash)");
    }
    return response.addHeader("Set-Cookie", flashCookie(key, FLASH_MAX_AGE_SECONDS));
  }

  /**
   * Answers a native form post that succeeded: {@code 303} to a local path, carrying the flash with
   * this key when it is not null. A Datastar request cannot follow a {@code 303} the way a browser
   * does, so it gets the same outcome as an answer: the flash cookie and a stream with a {@link
   * Patches#redirect} patch (status {@code 200}).
   *
   * @param request the request
   * @param path a local path (contract section 8 rule 3), query allowed
   * @param flashKey a key registered with {@link Builder#flash}, or null for none
   * @return the response
   * @throws IllegalArgumentException for a path that is not local, or a key that is not registered;
   *     nothing is sent
   */
  public Response seeOther(Request request, String path, @Nullable String flashKey) {
    Markup.localPath(path);
    Response answer =
        isDatastar(request) ? stream(request, patches -> patches.redirect(path)) : Response.seeOther(path);
    return flashKey == null ? answer : setFlash(answer, flashKey);
  }

  /** The {@code Set-Cookie} value: {@code Secure} unless the application said plain HTTP is acceptable. */
  private String flashCookie(String value, int maxAge) {
    return FLASH_COOKIE + "=" + value + "; Path=/; Max-Age=" + maxAge + "; HttpOnly; SameSite=Lax" + (plainCookies ? "" : "; Secure");
  }

  /**
   * A Datastar answer from a callback that writes patches.
   *
   * @param request the request
   * @param events the callback
   * @return the streamed response
   */
  public Response stream(Request request, Events events) {
    Messages messages = messages(request);
    return Datastar.stream(
        request,
        sse ->
            Messages.where(
                messages,
                () -> {
                  events.run(new Patches(sse, FLASH_STACK_ID));
                  return null;
                }));
  }

  /** Writes the patches of one answer. */
  @FunctionalInterface
  public interface Events {
    /**
     * Writes patches.
     *
     * @param patches the answer
     * @throws Exception any failure; it is logged and ends the stream
     */
    void run(Patches patches) throws Exception;
  }

  private static Content flashStack(List<Props.FlashMessage> flashes) {
    Content messages =
        out -> {
          for (Props.FlashMessage m : flashes) {
            Kit.flashMessage(m).writeTo(out);
          }
        };
    return Kit.flashStack(new Props.FlashStack(FLASH_STACK_ID), messages);
  }

  static Content wrap(Content content) {
    return output -> {
      output.writeContent("<div id=\"" + PAGE_ID + "\">");
      content.writeTo(output);
      output.writeContent("</div>");
    };
  }

  private Response document(
      Request request,
      int status,
      String title,
      Content wrapped,
      List<Props.FlashMessage> pageFlashes,
      List<String> scripts,
      UnaryOperator<Props.AppShell> shellEdit) {
    Map<String, String> cookies = cookies(request.header("Cookie"));
    // the message the flash cookie's key names (none for an unknown or malformed key); the cookie is cleared either way
    String flashKey = cookies.get(FLASH_COOKIE);
    List<Props.FlashMessage> flashes = new ArrayList<>();
    Messages messages = messages(request);
    if (flashKey != null && FLASH_KEY.matcher(flashKey).matches() && this.flashes.containsKey(flashKey)) {
      flashes.add(localize(messages, flashKey, this.flashes.get(flashKey)));
    }
    flashes.addAll(pageFlashes);
    String theme = Theme.normalize(cookies.get(Theme.THEME_COOKIE));
    boolean dark =
        theme.equals("dark") || (theme.equals("system") && "dark".equals(cookies.get(Theme.SCHEME_COOKIE)));
    Map<String, Object> shellAttrs = Map.of();
    ClientTheme client = clientThemeFor(request);
    List<String> stylesheets = new ArrayList<>(themeUrls);
    if (!client.tokens().isEmpty()) {
      stylesheets.add(CLIENT_THEME_PATH + "?v=" + version(client.tokens().css())[0]);
    }
    Content body;
    if (shell != null) {
      shellAttrs = Theme.shellHtmlAttrs("collapsed".equals(cookies.get(Theme.SIDEBAR_COOKIE)));
      Props.AppShell s = shellEdit.apply(shell.apply(request));
      Content inside =
          out -> {
            flashStack(flashes).writeTo(out);
            wrapped.writeTo(out);
          };
      Props.AppShell withTheme =
          new Props.AppShell(
              s.logoHref(),
              s.nav(),
              s.navOpen() != null && !s.navOpen().isEmpty()
                  ? s.navOpen()
                  : Nav.openFromCookie(cookies.get(Nav.COOKIE)),
              s.navScroll() != 0 ? s.navScroll() : Nav.scrollFromCookie(cookies.get(Nav.SCROLL_COOKIE)),
              s.user(),
              s.version(),
              s.profileHref(),
              s.resetPasswordHref(),
              s.signOutAction(),
              s.signOutAttrs(),
              s.theme() != null ? s.theme() : theme,
              s.brand() != null ? s.brand() : client.brand());
      body = Kit.appShell(withTheme, inside);
    } else {
      body =
          out -> {
            out.writeContent("<main class=\"mx-auto max-w-xl p-[24px]\">");
            flashStack(flashes).writeTo(out);
            wrapped.writeTo(out);
            out.writeContent("</main>");
          };
    }
    Map<String, Object> html = Theme.join(Theme.htmlAttrs(theme, dark), shellAttrs);
    Props.Document doc =
        new Props.Document(
            title + titleSuffix,
            html,
            assets.url("kit.css"),
            assets.url("datastar.js"),
            loginPath,
            loginParam,
            scripts,
            messages.locale(),
            stylesheets);
    String markup = render(messages, Kit.document(doc, body));
    Response answer = Response.html(status, markup)
        .header("Content-Security-Policy", policyFor(scripts))
        .header("Cross-Origin-Opener-Policy", "same-origin")
        .header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "private, no-cache");
    return flashKey == null ? answer : answer.addHeader("Set-Cookie", flashCookie("", 0));
  }

  // ---- a client's theme (contract section 18 rules 9 to 12) ----------------------------------------

  /**
   * Registers the client stylesheet's route, {@code GET} {@link #CLIENT_THEME_PATH} with the context
   * resolved, when a source is configured ({@link Builder#clientTheme}); otherwise nothing. Call it
   * from the module that builds the views, on its routes.
   *
   * @param routes the routes
   */
  public void register(Routes routes) {
    if (clientTheme != null) {
      routes.get(CLIENT_THEME_PATH, this::clientStylesheet, RouteOptions.requiresContext());
    }
  }

  /**
   * The request's client's stylesheet (rule 10): {@code text/css} with an {@code ETag}; {@code
   * private, max-age=31536000, immutable} when {@code v} is the current version and {@code private,
   * no-cache} otherwise; 404 when the client has no tokens or its theme is refused; 503 with {@code
   * no-store} when the source fails.
   */
  Response clientStylesheet(Request request) {
    ClientThemeSource source = clientTheme;
    if (source == null) {
      return Response.text(404, "not found");
    }
    Context context = request.context();
    ClientTheme theme;
    try {
      theme = source.theme(context);
    } catch (Exception e) {
      LOG.warn("ui: the client theme's source failed; the client stylesheet is unavailable", e);
      return Response.text(503, "the theme is unavailable").header("Cache-Control", "no-store");
    }
    Optional<String> problem = theme.problem();
    if (problem.isPresent()) {
      LOG.warn("ui: the client theme is refused: {}", problem.get());
    }
    if (problem.isPresent() || theme.tokens().isEmpty()) {
      return Response.text(404, "not found").header("Cache-Control", "private, no-cache");
    }
    String css = theme.tokens().css();
    String[] v = version(css);
    String cache =
        v[0].equals(request.query("v")) ? "private, max-age=31536000, immutable" : "private, no-cache";
    if (matchesEtag(request.header("If-None-Match"), v[1])) {
      return Response.bytes(304, "text/css; charset=utf-8", new byte[0])
          .header("ETag", v[1])
          .header("Cache-Control", cache);
    }
    return Response.bytes(200, "text/css; charset=utf-8", css.getBytes(StandardCharsets.UTF_8))
        .header("ETag", v[1])
        .header("Cache-Control", cache)
        .header("X-Content-Type-Options", "nosniff");
  }

  /** The request's client theme, or none: without a source or a context, or when it fails or is refused (logged). */
  private ClientTheme clientThemeFor(Request request) {
    ClientThemeSource source = clientTheme;
    if (source == null) {
      return ClientTheme.NONE;
    }
    Optional<Context> context = request.contextIfAny();
    if (context.isEmpty()) {
      return ClientTheme.NONE;
    }
    ClientTheme theme;
    try {
      theme = source.theme(context.get());
    } catch (Exception e) {
      LOG.warn("ui: the client theme's source failed; the page renders with the application's theme", e);
      return ClientTheme.NONE;
    }
    Optional<String> problem = theme.problem();
    if (problem.isPresent()) {
      LOG.warn("ui: the client theme is refused: {}", problem.get());
      return ClientTheme.NONE;
    }
    return theme;
  }

  /** The stylesheet's version (the first 12 hex of its sha256, its {@code ?v=}) and its ETag. */
  private static String[] version(String css) {
    try {
      String hex =
          HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(css.getBytes(StandardCharsets.UTF_8)));
      return new String[] {hex.substring(0, 12), "\"" + hex.substring(0, 32) + "\""};
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  private static boolean matchesEtag(@Nullable String header, String etag) {
    if (header == null) {
      return false;
    }
    for (String part : header.split(",")) {
      String t = part.strip();
      if (t.equals("*") || t.equals(etag) || t.equals("W/" + etag)) {
        return true;
      }
    }
    return false;
  }

  /** The registered message with its summary from {@code flash.<key>} and its detail from {@code flash.<key>.detail} when the catalogs have them. */
  private static Props.FlashMessage localize(Messages messages, String key, Props.FlashMessage m) {
    String summary = messages.has("flash." + key) ? messages.t("flash." + key) : m.summary();
    String detail = messages.has("flash." + key + ".detail") ? messages.t("flash." + key + ".detail") : m.detail();
    return new Props.FlashMessage(m.kind(), summary, detail, m.persistent(), m.attrs());
  }

  private static String render(Messages messages, Content content) {
    try {
      return Messages.where(messages, () -> Markup.render(content));
    } catch (RuntimeException e) {
      throw e;
    } catch (Exception e) {
      throw new IllegalStateException("rendering failed", e);
    }
  }

  private static Map<String, String> cookies(@Nullable String header) {
    Map<String, String> out = new LinkedHashMap<>();
    if (header == null) {
      return out;
    }
    for (String part : header.split(";")) {
      int eq = part.indexOf('=');
      if (eq > 0) {
        out.putIfAbsent(part.substring(0, eq).strip(), part.substring(eq + 1).strip());
      }
    }
    return out;
  }
}
