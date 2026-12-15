package io.logres.seroni.objectstore;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.fail;

import java.io.ByteArrayInputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpHeaders;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ThreadLocalRandom;
import org.junit.jupiter.api.Test;

/**
 * The cases of signed URLs, streaming, listing and multipart uploads (object-stores contract
 * sections 12 to 16), on top of {@link ObjectStoreContract}: a driver that has the capabilities
 * extends this instead. The same cases as the Go suite's ({@code objectstoretest}).
 *
 * <p>The store's stream limit must be exactly {@link #REQUIRED_STREAM_LIMIT}, which the multipart
 * cases are written for, and requests to its signed URLs must reach the service that serves them:
 * the S3 service, or, for the memory and folder drivers, the application's signed routes ({@link
 * #target} rewrites the URL when the public base URL is not where the test's server listens).
 */
public abstract class ObjectStoreCapabilityContract extends ObjectStoreContract {

  /** The stream limit the cases are written for: 12 MiB. */
  public static final long REQUIRED_STREAM_LIMIT = 12L << 20;

  private static final HttpClient HTTP =
      HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).connectTimeout(Duration.ofSeconds(10)).build();

  /**
   * Where a request to the signed URL is sent. The URL itself unless the test's server is reached
   * at another address.
   *
   * @param url the signed URL's text
   * @return the URL to send to
   */
  protected String target(String url) {
    return url;
  }

  /** What a signed URL answered. */
  protected record Answer(int status, HttpHeaders headers, byte[] body) {

    boolean ok() {
      return status >= 200 && status < 300;
    }

    String header(String name) {
      return headers.firstValue(name).orElse("");
    }
  }

  /**
   * Sends a request to a signed URL with the headers it asks for and the extra ones given.
   *
   * @param method the method
   * @param u the signed URL, for its headers
   * @param url the URL to send to (the signed one, or one changed by the test)
   * @param body the body, or null for none
   * @param headers headers beside the URL's
   * @return the answer
   */
  protected Answer send(String method, SignedUrl u, String url, byte[] body, Map<String, String> headers) {
    HttpRequest.Builder b =
        HttpRequest.newBuilder(URI.create(target(url)))
            .timeout(Duration.ofSeconds(60))
            .method(method, body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofByteArray(body));
    for (Map.Entry<String, String> h : u.headers().entrySet()) {
      if (!headers.containsKey(h.getKey())) {
        b.header(h.getKey(), h.getValue());
      }
    }
    headers.forEach(b::header);
    try {
      HttpResponse<byte[]> r = HTTP.send(b.build(), HttpResponse.BodyHandlers.ofByteArray());
      return new Answer(r.statusCode(), r.headers(), r.body());
    } catch (IOException e) {
      throw new IllegalStateException(method + " to a signed URL: " + e.getMessage(), e);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException(e);
    }
  }

  private Answer send(String method, SignedUrl u, byte[] body) {
    return send(method, u, u.url(), body, Map.of());
  }

  private static String key(String tail) {
    byte[] r = new byte[6];
    ThreadLocalRandom.current().nextBytes(r);
    return "contract-" + HexFormat.of().formatHex(r) + "/" + tail;
  }

  /** {@code n} bytes that differ along their length, so parts in the wrong order do not compare equal. */
  static byte[] pattern(int n, int seed) {
    byte[] b = new byte[n];
    for (int i = 0; i < n; i++) {
      b[i] = (byte) (i * 7 + i / 251 + seed);
    }
    return b;
  }

  private static byte[] concat(byte[]... parts) {
    int n = 0;
    for (byte[] p : parts) {
      n += p.length;
    }
    byte[] out = new byte[n];
    int at = 0;
    for (byte[] p : parts) {
      System.arraycopy(p, 0, out, at, p.length);
      at += p.length;
    }
    return out;
  }

  /** Yields its bytes a thousand at a time, like a network stream. */
  private static InputStream slow(byte[] content) {
    return new FilterInputStream(new ByteArrayInputStream(content)) {
      @Override
      public int read(byte[] b, int off, int len) throws IOException {
        return super.read(b, off, Math.min(len, 1000));
      }
    };
  }

  private void wantObject(String k, byte[] content, String contentType) {
    StoredObject got = store().read(k).orElseThrow(() -> new AssertionError("no value under " + k));
    assertThat(got.content()).as("bytes of %s", k).isEqualTo(content);
    assertThat(got.contentType()).as("type of %s", k).isEqualTo(contentType);
  }

  private void wantStream(String k, byte[] content, String contentType) {
    Optional<ObjectStream> found = ObjectStoreCapabilities.open(store(), k);
    assertThat(found).as("open %s", k).isPresent();
    try (ObjectStream st = found.get()) {
      byte[] got = st.body().readAllBytes();
      assertThat(got).as("bytes of %s", k).isEqualTo(content);
      assertThat(st.size()).as("size of %s", k).isEqualTo(content.length);
      assertThat(st.contentType()).as("type of %s", k).isEqualTo(contentType);
    } catch (IOException e) {
      throw new IllegalStateException(e);
    }
  }

  private void wantAbsent(String k) {
    assertThat(store().get(k)).as("value under %s", k).isEmpty();
  }

  private static <T> T done(UploadResult<T> r) {
    return switch (r) {
      case UploadResult.Done<T> d -> d.value();
      case UploadResult.NotFound<T> n -> throw new AssertionError("the upload of " + n.key() + " was not found");
    };
  }

  private static void wantNotFound(UploadResult<?> r, String what) {
    assertThat(r).as(what).isInstanceOf(UploadResult.NotFound.class);
  }

  // ---- signed URLs -------------------------------------------------------------------------

  @Test
  public void aReadUrlAnswersTheValueWithItsTypeAndAMissingKeyWith404() {
    ObjectStore s = store();
    String k = key("report.pdf");
    s.put(k, "%PDF-1.7 report".getBytes(StandardCharsets.UTF_8), "application/pdf");
    SignedUrl u = ObjectStoreCapabilities.readUrl(s, k, ReadUrlOptions.defaults().withExpiry(Duration.ofMinutes(5)));
    assertThat(u.method()).isEqualTo("GET");
    assertThat(u.url()).startsWith("http");
    assertThat(u.expiresAt()).isAfter(Instant.now());
    Answer a = send("GET", u, null);
    assertThat(a.status()).isEqualTo(200);
    assertThat(new String(a.body(), StandardCharsets.UTF_8)).isEqualTo("%PDF-1.7 report");
    assertThat(a.header("Content-Type")).isEqualTo("application/pdf");
    // the URL is for reading: it does not accept a write
    assertThat(send("PUT", u, new byte[] {'x'}).ok()).as("PUT to a read URL").isFalse();
    wantObject(k, "%PDF-1.7 report".getBytes(StandardCharsets.UTF_8), "application/pdf");
    // signing does not look for the value: the URL of a missing key answers 404
    SignedUrl missing = ObjectStoreCapabilities.readUrl(s, key("nothing"), ReadUrlOptions.defaults());
    assertThat(send("GET", missing, null).status()).isEqualTo(404);
  }

  @Test
  public void aReadUrlSignedWithADownloadNameAnswersAnAttachment() {
    ObjectStore s = store();
    String k = key("a1b2c3");
    s.put(k, "invoice".getBytes(StandardCharsets.UTF_8));
    SignedUrl u = ObjectStoreCapabilities.readUrl(s, k, ReadUrlOptions.defaults().withDownloadName("invoice-2026-11.pdf"));
    Answer a = send("GET", u, null);
    assertThat(a.status()).isEqualTo(200);
    assertThat(new String(a.body(), StandardCharsets.UTF_8)).isEqualTo("invoice");
    assertThat(a.header("Content-Disposition")).isEqualTo("attachment; filename=\"invoice-2026-11.pdf\"");
  }

  @Test
  public void aWriteUrlStoresExactlyTheTypeAndTheSizeItWasSignedFor() {
    ObjectStore s = store();
    String k = key("photo.jpg");
    byte[] jpeg = pattern(2000, 3);
    SignedUrl u = ObjectStoreCapabilities.writeUrl(s, k, WriteUrlOptions.of("image/jpeg", jpeg.length).withExpiry(Duration.ofMinutes(5)));
    assertThat(u.method()).isEqualTo("PUT");
    assertThat(u.headers()).containsEntry("Content-Type", "image/jpeg");
    // another length, another type and no type at all are refused, and nothing is stored
    assertThat(send("PUT", u, Arrays.copyOf(jpeg, 1999)).ok()).as("a shorter body").isFalse();
    assertThat(send("PUT", u, concat(jpeg, new byte[] {1})).ok()).as("a longer body").isFalse();
    assertThat(send("PUT", u, u.url(), jpeg, Map.of("Content-Type", "text/html")).ok()).as("another content type").isFalse();
    wantAbsent(k);
    // the URL is for writing: it does not answer a read
    assertThat(send("GET", u, null).ok()).as("GET of a write URL").isFalse();
    Answer a = send("PUT", u, jpeg);
    assertThat(a.ok()).as("PUT: %s %s", a.status(), new String(a.body(), StandardCharsets.UTF_8)).isTrue();
    wantObject(k, jpeg, "image/jpeg");
    // a value written without a type is stored with the default one, which the client sends
    String k2 = key("blob");
    SignedUrl u2 = ObjectStoreCapabilities.writeUrl(s, k2, WriteUrlOptions.of(null, 3));
    assertThat(u2.headers()).containsEntry("Content-Type", StoredObject.DEFAULT_CONTENT_TYPE);
    assertThat(send("PUT", u2, new byte[] {1, 2, 3}).ok()).isTrue();
    wantObject(k2, new byte[] {1, 2, 3}, StoredObject.DEFAULT_CONTENT_TYPE);
  }

  /** Rewrites a signed URL to name another key, the way someone holding the URL could. */
  private static String otherKey(String signed, String from, String to) {
    String out = signed.replace(URLEncoder.encode(from, StandardCharsets.UTF_8), URLEncoder.encode(to, StandardCharsets.UTF_8));
    out = out.replace(from, to);
    if (out.equals(signed)) {
      fail("the key is not in the URL");
    }
    return out;
  }

  @Test
  public void aSignedUrlCannotBeTurnedIntoOneForAnotherKey() {
    ObjectStore s = store();
    String mine = key("mine");
    String theirs = key("theirs");
    s.put(mine, "mine".getBytes(StandardCharsets.UTF_8));
    s.put(theirs, "another client's bytes".getBytes(StandardCharsets.UTF_8));
    SignedUrl u = ObjectStoreCapabilities.readUrl(s, mine, ReadUrlOptions.defaults());
    Answer a = send("GET", u, otherKey(u.url(), mine, theirs), null, Map.of());
    assertThat(a.status()).isEqualTo(403);
    assertThat(new String(a.body(), StandardCharsets.UTF_8)).doesNotContain("another client's bytes");
    SignedUrl w = ObjectStoreCapabilities.writeUrl(s, mine, WriteUrlOptions.of("text/plain", 4));
    assertThat(send("PUT", w, otherKey(w.url(), mine, theirs), "evil".getBytes(StandardCharsets.UTF_8), Map.of()).status()).isEqualTo(403);
    assertThat(new String(s.get(theirs).orElseThrow(), StandardCharsets.UTF_8)).isEqualTo("another client's bytes");
  }

  @Test
  public void aSignedUrlStopsWorkingWhenItExpires() throws InterruptedException {
    ObjectStore s = store();
    String k = key("short-lived");
    s.put(k, new byte[] {'x'});
    SignedUrl u = ObjectStoreCapabilities.readUrl(s, k, ReadUrlOptions.defaults().withExpiry(Duration.ofSeconds(1)));
    for (int i = 0; i < 75; i++) { // fifteen seconds at most
      int status = send("GET", u, null).status();
      if (status == 403) {
        return;
      }
      assertThat(status).as("a URL signed for one second").isEqualTo(200);
      Thread.sleep(200);
    }
    fail("a URL signed for one second still answers");
  }

  @Test
  public void argumentsOfASignedUrlThatBreakARuleAreRefused() {
    ObjectStore s = store();
    String k = key("args");
    assertThatIllegalArgumentException().as("a bad key").isThrownBy(() -> ObjectStoreCapabilities.readUrl(s, "../x", ReadUrlOptions.defaults()));
    assertThatIllegalArgumentException()
        .as("an expiry under a second")
        .isThrownBy(() -> ObjectStoreCapabilities.readUrl(s, k, ReadUrlOptions.defaults().withExpiry(Duration.ofMillis(1))));
    assertThatIllegalArgumentException()
        .as("an expiry over seven days")
        .isThrownBy(
            () -> ObjectStoreCapabilities.readUrl(s, k, ReadUrlOptions.defaults().withExpiry(ObjectStoreCapabilities.MAX_URL_EXPIRY.plusSeconds(1))));
    for (String name : List.of("a b.pdf", "../x", "a/b", "q\".pdf", ".hidden", "é.pdf", "a".repeat(ObjectStoreCapabilities.MAX_DOWNLOAD_NAME_LENGTH + 1))) {
      assertThatIllegalArgumentException()
          .as("download name %s", name)
          .isThrownBy(() -> ObjectStoreCapabilities.readUrl(s, k, ReadUrlOptions.defaults().withDownloadName(name)));
    }
    assertThatIllegalArgumentException().as("a bad key").isThrownBy(() -> ObjectStoreCapabilities.writeUrl(s, "a//b", WriteUrlOptions.of(null, 1)));
    assertThatIllegalArgumentException().as("no size").isThrownBy(() -> ObjectStoreCapabilities.writeUrl(s, k, WriteUrlOptions.of(null, 0)));
    assertThatIllegalArgumentException().as("a negative size").isThrownBy(() -> ObjectStoreCapabilities.writeUrl(s, k, WriteUrlOptions.of(null, -1)));
    assertThatIllegalArgumentException()
        .as("a size over the stream limit")
        .isThrownBy(() -> ObjectStoreCapabilities.writeUrl(s, k, WriteUrlOptions.of(null, REQUIRED_STREAM_LIMIT + 1)));
    assertThatIllegalArgumentException()
        .as("a content type that is not one")
        .isThrownBy(() -> ObjectStoreCapabilities.writeUrl(s, k, WriteUrlOptions.of("not a type", 1)));
    assertThatIllegalArgumentException()
        .as("a negative expiry")
        .isThrownBy(() -> ObjectStoreCapabilities.writeUrl(s, k, WriteUrlOptions.of(null, 1).withExpiry(Duration.ofMinutes(-1))));
    // the longest expiry is accepted
    assertThat(ObjectStoreCapabilities.readUrl(s, k, ReadUrlOptions.defaults().withExpiry(ObjectStoreCapabilities.MAX_URL_EXPIRY))).isNotNull();
  }

  @Test
  public void aSignedUrlPrintsAsRedacted() {
    SignedUrl u = ObjectStoreCapabilities.readUrl(store(), key("secret"), ReadUrlOptions.defaults());
    assertThat(u.toString()).isEqualTo(SignedUrl.REDACTED).doesNotContain(u.url());
    assertThat(String.valueOf(List.of(u))).doesNotContain("http");
  }

  // ---- streaming ---------------------------------------------------------------------------

  @Test
  public void aStreamWrittenIsTheValueReadWholeOrAsAStream() {
    ObjectStore s = store();
    String k = key("export.csv");
    byte[] csv = pattern(3000, 1);
    ObjectStoreCapabilities.write(s, k, slow(csv), WriteOptions.of("text/csv"));
    wantStream(k, csv, "text/csv");
    wantObject(k, csv, "text/csv");
    // a streamed write replaces the value and its type
    ObjectStoreCapabilities.write(s, k, new ByteArrayInputStream("short".getBytes(StandardCharsets.UTF_8)), WriteOptions.of(null));
    wantStream(k, "short".getBytes(StandardCharsets.UTF_8), StoredObject.DEFAULT_CONTENT_TYPE);
    // a value put whole can be opened
    String k2 = key("whole");
    s.put(k2, new byte[] {0, 1, 2}, "image/png");
    wantStream(k2, new byte[] {0, 1, 2}, "image/png");
    // an empty stream is a value
    String k3 = key("empty");
    ObjectStoreCapabilities.write(s, k3, new ByteArrayInputStream(new byte[0]), WriteOptions.of(null));
    wantStream(k3, new byte[0], StoredObject.DEFAULT_CONTENT_TYPE);
    // a missing key is absent, not an error
    assertThat(ObjectStoreCapabilities.open(s, key("nothing"))).isEmpty();
    assertThatIllegalArgumentException().isThrownBy(() -> ObjectStoreCapabilities.open(s, "../x"));
    assertThatIllegalArgumentException()
        .isThrownBy(() -> ObjectStoreCapabilities.write(s, "a/", new ByteArrayInputStream(new byte[] {1}), WriteOptions.of(null)));
    assertThatIllegalArgumentException()
        .isThrownBy(() -> ObjectStoreCapabilities.write(s, k, new ByteArrayInputStream(new byte[] {1}), WriteOptions.of("nope nope")));
    assertThatIllegalArgumentException()
        .isThrownBy(() -> ObjectStoreCapabilities.write(s, k, new ByteArrayInputStream(new byte[] {1}), WriteOptions.of(null, -1)));
    // a value larger than the whole-value limit can be opened but not read whole
    String k4 = key("large");
    byte[] big = pattern(limit() + 1, 5);
    ObjectStoreCapabilities.write(s, k4, new ByteArrayInputStream(big), WriteOptions.of(null));
    wantStream(k4, big, StoredObject.DEFAULT_CONTENT_TYPE);
    assertThatThrownBy(() -> s.get(k4)).isInstanceOf(ObjectStoreException.class);
  }

  @Test
  public void aStreamOfAStatedSizeMustYieldExactlyThat() {
    ObjectStore s = store();
    String k = key("sized");
    s.put(k, "before".getBytes(StandardCharsets.UTF_8));
    byte[] data = pattern(1000, 2);
    assertThatIllegalArgumentException().as("more than stated").isThrownBy(() -> ObjectStoreCapabilities.write(s, k, slow(data), WriteOptions.of(null, 999)));
    assertThatIllegalArgumentException().as("fewer than stated").isThrownBy(() -> ObjectStoreCapabilities.write(s, k, slow(data), WriteOptions.of(null, 1001)));
    assertThat(new String(s.get(k).orElseThrow(), StandardCharsets.UTF_8)).as("a refused stream changed the value").isEqualTo("before");
    ObjectStoreCapabilities.write(s, k, slow(data), WriteOptions.of(null, 1000));
    wantStream(k, data, StoredObject.DEFAULT_CONTENT_TYPE);
  }

  @Test
  public void aStreamOverTheStreamLimitIsRefusedAndNothingIsStored() {
    ObjectStore s = store();
    String k = key("too-big");
    byte[] over = new byte[(int) REQUIRED_STREAM_LIMIT + 1];
    assertThatIllegalArgumentException().isThrownBy(() -> ObjectStoreCapabilities.write(s, k, new ByteArrayInputStream(over), WriteOptions.of(null)));
    assertThatIllegalArgumentException()
        .isThrownBy(() -> ObjectStoreCapabilities.write(s, k, new ByteArrayInputStream(over), WriteOptions.of(null, REQUIRED_STREAM_LIMIT + 1)));
    wantAbsent(k);
    assertThat(ObjectStoreCapabilities.open(s, k)).isEmpty();
  }

  @Test
  public void aStreamLongerThanOnePartIsStoredWhole() {
    String k = key("long.bin");
    // exactly the limit, and longer than the 8 MiB the s3 driver sends in one part
    byte[] longer = pattern((int) REQUIRED_STREAM_LIMIT, 9);
    ObjectStoreCapabilities.write(store(), k, slow(longer), WriteOptions.of("application/x-tar"));
    wantStream(k, longer, "application/x-tar");
  }

  // ---- listing -----------------------------------------------------------------------------

  private static List<String> keys(Page p) {
    List<String> out = new ArrayList<>();
    for (Page.Entry e : p.entries()) {
      out.add(e.key());
    }
    return out;
  }

  @Test
  public void aListingIsInKeyOrderByPrefixAPageAtATime() {
    ObjectStore s = store();
    String base = key("list");
    // in the order of the keys' bytes: '.' is before '/', which is before '0'
    List<String> want = List.of(base + "/a", base + "/b.x", base + "/b/c", base + "/b/d/e", base + "/b0");
    List<String> order = List.of(want.get(3), want.get(0), want.get(4), want.get(2), want.get(1));
    for (int i = 0; i < order.size(); i++) {
      s.put(order.get(i), new byte[i + 1], "text/plain");
    }
    s.put(base + "-sibling", new byte[] {1});
    // an unfinished upload is not a value
    Upload up = ObjectStoreCapabilities.startUpload(s, base + "/unfinished", null);
    try {
      Page all = ObjectStoreCapabilities.list(s, ListOptions.under(base + "/"));
      assertThat(keys(all)).isEqualTo(want);
      assertThat(all.next()).isEmpty();
      assertThat(all.entries().get(0).size()).isEqualTo(2);
      assertThat(all.entries().get(3).size()).isEqualTo(1);
      // a page at a time
      List<String> paged = new ArrayList<>();
      String after = "";
      int pages = 0;
      while (true) {
        Page page = ObjectStoreCapabilities.list(s, ListOptions.under(base + "/").withAfter(after).withLimit(2));
        assertThat(page.entries().size()).isLessThanOrEqualTo(2);
        paged.addAll(keys(page));
        pages++;
        if (page.next().isEmpty()) {
          break;
        }
        assertThat(pages).as("the listing ends").isLessThanOrEqualTo(5);
        after = page.next();
      }
      assertThat(paged).isEqualTo(want);
      assertThat(pages).isEqualTo(3);
      // a prefix is a prefix of the text: without the '/' it takes the sibling too
      List<String> wide = keys(ObjectStoreCapabilities.list(s, ListOptions.under(base)));
      assertThat(wide).hasSize(6);
      assertThat(wide.get(0)).isEqualTo(base + "-sibling");
      assertThat(keys(ObjectStoreCapabilities.list(s, ListOptions.under(base + "/b/")))).isEqualTo(want.subList(2, 4));
      // after need not be a key that exists
      assertThat(keys(ObjectStoreCapabilities.list(s, ListOptions.under(base + "/").withAfter(base + "/b/zzz")))).isEqualTo(want.subList(4, 5));
      Page none = ObjectStoreCapabilities.list(s, ListOptions.under(base + "/nothing/"));
      assertThat(none.entries()).isEmpty();
      assertThat(none.next()).isEmpty();
      // a deleted value leaves the listing
      s.delete(want.get(0));
      assertThat(keys(ObjectStoreCapabilities.list(s, ListOptions.under(base + "/")))).isEqualTo(want.subList(1, 5));
    } finally {
      ObjectStoreCapabilities.abortUpload(s, up);
    }
  }

  @Test
  public void aListingsArgumentsThatBreakARuleAreRefused() {
    ObjectStore s = store();
    for (String prefix : List.of("/", "a//", "../", "a/../", ".hidden/", "a b", "a//b")) {
      assertThatIllegalArgumentException().as("prefix %s", prefix).isThrownBy(() -> ObjectStoreCapabilities.list(s, ListOptions.under(prefix)));
    }
    assertThatIllegalArgumentException().as("an after that is not a key").isThrownBy(() -> ObjectStoreCapabilities.list(s, ListOptions.all().withAfter("a/")));
    assertThatIllegalArgumentException().as("a negative limit").isThrownBy(() -> ObjectStoreCapabilities.list(s, ListOptions.all().withLimit(-1)));
    assertThatIllegalArgumentException()
        .as("a limit over the most")
        .isThrownBy(() -> ObjectStoreCapabilities.list(s, ListOptions.all().withLimit(ObjectStoreCapabilities.MAX_LIST_LIMIT + 1)));
  }

  // ---- multipart uploads -------------------------------------------------------------------

  /** Sends one part to a part URL and returns it with the tag of the answer. */
  private Part putPart(Upload up, int number, byte[] content) {
    SignedUrl u = done(ObjectStoreCapabilities.partUrl(store(), up, number, PartUrlOptions.of(content.length)));
    assertThat(u.method()).isEqualTo("PUT");
    Answer a = send("PUT", u, content);
    assertThat(a.ok()).as("PUT of part %s: %s %s", number, a.status(), new String(a.body(), StandardCharsets.UTF_8)).isTrue();
    assertThat(a.header("ETag")).as("ETag of part %s", number).isNotEmpty();
    return new Part(number, a.header("ETag"));
  }

  @Test
  public void aMultipartUploadBecomesTheValueAtCompletion() {
    ObjectStore s = store();
    String k = key("video.mp4");
    s.put(k, "the earlier value".getBytes(StandardCharsets.UTF_8));
    int min = (int) ObjectStoreCapabilities.MIN_PART_BYTES;
    byte[] one = pattern(min, 1);
    byte[] two = pattern(min + 17, 2);
    byte[] three = pattern(1234, 3);
    Upload up = ObjectStoreCapabilities.startUpload(s, k, "video/mp4");
    assertThat(up.key()).isEqualTo(k);
    assertThat(up.id()).isNotEmpty();
    // parts in any order: by URL, and written by the application
    Part p3 = done(ObjectStoreCapabilities.writePart(s, up, 7, new ByteArrayInputStream(three), three.length));
    Part p1 = putPart(up, 1, one);
    // a part URL takes exactly its size
    SignedUrl shortUrl = done(ObjectStoreCapabilities.partUrl(s, up, 2, PartUrlOptions.of(two.length)));
    assertThat(send("PUT", shortUrl, Arrays.copyOf(two, 100)).ok()).as("a part of another length").isFalse();
    // a part written again replaces the earlier one
    putPart(up, 2, pattern(two.length, 99));
    Part p2 = putPart(up, 2, two);
    // until completion the earlier value is the value
    wantObject(k, "the earlier value".getBytes(StandardCharsets.UTF_8), StoredObject.DEFAULT_CONTENT_TYPE);
    long size = done(ObjectStoreCapabilities.completeUpload(s, up, List.of(p1, p2, p3)));
    byte[] whole = concat(one, two, three);
    assertThat(size).isEqualTo(whole.length);
    wantStream(k, whole, "video/mp4");
    // a completed upload is gone
    wantNotFound(ObjectStoreCapabilities.completeUpload(s, up, List.of(p1, p2, p3)), "completing again");
    wantNotFound(ObjectStoreCapabilities.writePart(s, up, 8, new ByteArrayInputStream(three), three.length), "a part after completion");
  }

  @Test
  public void aCompletionIsHeldToThePartsThatWereWritten() {
    ObjectStore s = store();
    String k = key("rules.bin");
    Upload up = ObjectStoreCapabilities.startUpload(s, k, null);
    byte[] small = pattern(100, 1);
    byte[] full = pattern((int) ObjectStoreCapabilities.MIN_PART_BYTES, 2);
    byte[] last = pattern(50, 3);
    Part p1 = done(ObjectStoreCapabilities.writePart(s, up, 1, new ByteArrayInputStream(small), small.length));
    Part p2 = done(ObjectStoreCapabilities.writePart(s, up, 2, new ByteArrayInputStream(full), full.length));
    Part p3 = done(ObjectStoreCapabilities.writePart(s, up, 3, new ByteArrayInputStream(last), last.length));
    assertThat(p2.number()).isEqualTo(2);
    assertThat(p2.etag()).isNotEmpty();
    assertThatIllegalArgumentException().as("no parts").isThrownBy(() -> ObjectStoreCapabilities.completeUpload(s, up, List.of()));
    assertThatIllegalArgumentException().as("out of order").isThrownBy(() -> ObjectStoreCapabilities.completeUpload(s, up, List.of(p2, p1)));
    assertThatIllegalArgumentException().as("a part twice").isThrownBy(() -> ObjectStoreCapabilities.completeUpload(s, up, List.of(p2, p2)));
    assertThatIllegalArgumentException().as("number zero").isThrownBy(() -> ObjectStoreCapabilities.completeUpload(s, up, List.of(new Part(0, "x"))));
    assertThatIllegalArgumentException().as("no tag").isThrownBy(() -> ObjectStoreCapabilities.completeUpload(s, up, List.of(new Part(2, ""))));
    assertThatIllegalArgumentException()
        .as("a part never written")
        .isThrownBy(() -> ObjectStoreCapabilities.completeUpload(s, up, List.of(p2, new Part(9, p3.etag()))));
    assertThatIllegalArgumentException()
        .as("a tag of another part")
        .isThrownBy(() -> ObjectStoreCapabilities.completeUpload(s, up, List.of(new Part(2, p3.etag()), p3)));
    assertThatIllegalArgumentException()
        .as("a part under 5 MiB that is not the last")
        .isThrownBy(() -> ObjectStoreCapabilities.completeUpload(s, up, List.of(p1, p2, p3)));
    assertThatIllegalArgumentException().as("part 0").isThrownBy(() -> ObjectStoreCapabilities.writePart(s, up, 0, new ByteArrayInputStream(small), 100));
    assertThatIllegalArgumentException()
        .as("part 10001")
        .isThrownBy(() -> ObjectStoreCapabilities.writePart(s, up, ObjectStoreCapabilities.MAX_PARTS + 1, new ByteArrayInputStream(small), 100));
    assertThatIllegalArgumentException().as("no size").isThrownBy(() -> ObjectStoreCapabilities.writePart(s, up, 4, new ByteArrayInputStream(small), 0));
    assertThatIllegalArgumentException()
        .as("longer than stated")
        .isThrownBy(() -> ObjectStoreCapabilities.writePart(s, up, 4, new ByteArrayInputStream(small), 99));
    assertThatIllegalArgumentException().as("a part URL without a size").isThrownBy(() -> ObjectStoreCapabilities.partUrl(s, up, 4, PartUrlOptions.of(0)));
    assertThatIllegalArgumentException().as("a bad key").isThrownBy(() -> ObjectStoreCapabilities.startUpload(s, "../x", null));
    assertThatIllegalArgumentException().as("a bad type").isThrownBy(() -> ObjectStoreCapabilities.startUpload(s, k, "no type"));
    wantAbsent(k);
    // every refusal left the upload open: the parts that fit complete it, tags with or without quotes
    Part bare = new Part(3, ObjectStoreCapabilities.bareEtag(p3.etag()));
    done(ObjectStoreCapabilities.completeUpload(s, up, List.of(p2, bare)));
    wantStream(k, concat(full, last), StoredObject.DEFAULT_CONTENT_TYPE);
  }

  @Test
  public void anAbortedUploadIsGoneAndAbortingIsIdempotent() {
    ObjectStore s = store();
    String k = key("abandoned.bin");
    Upload up = ObjectStoreCapabilities.startUpload(s, k, null);
    Part p = done(ObjectStoreCapabilities.writePart(s, up, 1, new ByteArrayInputStream("part".getBytes(StandardCharsets.UTF_8)), 4));
    ObjectStoreCapabilities.abortUpload(s, up);
    ObjectStoreCapabilities.abortUpload(s, up);
    wantNotFound(ObjectStoreCapabilities.completeUpload(s, up, List.of(p)), "completing an aborted upload");
    wantNotFound(
        ObjectStoreCapabilities.writePart(s, up, 2, new ByteArrayInputStream("part".getBytes(StandardCharsets.UTF_8)), 4), "a part of an aborted upload");
    wantAbsent(k);
    assertThatIllegalArgumentException().as("no id").isThrownBy(() -> ObjectStoreCapabilities.abortUpload(s, new Upload(k, "")));
    assertThatIllegalArgumentException().as("a line break").isThrownBy(() -> ObjectStoreCapabilities.abortUpload(s, new Upload(k, "a\nb")));
  }

  @Test
  public void anUploadOverTheStreamLimitIsRefusedAtCompletionAndAborted() {
    ObjectStore s = store();
    String k = key("over.bin");
    Upload up = ObjectStoreCapabilities.startUpload(s, k, null);
    // three parts, each allowed, 13 MiB together
    int min = (int) ObjectStoreCapabilities.MIN_PART_BYTES;
    int[] sizes = {min, min, 3 << 20};
    assertThat((long) sizes[0] + sizes[1] + sizes[2]).isGreaterThan(REQUIRED_STREAM_LIMIT);
    List<Part> parts = new ArrayList<>();
    for (int i = 0; i < sizes.length; i++) {
      parts.add(done(ObjectStoreCapabilities.writePart(s, up, i + 1, new ByteArrayInputStream(new byte[sizes[i]]), sizes[i])));
    }
    assertThatIllegalArgumentException().isThrownBy(() -> ObjectStoreCapabilities.completeUpload(s, up, parts));
    wantAbsent(k);
    wantNotFound(ObjectStoreCapabilities.completeUpload(s, up, parts.subList(0, 2)), "the refused upload was not aborted");
  }

  @Test
  public void uploadsStartedBeforeAMomentAreAbortedLaterOnesAreKept() {
    ObjectStore s = store();
    // what earlier cases may have left open, so that the count below is this case's alone
    ObjectStoreCapabilities.abortUploadsBefore(s, Instant.now().plus(Duration.ofHours(1)));
    String k = key("left-behind.bin");
    Upload up = ObjectStoreCapabilities.startUpload(s, k, null);
    done(ObjectStoreCapabilities.writePart(s, up, 1, new ByteArrayInputStream("part".getBytes(StandardCharsets.UTF_8)), 4));
    assertThat(ObjectStoreCapabilities.abortUploadsBefore(s, Instant.now().minus(Duration.ofHours(1)))).as("uploads started an hour ago").isZero();
    Part p = done(ObjectStoreCapabilities.writePart(s, up, 1, new ByteArrayInputStream("part".getBytes(StandardCharsets.UTF_8)), 4));
    assertThat(ObjectStoreCapabilities.abortUploadsBefore(s, Instant.now().plus(Duration.ofHours(1)))).as("uploads started before an hour from now").isEqualTo(1);
    wantNotFound(ObjectStoreCapabilities.completeUpload(s, up, List.of(p)), "completing a cleaned upload");
    wantAbsent(k);
    assertThat(ObjectStoreCapabilities.abortUploadsBefore(s, Instant.now().plus(Duration.ofHours(1)))).as("again").isZero();
  }
}
