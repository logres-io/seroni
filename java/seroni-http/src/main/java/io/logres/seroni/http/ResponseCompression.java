package io.logres.seroni.http;

import io.logres.seroni.pipeline.Middleware;
import java.io.ByteArrayOutputStream;
import java.io.FilterOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.io.UncheckedIOException;
import java.util.Locale;
import java.util.Set;
import java.util.zip.Deflater;
import java.util.zip.GZIPOutputStream;
import org.jspecify.annotations.Nullable;

/**
 * Opt-in response compression for the server-rendered UI (contract server-rendered-ui.md section
 * 12). It is off unless the application installs {@link #middleware()} ({@code
 * routes.use(ResponseCompression.middleware())}).
 *
 * <p><b>Coding.</b> gzip only, through the JDK. The contract also names Brotli; the JDK has no
 * Brotli encoder and the only one for the JVM ships native binaries, which this module does not
 * take on. So {@code br} is read in {@code Accept-Encoding} and treated as not available: a request
 * that allows only {@code br} (or refuses gzip, or lists nothing we have) gets the identity body,
 * as in Go, which also never answers 406 for this.
 *
 * <p><b>What it does.</b> {@code Vary: Accept-Encoding} on every answer of the five types it could
 * have compressed ({@code text/html}, {@code text/event-stream}, {@code text/css}, {@code
 * text/javascript}, {@code image/svg+xml}), compressed or not; nothing over an answer that already
 * has a {@code Content-Encoding}; no body for a {@code 204} or {@code 304}; an {@code ETag}
 * suffixed {@code -gz}; a stream's encoder flushed on every flush, so each server-sent event
 * reaches the browser, and ended with its trailer when the stream ends (not when it fails).
 *
 * <p><b>Conditional requests.</b> A handler compares {@code If-None-Match} with the tag it made.
 * Go rewrites the request so the variant's tag reads as the handler's; a Java {@link Request} is
 * immutable, so the same answer is made after the handler: a {@code 200} whose compressed variant's
 * tag the request names becomes a {@code 304} that carries that variant tag. A request naming the
 * plain tag is answered {@code 304} by the handler itself, with the plain tag.
 */
public final class ResponseCompression {

  /** The coding this implementation offers. */
  public static final String GZIP = "gzip";

  private static final String VARY = "Vary";
  private static final String ACCEPT_ENCODING = "Accept-Encoding";
  private static final String SUFFIX = "-gz";

  private static final Set<String> COMPRESSED_TYPES =
      Set.of("text/html", "text/event-stream", "text/css", "text/javascript", "image/svg+xml");

  private static final Set<String> STATIC_TYPES = Set.of("text/css", "text/javascript", "image/svg+xml");

  private ResponseCompression() {}

  /**
   * Picks the coding for a request's {@code Accept-Encoding}: {@link #GZIP} or the empty string
   * for none. {@code q=0} refuses a coding; {@code *} stands for any coding not listed by name
   * (RFC 9110, 12.5.3); an entry whose q is not a number is skipped; {@code br} is never chosen.
   *
   * @param acceptEncoding the header value, or null
   * @return {@code "gzip"} or {@code ""}
   */
  public static String negotiate(@Nullable String acceptEncoding) {
    if (acceptEncoding == null) {
      return "";
    }
    double qGzip = -1;
    double qAny = -1;
    for (String part : acceptEncoding.split(",")) {
      String entry = part.strip();
      int semi = entry.indexOf(';');
      String name = (semi < 0 ? entry : entry.substring(0, semi)).strip().toLowerCase(Locale.ROOT);
      double q = 1.0;
      if (semi >= 0) {
        String params = entry.substring(semi + 1).strip();
        int eq = params.indexOf('=');
        if (eq >= 0 && params.substring(0, eq).strip().equalsIgnoreCase("q")) {
          try {
            q = Double.parseDouble(params.substring(eq + 1).strip());
          } catch (NumberFormatException e) {
            continue;
          }
        }
      }
      switch (name) {
        case "gzip", "x-gzip" -> qGzip = q;
        case "*" -> qAny = q;
        default -> {}
      }
    }
    if (qGzip < 0) {
      qGzip = qAny;
    }
    return qGzip > 0 ? GZIP : "";
  }

  /**
   * Whether a static file of this content type is compressed once by the assets handler: {@code
   * text/css}, {@code text/javascript} and {@code image/svg+xml}.
   *
   * @param contentType a {@code Content-Type} value
   * @return true when it is one of the three
   */
  public static boolean compressible(@Nullable String contentType) {
    return STATIC_TYPES.contains(mediaType(contentType));
  }

  private static String mediaType(@Nullable String contentType) {
    if (contentType == null) {
      return "";
    }
    int semi = contentType.indexOf(';');
    return (semi < 0 ? contentType : contentType.substring(0, semi)).strip().toLowerCase(Locale.ROOT);
  }

  /**
   * The entity tag of a representation compressed with gzip: the suffix {@code -gz} inside the
   * quotes ({@code "abc"} becomes {@code "abc-gz"}, a weak tag keeps its {@code W/}); anything that
   * is not a quoted tag is returned as it is.
   *
   * @param etag the tag of the plain representation
   * @return the tag of the gzip variant
   */
  public static String variantTag(String etag) {
    if (etag.endsWith("\"") && etag.length() > 2) {
      String head = etag.substring(0, etag.length() - 1);
      if (head.startsWith("\"") || head.startsWith("W/\"")) {
        return head + SUFFIX + "\"";
      }
    }
    return etag;
  }

