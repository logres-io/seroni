package io.logres.seroni.ui;

import io.logres.seroni.http.Request;
import io.logres.seroni.http.Response;
import io.logres.seroni.http.ResponseCompression;
import io.logres.seroni.http.Routes;
import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * The module's static files, served from the jar: the kit stylesheet ({@code kit.css}, the Tailwind
 * build of {@code ui-kit/theme}), Datastar ({@code datastar.js}, 1.0.5, vendored), the icon sprite,
 * the islands ({@code fc-code-editor.js}, {@code fc-diagram.js}, {@code fc-push.js} and {@code mermaid.min.js}) and the
 * licence notices the third-party files travel with, plus the application's own files ({@link
 * #withFile}, for example its theme). They are read once; each URL carries a content hash ({@code
 * ?v=}) so it can be cached for a year, and the files answer {@code If-None-Match} with 304.
 */
public final class UiAssets {

  /** The module id. */
  public static final String ID = "ui";

  /** The URL prefix the files are served under. */
  public static final String PREFIX = "/fw-ui/";

  /**
   * One file. {@code gzip} is the file's compressed variant, made by the first request that
   * negotiates it; it is null for a type that is not compressed (the variant is shared by the
   * instances {@link #withFile} derives, as the bytes are the same).
   */
  private record File(byte[] bytes, String contentType, String etag, String version, @Nullable Gzip gzip) {}

  /** A file's gzip variant: made once, kept for the life of the instance, and used only when smaller. */
  private static final class Gzip {
    private volatile boolean made;
    private byte @Nullable [] body;

    /** The gzip body, or null when it is not smaller than {@code plain}. */
    byte @Nullable [] get(byte[] plain) {
      if (!made) {
        synchronized (this) {
          if (!made) {
            byte[] encoded = ResponseCompression.gzip(plain);
            body = encoded.length < plain.length ? encoded : null;
            made = true;
          }
        }
      }
      return body;
    }

    boolean made() {
      return made;
    }
  }

  /** The sha256 of {@code datastar.js} 1.0.5 as published (contract server-rendered-ui.md section 4); a test pins it. */
  public static final String DATASTAR_SHA256 = "7380e0344b7f937d80ad70ededa1c28578173157ee4748be1850991491d911fd";

  /** The sha256 of {@code mermaid.min.js}, {@code dist/mermaid.min.js} of mermaid 12.3.0, unmodified. */
  public static final String MERMAID_SHA256 = "336df803d87a38b70a01e736e666c8f7601d2ce42f5e47c8fafe5d721074b9a3";

  /** The sha256 of {@code fc-code-editor.js} as built by {@code ui-kit/islands/codemirror}. */
  public static final String CODE_EDITOR_SHA256 = "409b5b50e1544b21cbc07b7d5a9bd36c8ac9fe2e5cbd29cf904b683278b49367";

  /** The sha256 of {@code fc-diagram.js} (hand-written, no build). */
  public static final String DIAGRAM_SHA256 = "a2e44d19efabcc50964f8fbaeb7da7d43e3c553864e3bb94ba185c75ca23945c";

  /**
   * The sha256 of {@code fc-push.js} as built by {@code ui-kit/islands/push} from its own source and
   * the push reader core (first-party code only); a test pins it so a hand edit or an unrecorded
   * rebuild fails.
   */
  public static final String PUSH_SHA256 = "dc9369c2148d596f333cc003f87579fb21119d19a5ca980411ee8e6b273c7d2f";

  private static final String JS = "text/javascript; charset=utf-8";
  private static final String TEXT = "text/plain; charset=utf-8";

  private static final Map<String, String> TYPES =
      Map.ofEntries(
          Map.entry("kit.css", "text/css; charset=utf-8"),
          Map.entry("datastar.js", JS),
          Map.entry("lucide-sprite.svg", "image/svg+xml"),
          Map.entry("fc-code-editor.js", JS),
          Map.entry("fc-diagram.js", JS),
          Map.entry("fc-push.js", JS),
          Map.entry("mermaid.min.js", JS),
          Map.entry("LICENSE-datastar.md", TEXT),
          Map.entry("LICENSE-lucide.txt", TEXT),
          Map.entry("LICENSE-mermaid.md", TEXT),
          Map.entry("LICENSE-codemirror.md", TEXT),
          Map.entry("KIT-THIRD-PARTY-NOTICES.md", TEXT));

