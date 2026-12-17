package io.logres.seroni.objectstore.s3;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import software.amazon.awssdk.http.SdkHttpFullRequest;
import software.amazon.awssdk.http.SdkHttpMethod;
import software.amazon.awssdk.http.auth.aws.signer.AwsV4FamilyHttpSigner;
import software.amazon.awssdk.http.auth.aws.signer.AwsV4HttpSigner;
import software.amazon.awssdk.http.auth.spi.signer.HttpSigner;
import software.amazon.awssdk.http.auth.spi.signer.SignedRequest;
import software.amazon.awssdk.identity.spi.AwsCredentialsIdentity;

/**
 * A small in-process S3 so the driver is tested over a real HTTP wire: path-style objects, HEAD
 * bucket, ListObjectsV2, the multipart calls with S3's rules, and presigned requests verified with
 * the SDK's own signer and the test credentials.
 */
final class FakeS3 implements AutoCloseable {

  private static final String NS = " xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\"";
  private static final DateTimeFormatter AMZ_DATE = DateTimeFormatter.ofPattern("yyyyMMdd'T'HHmmss'Z'");
  private static final Pattern PART = Pattern.compile("<Part>(.*?)</Part>", Pattern.DOTALL);
  private static final Pattern PART_NUMBER = Pattern.compile("<PartNumber>(\\d+)</PartNumber>");
  private static final Pattern PART_ETAG = Pattern.compile("<ETag>(.*?)</ETag>", Pattern.DOTALL);

  final Map<String, byte[]> objects = new ConcurrentHashMap<>();
  /** The Content-Type each object was put with; S3 answers binary/octet-stream for one put without. */
  final Map<String, String> types = new ConcurrentHashMap<>();
  final Map<String, FakeUpload> uploads = new ConcurrentHashMap<>();
  final AtomicInteger failNext = new AtomicInteger();
  private final AtomicInteger nextId = new AtomicInteger();
  private final HttpServer server;
  private final ExecutorService executor = Executors.newCachedThreadPool();
  private final String bucket;

  /** An unfinished upload. */
  record FakeUpload(String key, String contentType, Instant initiated, Map<Integer, byte[]> parts) {}

  FakeS3(String bucket) throws IOException {
    this.bucket = bucket;
    server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext("/", this::handle);
    server.setExecutor(executor);
    server.start();
  }

  URI endpoint() {
    return URI.create("http://127.0.0.1:" + server.getAddress().getPort());
  }

  private void handle(HttpExchange x) throws IOException {
    try {
      String path = x.getRequestURI().getRawPath();
      if (failNext.get() > 0 && failNext.decrementAndGet() >= 0) {
        error(x, 500, "InternalError", "boom");
        return;
      }
      if (!path.equals("/" + bucket) && !path.startsWith("/" + bucket + "/")) {
        error(x, 404, "NoSuchBucket", "no bucket");
        return;
      }
      String key =
          path.length() <= bucket.length() + 2
              ? ""
              : URLDecoder.decode(path.substring(bucket.length() + 2).replace("+", "%2B"), StandardCharsets.UTF_8);
      Map<String, List<String>> q = query(x.getRequestURI().getRawQuery());
      if (q.containsKey("X-Amz-Signature")) {
        String code = verifyPresigned(x, q);
        if (code != null) {
          body(x);
          error(x, 403, code, "the presigned request was refused");
          return;
        }
      }
      if (multipart(x, key, q) || list(x, key, q)) {
        return;
      }
      switch (x.getRequestMethod()) {
        case "HEAD" -> reply(x, 200, new byte[0]);
        case "PUT" -> {
          objects.put(key, body(x));
          String type = x.getRequestHeaders().getFirst("Content-Type");
          types.put(key, type == null ? "binary/octet-stream" : type);
          x.getResponseHeaders().add("ETag", "\"fake\"");
          reply(x, 200, new byte[0]);
        }
        case "GET" -> {
          byte[] v = objects.get(key);
          if (v == null) {
            error(x, 404, "NoSuchKey", "nope");
          } else {
            String disposition = first(q, "response-content-disposition");
            if (disposition != null) {
              x.getResponseHeaders().add("Content-Disposition", disposition);
            }
            reply(x, 200, v, types.getOrDefault(key, "binary/octet-stream"));
          }
        }
        case "DELETE" -> {
          objects.remove(key);
          types.remove(key);
          reply(x, 204, new byte[0]);
        }
        default -> reply(x, 405, new byte[0]);
      }
    } catch (RuntimeException e) {
      error(x, 500, "InternalError", String.valueOf(e));
    } finally {
      x.close();
    }
  }