  /**
   * Compresses a body once with gzip at level 9, for content compressed once and kept (the static
   * assets).
   *
   * @param body the plain bytes
   * @return the gzip stream
   */
  public static byte[] gzip(byte[] body) {
    return gzip(body, Deflater.BEST_COMPRESSION);
  }

  private static byte[] gzip(byte[] body, int level) {
    ByteArrayOutputStream buf = new ByteArrayOutputStream(Math.max(64, body.length / 4));
    try (GZIPOutputStream gz =
        new GZIPOutputStream(buf, 8192) {
          {
            def.setLevel(level);
          }
        }) {
      gz.write(body);
    } catch (IOException e) {
      throw new UncheckedIOException(e); // a byte array does not fail
    }
    return buf.toByteArray();
  }

  /**
   * Adds {@code Accept-Encoding} to the response's {@code Vary}, once (not when {@code Vary} is
   * already {@code *} or names it).
   *
   * @param response the response
   * @return the response with the header
   */
  public static Response withVary(Response response) {
    for (String value : response.headerValues(VARY)) {
      for (String field : value.split(",")) {
        String f = field.strip();
        if (f.equals("*") || f.equalsIgnoreCase(ACCEPT_ENCODING)) {
          return response;
        }
      }
    }
    return response.addHeader(VARY, ACCEPT_ENCODING);
  }

  /**
   * The middleware. Install it with {@code routes.use(...)}; it wraps the pages and, if the assets
   * route is under it, the static files too.
   *
   * @return the middleware
   */
  public static Middleware<Request, Response> middleware() {
    return (request, next) -> apply(request, next.handle(request));
  }

  private static Response apply(Request request, Response response) {
    String type = mediaType(response.contentType());
    if (!COMPRESSED_TYPES.contains(type)) {
      return response;
    }
    String existing = response.header("Content-Encoding");
    if (existing != null && !existing.isEmpty()) {
      return response; // already encoded, by the handler (the assets' own variants)
    }
    String coding = negotiate(request.header(ACCEPT_ENCODING));
    Response out = withVary(response);
    if (coding.isEmpty() || response.status() == 204 || response.status() == 304) {
      return out;
    }
    String etag = response.header("ETag");
    if (etag != null && response.status() == 200 && namesVariant(request, variantTag(etag))) {
      // the browser holds this compressed representation: the 304 of its own tag
      Response notModified = withVary(Response.empty(304)).header("ETag", variantTag(etag));
      String cache = response.header("Cache-Control");
      return cache == null ? notModified : notModified.header("Cache-Control", cache);
    }
    return switch (response.body()) {
      case Response.Body.Empty e -> out;
      case Response.Body.Bytes b ->
          encoded(out, etag, new Response.Body.Bytes(gzip(b.content(), Deflater.DEFAULT_COMPRESSION)));
      case Response.Body.Stream s -> encoded(out, etag, new Response.Body.Stream(gzipping(s.writer())));
    };
  }

  private static Response encoded(Response out, @Nullable String etag, Response.Body body) {
    Response r = out.withBody(body).withoutHeader("Content-Length").header("Content-Encoding", GZIP);
    return etag == null ? r : r.header("ETag", variantTag(etag));
  }

  private static boolean namesVariant(Request request, String variant) {
    for (String header : request.headers("If-None-Match")) {
      for (String part : header.split(",")) {
        String t = part.strip();
        if (t.equals(variant) || t.equals("W/" + variant)) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * A stream body written through a gzip encoder that is flushed whenever the stream is (so each
   * event is sent as it is written) and finished, trailer included, when the body ends. A body that
   * fails gets no trailer: with one, a cut-off body would decode as a complete one.
   */
  private static StreamBody gzipping(StreamBody inner) {
    return out -> {
      Encoder gz = new Encoder(out);
      try {
        inner.writeTo(new Unclosed(gz));
        gz.finish();
        out.flush();
      } finally {
        gz.free();
      }
    };
  }

  private static final class Encoder extends GZIPOutputStream {
    Encoder(OutputStream out) throws IOException {
      super(out, 8192, true);
    }

    /** Frees the native encoder without writing the trailer, as close() would. */
    void free() {
      def.end();
    }
  }

  /**
   * The encoder as the body's writer sees it. Closing it only sends what is written so far: a writer
   * that is failing closes its stream too, and the encoder's own close writes the trailer.
   */
  private static final class Unclosed extends FilterOutputStream {
    private boolean closed;

    Unclosed(OutputStream out) {
      super(out);
    }

    @Override
    public void write(int b) throws IOException {
      ensureOpen();
      out.write(b);
    }

    @Override
    public void write(byte[] b, int off, int len) throws IOException {
      ensureOpen();
      out.write(b, off, len);
    }

    @Override
    public void close() throws IOException {
      if (!closed) {
        closed = true;
        out.flush();
      }
    }

    private void ensureOpen() throws IOException {
      if (closed) {
        throw new IOException("stream closed");
      }
    }
  }
}