  private final Map<String, File> files = new LinkedHashMap<>();
  private final boolean compression;
  private final Set<String> icons = new HashSet<>();

  /** A symbol of the sprite: {@code <symbol id="i-{name}"}. */
  private static final Pattern SYMBOL = Pattern.compile("<symbol id=\"i-([a-z0-9-]+)\"");

  private UiAssets() {
    compression = false;
    for (Map.Entry<String, String> e : TYPES.entrySet()) {
      files.put(e.getKey(), load(e.getKey(), e.getValue()));
    }
    File sprite = files.get("lucide-sprite.svg");
    if (sprite != null) {
      Matcher m = SYMBOL.matcher(new String(sprite.bytes(), StandardCharsets.UTF_8));
      while (m.find()) {
        icons.add(m.group(1));
      }
    }
  }

  /**
   * Whether the sprite has the Lucide icon (the symbol {@code i-{name}}), as Go's {@code
   * Assets.HasIcon}: the admin pages use it to show a section's registered icon only when it is
   * there.
   *
   * @param name the icon's name without {@code i-}, for example {@code users}
   * @return true when the sprite has it
   */
  public boolean hasIcon(String name) {
    return icons.contains(name);
  }

  private UiAssets(UiAssets base, String name, File added) {
    this(base, base.compression);
    files.put(name, added);
  }

  private UiAssets(UiAssets base, boolean compression) {
    files.putAll(base.files);
    icons.addAll(base.icons);
    this.compression = compression;
  }

  /**
   * These assets and one file of the application's, served and hashed like the module's own: for
   * example the application's theme ({@code withFile("app-theme.css", bytes)}, then {@link
   * Views.Builder#theme}). The content type follows the extension ({@code .css}, {@code .js},
   * {@code .svg}, {@code .md} and {@code .txt}; anything else is {@code application/octet-stream}).
   *
   * @param name a plain file name: no {@code /} or {@code \}, not {@code .} or {@code ..}
   * @param bytes the file's content
   * @return new assets with the file added; this instance is unchanged
   * @throws IllegalArgumentException for a name that is not plain or that a file already has
   */
  public UiAssets withFile(String name, byte[] bytes) {
    if (name.isEmpty() || name.contains("/") || name.contains("\\") || name.equals(".") || name.equals("..")) {
      throw new IllegalArgumentException("an added file name must be a plain file name: " + name);
    }
    if (files.containsKey(name)) {
      throw new IllegalArgumentException("added file " + name + " has the name of a file that is already served");
    }
    return new UiAssets(this, name, file(bytes.clone(), typeOf(name)));
  }

  /**
   * These assets with compression on (contract server-rendered-ui.md section 12; off by default).
   * Each {@code text/css}, {@code text/javascript} and {@code image/svg+xml} file is compressed
   * once with gzip (level 9) by the first request that negotiates it, and kept for the life of the
   * instance; a compressed body that is not smaller than the file is not used. The answer has
   * {@code Content-Encoding: gzip}, the variant's {@code ETag} ({@link
   * ResponseCompression#variantTag}) and its {@code Content-Length}; {@code If-None-Match} matches
   * the variant's tag or the plain tag (the {@code 304} carries the tag that matched); {@code Vary:
   * Accept-Encoding} is on every answer for those files. Only gzip: see {@link
   * ResponseCompression}. The response middleware passes such an answer through, so the route may
   * still be wrapped by it.
   *
   * @return new assets with compression on; this instance is unchanged
   */
  public UiAssets withCompression() {
    return new UiAssets(this, true);
  }

  /** Whether the gzip variant of a file has been made (tests). */
  boolean gzipMade(String name) {
    File f = files.get(name);
    return f != null && f.gzip() != null && f.gzip().made();
  }

  /** The kept gzip body of a file, or null (tests): the same array on every call. */
  byte @Nullable [] gzipBody(String name) {
    File f = files.get(name);
    return f == null || f.gzip() == null ? null : f.gzip().get(f.bytes());
  }