  private static Map<String, List<String>> query(String raw) {
    Map<String, List<String>> q = new LinkedHashMap<>();
    if (raw == null || raw.isEmpty()) {
      return q;
    }
    for (String pair : raw.split("&")) {
      int eq = pair.indexOf('=');
      String name = URLDecoder.decode(eq < 0 ? pair : pair.substring(0, eq), StandardCharsets.UTF_8);
      String value = eq < 0 ? "" : URLDecoder.decode(pair.substring(eq + 1).replace("+", "%2B"), StandardCharsets.UTF_8);
      q.computeIfAbsent(name, n -> new ArrayList<>()).add(value);
    }
    return q;
  }

  private static String first(Map<String, List<String>> q, String name) {
    List<String> v = q.get(name);
    return v == null || v.isEmpty() ? null : v.get(0);
  }

  /**
   * Recomputes the signature of a request signed in its query string, with the SDK's own signer
   * and the test credentials, from the request as it arrived: its method, host, path, remaining
   * query and the headers the URL says were signed. Null when the signature matches and the URL has
   * not expired, else the S3 error code.
   */
  private String verifyPresigned(HttpExchange x, Map<String, List<String>> q) {
    Instant at;
    long seconds;
    try {
      at = LocalDateTime.parse(first(q, "X-Amz-Date"), AMZ_DATE).toInstant(ZoneOffset.UTC);
      seconds = Long.parseLong(first(q, "X-Amz-Expires"));
    } catch (RuntimeException e) {
      return "AuthorizationQueryParametersError";
    }
    if (Instant.now().isAfter(at.plusSeconds(seconds))) {
      return "AccessDenied"; // S3: "Request has expired"
    }
    SdkHttpFullRequest.Builder again =
        SdkHttpFullRequest.builder()
            .method(SdkHttpMethod.fromValue(x.getRequestMethod()))
            .protocol("http")
            .host("127.0.0.1")
            .port(server.getAddress().getPort())
            .encodedPath(x.getRequestURI().getRawPath());
    for (Map.Entry<String, List<String>> e : q.entrySet()) {
      switch (e.getKey()) {
        case "X-Amz-Algorithm", "X-Amz-Credential", "X-Amz-Date", "X-Amz-SignedHeaders", "X-Amz-Signature", "X-Amz-Expires" -> {}
        default -> again.putRawQueryParameter(e.getKey(), e.getValue());
      }
    }
    for (String name : first(q, "X-Amz-SignedHeaders").split(";")) {
      if (!name.equals("host")) {
        String value = x.getRequestHeaders().getFirst(name);
        if (value == null) {
          return "SignatureDoesNotMatch";
        }
        again.putHeader(name, value);
      }
    }
    SignedRequest signed =
        AwsV4HttpSigner.create()
            .sign(
                r ->
                    r.identity(AwsCredentialsIdentity.create("test", "test"))
                        .request(again.build())
                        .putProperty(AwsV4HttpSigner.REGION_NAME, "us-east-1")
                        .putProperty(AwsV4FamilyHttpSigner.SERVICE_SIGNING_NAME, "s3")
                        .putProperty(AwsV4FamilyHttpSigner.AUTH_LOCATION, AwsV4FamilyHttpSigner.AuthLocation.QUERY_STRING)
                        .putProperty(AwsV4FamilyHttpSigner.EXPIRATION_DURATION, Duration.ofSeconds(seconds))
                        .putProperty(AwsV4FamilyHttpSigner.PAYLOAD_SIGNING_ENABLED, false)
                        .putProperty(AwsV4FamilyHttpSigner.DOUBLE_URL_ENCODE, false)
                        .putProperty(AwsV4FamilyHttpSigner.NORMALIZE_PATH, false)
                        .putProperty(HttpSigner.SIGNING_CLOCK, Clock.fixed(at, ZoneOffset.UTC)));
    String want = signed.request().firstMatchingRawQueryParameter("X-Amz-Signature").orElse("");
    String headers = signed.request().firstMatchingRawQueryParameter("X-Amz-SignedHeaders").orElse("");
    if (!want.equals(first(q, "X-Amz-Signature")) || !headers.equals(first(q, "X-Amz-SignedHeaders"))) {
      return "SignatureDoesNotMatch";
    }
    return null;
  }

  static String etagOf(byte[] b) {
    try {
      return "\"" + HexFormat.of().formatHex(MessageDigest.getInstance("MD5").digest(b)) + "\"";
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  private static String xml(String text) {
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;");
  }

  private static String unxml(String text) {
    return text.replace("&quot;", "\"").replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&");
  }

  private static void xmlAnswer(HttpExchange x, String body) throws IOException {
    reply(x, 200, ("<?xml version=\"1.0\" encoding=\"UTF-8\"?>" + body).getBytes(StandardCharsets.UTF_8), "application/xml");
  }

  /** The bucket-level GETs: ListObjectsV2 and ListMultipartUploads. */
  private boolean list(HttpExchange x, String key, Map<String, List<String>> q) throws IOException {
    if (!x.getRequestMethod().equals("GET") || !key.isEmpty()) {
      return false;
    }
    String prefix = first(q, "prefix") == null ? "" : first(q, "prefix");
    if (q.containsKey("uploads")) {
      StringBuilder b = new StringBuilder("<ListMultipartUploadsResult" + NS + "><Bucket>" + bucket + "</Bucket><IsTruncated>false</IsTruncated>");
      for (Map.Entry<String, FakeUpload> e : uploads.entrySet()) {
        if (e.getValue().key().startsWith(prefix)) {
          b.append("<Upload><Key>")
              .append(xml(e.getValue().key()))
              .append("</Key><UploadId>")
              .append(e.getKey())
              .append("</UploadId><Initiated>")
              .append(DateTimeFormatter.ISO_INSTANT.format(e.getValue().initiated()))
              .append("</Initiated></Upload>");
        }
      }
      xmlAnswer(x, b.append("</ListMultipartUploadsResult>").toString());
      return true;
    }
    String startAfter = first(q, "start-after") == null ? "" : first(q, "start-after");
    int limit = first(q, "max-keys") == null ? 1000 : Integer.parseInt(first(q, "max-keys"));
    TreeMap<String, byte[]> keys = new TreeMap<>();
    for (Map.Entry<String, byte[]> e : objects.entrySet()) {
      if (e.getKey().startsWith(prefix) && e.getKey().compareTo(startAfter) > 0) {
        keys.put(e.getKey(), e.getValue());
      }
    }
    boolean truncated = keys.size() > limit;
    StringBuilder b = new StringBuilder("<ListBucketResult" + NS + "><Name>" + bucket + "</Name><IsTruncated>" + truncated + "</IsTruncated>");
    int n = 0;
    for (Map.Entry<String, byte[]> e : keys.entrySet()) {
      if (n == limit) {
        break;
      }
      n++;
      b.append("<Contents><Key>").append(xml(e.getKey())).append("</Key><Size>").append(e.getValue().length).append("</Size></Contents>");
    }
    xmlAnswer(x, b.append("<KeyCount>").append(n).append("</KeyCount></ListBucketResult>").toString());
    return true;
  }

  /**
   * The multipart calls on an object, with S3's rules: an unknown upload is 404 NoSuchUpload, a tag
   * that does not match is 400 InvalidPart, a part under 5 MiB that is not the last is 400
   * EntityTooSmall.
   */
  private boolean multipart(HttpExchange x, String key, Map<String, List<String>> q) throws IOException {
    if (key.isEmpty() || (!q.containsKey("uploads") && !q.containsKey("uploadId"))) {
      return false;
    }
    String method = x.getRequestMethod();
    if (method.equals("POST") && q.containsKey("uploads")) {
      body(x);
      String id = "upload." + nextId.incrementAndGet() + "_fake-id";
      String type = x.getRequestHeaders().getFirst("Content-Type");
      uploads.put(id, new FakeUpload(key, type == null ? "binary/octet-stream" : type, Instant.now(), new ConcurrentHashMap<>()));
      xmlAnswer(
          x,
          "<InitiateMultipartUploadResult" + NS + "><Bucket>" + bucket + "</Bucket><Key>" + xml(key) + "</Key><UploadId>" + id
              + "</UploadId></InitiateMultipartUploadResult>");
      return true;
    }
    byte[] body = body(x);
    String id = first(q, "uploadId");
    FakeUpload up = id == null ? null : uploads.get(id);
    if (up == null || !up.key().equals(key)) {
      error(x, 404, "NoSuchUpload", "the upload does not exist");
      return true;
    }
    switch (method) {
      case "PUT" -> {
        int n;
        try {
          n = Integer.parseInt(first(q, "partNumber"));
        } catch (RuntimeException e) {
          n = 0;
        }
        if (n < 1 || n > 10_000) {
          error(x, 400, "InvalidArgument", "part number");
          return true;
        }
        up.parts().put(n, body);
        x.getResponseHeaders().add("ETag", etagOf(body));
        reply(x, 200, new byte[0]);
      }
      case "GET" -> {
        StringBuilder b = new StringBuilder("<ListPartsResult" + NS + "><Bucket>" + bucket + "</Bucket><IsTruncated>false</IsTruncated>");
        new TreeMap<>(up.parts())
            .forEach(
                (n, p) ->
                    b.append("<Part><PartNumber>")
                        .append(n)
                        .append("</PartNumber><ETag>")
                        .append(xml(etagOf(p)))
                        .append("</ETag><Size>")
                        .append(p.length)
                        .append("</Size></Part>"));
        xmlAnswer(x, b.append("</ListPartsResult>").toString());
      }
      case "DELETE" -> {
        uploads.remove(id);
        reply(x, 204, new byte[0]);
      }
      case "POST" -> {
        Matcher parts = PART.matcher(new String(body, StandardCharsets.UTF_8));
        ByteArrayOutputStream whole = new ByteArrayOutputStream();
        List<byte[]> asked = new ArrayList<>();
        List<String> tags = new ArrayList<>();
        while (parts.find()) {
          Matcher number = PART_NUMBER.matcher(parts.group(1));
          Matcher tag = PART_ETAG.matcher(parts.group(1));
          if (!number.find() || !tag.find()) {
            error(x, 400, "MalformedXML", "the completion is malformed");
            return true;
          }
          asked.add(up.parts().get(Integer.parseInt(number.group(1))));
          tags.add(unxml(tag.group(1)));
        }
        if (asked.isEmpty()) {
          error(x, 400, "MalformedXML", "the completion is malformed");
          return true;
        }
        for (int i = 0; i < asked.size(); i++) {
          byte[] stored = asked.get(i);
          if (stored == null || !etagOf(stored).replace("\"", "").equals(tags.get(i).replace("\"", ""))) {
            error(x, 400, "InvalidPart", "a part is missing or its tag does not match");
            return true;
          }
          if (i < asked.size() - 1 && stored.length < 5 << 20) {
            error(x, 400, "EntityTooSmall", "a part is under the minimum size");
            return true;
          }
          whole.writeBytes(stored);
        }
        objects.put(key, whole.toByteArray());
        types.put(key, up.contentType());
        uploads.remove(id);
        xmlAnswer(
            x,
            "<CompleteMultipartUploadResult" + NS + "><Bucket>" + bucket + "</Bucket><Key>" + xml(key)
                + "</Key><ETag>&quot;fake&quot;</ETag></CompleteMultipartUploadResult>");
      }
      default -> reply(x, 405, new byte[0]);
    }
    return true;
  }

  /** The request body, decoding the SDK's aws-chunked framing if it used it. */
  private static byte[] body(HttpExchange x) throws IOException {
    byte[] raw;
    try (InputStream in = x.getRequestBody()) {
      raw = in.readAllBytes();
    }
    String sha = x.getRequestHeaders().getFirst("x-amz-content-sha256");
    String encoding = x.getRequestHeaders().getFirst("Content-Encoding");
    if ((sha == null || !sha.startsWith("STREAMING")) && (encoding == null || !encoding.contains("aws-chunked"))) {
      return raw;
    }
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    int i = 0;
    while (i < raw.length) {
      int eol = indexOfCrlf(raw, i);
      String header = new String(raw, i, eol - i, StandardCharsets.US_ASCII);
      int size = Integer.parseInt(header.split(";")[0].trim(), 16);
      i = eol + 2;
      if (size == 0) {
        break;
      }
      out.write(raw, i, size);
      i += size + 2;
    }
    return out.toByteArray();
  }

  private static int indexOfCrlf(byte[] b, int from) {
    for (int i = from; i + 1 < b.length; i++) {
      if (b[i] == '\r' && b[i + 1] == '\n') {
        return i;
      }
    }
    throw new IllegalStateException("bad chunk framing");
  }

  private static void error(HttpExchange x, int status, String code, String message) throws IOException {
    reply(x, status, ("<Error><Code>" + code + "</Code><Message>" + xml(message) + "</Message></Error>").getBytes(StandardCharsets.UTF_8));
  }

  private static void reply(HttpExchange x, int status, byte[] body) throws IOException {
    reply(x, status, body, status >= 400 ? "application/xml" : "application/octet-stream");
  }

  private static void reply(HttpExchange x, int status, byte[] body, String contentType) throws IOException {
    x.getResponseHeaders().add("Content-Type", contentType);
    boolean head = x.getRequestMethod().equals("HEAD");
    x.sendResponseHeaders(status, status == 204 || head || body.length == 0 ? -1 : body.length);
    if (body.length > 0 && status != 204 && !head) {
      x.getResponseBody().write(body);
    }
  }

  @Override
  public void close() {
    server.stop(0);
    executor.shutdownNow();
  }
}