  private static String typeOf(String name) {
    int dot = name.lastIndexOf('.');
    return switch (dot < 0 ? "" : name.substring(dot)) {
      case ".css" -> "text/css; charset=utf-8";
      case ".js" -> JS;
      case ".svg" -> "image/svg+xml";
      case ".md", ".txt" -> TEXT;
      default -> "application/octet-stream";
    };
  }

  /** A copy of a served file's bytes, or null for an unknown name; the views read the theme with it. */
  byte @Nullable [] content(String name) {
    File f = files.get(name);
    return f == null ? null : f.bytes().clone();
  }

  /**
   * Reads the module's files from the classpath.
   *
   * @return the assets
   * @throws IllegalStateException when a file is missing from the jar
   */
  public static UiAssets load() {
    return new UiAssets();
  }

  private static File load(String name, String type) {
    try (InputStream in = UiAssets.class.getResourceAsStream("/fw-ui/" + name)) {
      if (in == null) {
        throw new IllegalStateException("seroni-ui asset missing from the jar: fw-ui/" + name);
      }
      return file(in.readAllBytes(), type);
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }

  private static File file(byte[] bytes, String type) {
    try {
      String hex = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
      return new File(
          bytes,
          type,
          "\"" + hex.substring(0, 32) + "\"",
          hex.substring(0, 12),
          ResponseCompression.compressible(type) ? new Gzip() : null);
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  /**
   * The file names.
   *
   * @return the names
   */
  public List<String> names() {
    return files.keySet().stream().sorted().toList();
  }

  /**
   * The URL of a file, with its content hash.
   *
   * @param name a name from {@link #names()}, for example {@code kit.css} or {@code datastar.js}
   * @return for example {@code /fw-ui/kit.css?v=0123456789ab}
   * @throws IllegalArgumentException for an unknown name
   */
  public String url(String name) {
    File f = files.get(name);
    if (f == null) {
      throw new IllegalArgumentException("unknown asset: " + name);
    }
    return PREFIX + name + "?v=" + f.version();
  }

  /**
   * The sprite URL icons reference ({@code <use href="...#i-name">}); the hash is left off, the
   * fragment must follow the path.
   *
   * @return the sprite path
   */
  public String spriteUrl() {
    return PREFIX + "lucide-sprite.svg";
  }

  /**
   * Registers {@code GET /fw-ui/{file}} on the routes.
   *
   * @param routes the module's routes
   */
  public void register(Routes routes) {
    routes.get(PREFIX + "{file}", request -> serve(request, request.pathParam("file")));
    // The sprite also answers at the path the specs and fixtures use, so icons work without a scope.
    routes.get("/icons/lucide-sprite.svg", request -> serve(request, "lucide-sprite.svg"));
  }

  Response serve(Request request, String name) {
    File f = files.get(name);
    if (f == null) {
      return Response.text(404, "not found");
    }
    String cache =
        request.query("v") != null
            ? "public, max-age=31536000, immutable"
            : "public, max-age=3600, must-revalidate";
    byte[] body = f.bytes();
    String etag = f.etag();
    boolean coded = false;
    Gzip variant = compression ? f.gzip() : null;
    boolean vary = variant != null;
    if (variant != null && !ResponseCompression.negotiate(request.header("Accept-Encoding")).isEmpty()) {
      byte[] gz = variant.get(f.bytes());
      if (gz != null) {
        body = gz;
        etag = ResponseCompression.variantTag(f.etag());
        coded = true;
      }
    }
    String match = notModified(request.header("If-None-Match"), etag, f.etag());
    Response response;
    if (match != null) {
      response = Response.bytes(304, f.contentType(), new byte[0]).header("ETag", match);
    } else {
      response = Response.bytes(200, f.contentType(), body).header("ETag", etag);
      if (coded) {
        response = response.header("Content-Encoding", ResponseCompression.GZIP).header("Content-Length", Integer.toString(body.length));
      }
    }
    response = response.header("Cache-Control", cache);
    return vary ? ResponseCompression.withVary(response) : response;
  }

  /** The tag a 304 carries when the header names the answer's representation or, for a compressed answer, the plain one. */
  private static @Nullable String notModified(@Nullable String header, String tag, String plain) {
    if (matches(header, tag)) {
      return tag;
    }
    if (!tag.equals(plain) && matches(header, plain)) {
      return plain;
    }
    return null;
  }

  private static boolean matches(@Nullable String header, String etag) {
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
}
