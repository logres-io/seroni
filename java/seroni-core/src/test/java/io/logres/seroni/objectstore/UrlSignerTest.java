package io.logres.seroni.objectstore;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.junit.jupiter.api.Test;

/**
 * The signed URL of the memory and folder drivers (object-stores contract section 13): its format,
 * the contract's worked example to the letter, and every step of verification. The Go tests hold
 * the same example, so a URL one implementation signs, the other verifies.
 */
class UrlSignerTest {

  /** A test key: the bytes 0 to 31, as in the contract's worked example. */
  private static final String KEY_BYTES = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

  private static final String OTHER_BYTES = "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8";

  private static final String BASE = "https://files.example.test/object-stores";

  private final AtomicReference<Instant> now = new AtomicReference<>(Instant.parse("2026-12-03T10:00:00Z"));
  private final InstantSource clock = () -> now.get();
  private final MemoryObjectStore store = new MemoryObjectStore("t", 4096, 1 << 20, clock);

  private UrlSigner signer(String keys) {
    UrlSigner s = new UrlSigner(UrlSigner.parseKeys(keys), BASE, clock);
    store.bindSigner(s);
    return s;
  }

  private SignedUrlCheck verify(UrlSigner s, String method, String url) {
    String rest = url.substring(BASE.length() + 1);
    int q = rest.indexOf('?');
    return s.verify(method, rest.substring(0, q), rest.substring(q + 1), n -> n.equals("t") ? store : null);
  }

  private static String sign(String... fields) throws Exception {
    Mac mac = Mac.getInstance("HmacSHA256");
    mac.init(new SecretKeySpec(Base64.getUrlDecoder().decode(KEY_BYTES), "HmacSHA256"));
    for (String f : fields) {
      mac.update((f + "\n").getBytes(StandardCharsets.UTF_8));
    }
    return Base64.getUrlEncoder().withoutPadding().encodeToString(mac.doFinal());
  }

  @Test
  void theUrlsAreTheContractsToTheLetterWorkedExampleIncluded() throws Exception {
    signer("k1:" + KEY_BYTES);
    String exp = "1796292900"; // 2026-12-03T10:15:00Z
    SignedUrl read =
        ObjectStoreCapabilities.readUrl(store, "clients/c1/invoices/2026-11.pdf", ReadUrlOptions.defaults().withDownloadName("invoice.pdf"));
    // the contract's worked example (section 13.2), to the letter
    assertThat(read.url())
        .isEqualTo(
            BASE + "/t?v=1&key=clients%2Fc1%2Finvoices%2F2026-11.pdf&exp=1796292900&dl=invoice.pdf&kid=k1&sig=jLSUMPxG1JcVT3nCJeUr2hVzxi6H9_-QVRnMyugNSbg");
    assertThat(read.url())
        .endsWith(sign("fw-object-url-v1", "GET", "t", "clients/c1/invoices/2026-11.pdf", exp, "", "", "invoice.pdf", "", ""));
    assertThat(read.method()).isEqualTo("GET");
    assertThat(read.expiresAt()).isEqualTo(Instant.parse("2026-12-03T10:15:00Z"));
    assertThat(read.headers()).isEmpty();

    SignedUrl write = ObjectStoreCapabilities.writeUrl(store, "uploads/a1.txt", WriteUrlOptions.of("text/plain; charset=utf-8", 12));
    assertThat(write.url())
        .isEqualTo(
            BASE + "/t?v=1&key=uploads%2Fa1.txt&exp=" + exp + "&ct=text%2Fplain%3B+charset%3Dutf-8&len=12&kid=k1&sig="
                + sign("fw-object-url-v1", "PUT", "t", "uploads/a1.txt", exp, "text/plain; charset=utf-8", "12", "", "", ""));
    assertThat(write.headers()).isEqualTo(Map.of("Content-Type", "text/plain; charset=utf-8"));

    Upload up = ObjectStoreCapabilities.startUpload(store, "uploads/big.bin", null);
    SignedUrl part =
        ((UploadResult.Done<SignedUrl>) ObjectStoreCapabilities.partUrl(store, up, 3, PartUrlOptions.of(77).withExpiry(Duration.ofHours(1)))).value();
    String later = "1796295600"; // 2026-12-03T11:00:00Z
    assertThat(part.url())
        .isEqualTo(
            BASE + "/t?v=1&key=uploads%2Fbig.bin&exp=" + later + "&len=77&upload=" + up.id() + "&part=3&kid=k1&sig="
                + sign("fw-object-url-v1", "PUT", "t", "uploads/big.bin", later, "", "77", "", up.id(), "3"));
    assertThat(part.headers()).isEmpty();
  }

  @Test
  void aUrlItSignedIsAllowedForWhatItWasSignedFor() {
    UrlSigner s = signer("k1:" + KEY_BYTES);
    SignedUrl read = ObjectStoreCapabilities.readUrl(store, "a/b", ReadUrlOptions.defaults().withDownloadName("b.pdf"));
    SignedUrlCheck.Allowed ok = (SignedUrlCheck.Allowed) verify(s, "GET", read.url());
    assertThat(ok.request().key()).isEqualTo("a/b");
    assertThat(ok.request().downloadName()).isEqualTo("b.pdf");
    assertThat(ok.request().store()).isSameAs(store);
    assertThat(verify(s, "HEAD", read.url())).as("HEAD is verified as GET").isInstanceOf(SignedUrlCheck.Allowed.class);
    assertThat(verify(s, "PUT", read.url())).isInstanceOf(SignedUrlCheck.Invalid.class);
    SignedUrl write = ObjectStoreCapabilities.writeUrl(store, "a/c", WriteUrlOptions.of("image/png", 9));
    SignedRequest w = ((SignedUrlCheck.Allowed) verify(s, "PUT", write.url())).request();
    assertThat(w.contentType()).isEqualTo("image/png");
    assertThat(w.size()).isEqualTo(9);
    assertThat(w.isPart()).isFalse();
    assertThat(verify(s, "GET", write.url())).isInstanceOf(SignedUrlCheck.Invalid.class);
    // parameters the contract does not name are ignored
    assertThat(verify(s, "GET", read.url() + "&utm_source=mail")).isInstanceOf(SignedUrlCheck.Allowed.class);
  }

  @Test
  void everyStepOfVerificationRefusesWhatItMust() {
    UrlSigner s = signer("k1:" + KEY_BYTES);
    String url = ObjectStoreCapabilities.readUrl(store, "a/b", ReadUrlOptions.defaults()).url();
    String write = ObjectStoreCapabilities.writeUrl(store, "a/b", WriteUrlOptions.of(null, 3)).url();
    Map<String, String[]> cases =
        Map.ofEntries(
            Map.entry("a parameter twice", new String[] {"GET", url + "&key=a%2Fb"}),
            Map.entry("v is not 1", new String[] {"GET", url.replace("v=1", "v=2")}),
            Map.entry("no v", new String[] {"GET", url.replace("v=1&", "")}),
            Map.entry("no exp", new String[] {"GET", url.replaceAll("&exp=\\d+", "")}),
            Map.entry("a read with len", new String[] {"GET", url + "&len=3"}),
            Map.entry("a write without len", new String[] {"PUT", write.replace("&len=3", "")}),
            Map.entry("a write with dl", new String[] {"PUT", write + "&dl=x.pdf"}),
            Map.entry("a write with ct and a part", new String[] {"PUT", write + "&upload=x&part=1"}),
            Map.entry("an unknown kid", new String[] {"GET", url.replace("kid=k1", "kid=k2")}),
            Map.entry("another signature", new String[] {"GET", url.replace("&sig=", "&sig=A")}),
            Map.entry("a padded signature", new String[] {"GET", url + "="}),
            Map.entry("another key", new String[] {"GET", url.replace("key=a%2Fb", "key=a%2Fc")}),
            Map.entry("another store", new String[] {"GET", url.replace("/t?", "/u?")}),
            Map.entry("a semicolon", new String[] {"GET", url + ";x=1"}),
            Map.entry("a broken escape", new String[] {"GET", url + "&x=%zz"}),
            Map.entry("a method that is neither", new String[] {"DELETE", url}));
    cases.forEach((what, c) -> assertThat(verify(s, c[0], c[1])).as(what).isInstanceOf(SignedUrlCheck.Invalid.class));
    // the reason never carries the signature or the key
    SignedUrlCheck.Invalid bad = (SignedUrlCheck.Invalid) verify(s, "GET", url.replace("&sig=", "&sig=A"));
    assertThat(bad.reason()).doesNotContain(url.substring(url.indexOf("sig=") + 4)).doesNotContain(KEY_BYTES);
  }

  @Test
  void expiryIsCheckedAfterTheSignature() {
    UrlSigner s = signer("k1:" + KEY_BYTES);
    String url = ObjectStoreCapabilities.readUrl(store, "a/b", ReadUrlOptions.defaults().withExpiry(Duration.ofMinutes(1))).url();
    now.set(now.get().plusSeconds(59));
    assertThat(verify(s, "GET", url)).isInstanceOf(SignedUrlCheck.Allowed.class);
    now.set(now.get().plusSeconds(1));
    assertThat(verify(s, "GET", url)).isEqualTo(new SignedUrlCheck.Expired(Instant.parse("2026-12-03T10:01:00Z")));
    assertThat(verify(s, "GET", url.replace("&sig=", "&sig=A"))).isInstanceOf(SignedUrlCheck.Invalid.class);
  }

  @Test
  void aUrlSignedWithThePreviousKeyIsVerifiedAndTheCurrentOneSigns() {
    signer("k1:" + KEY_BYTES);
    String signedBefore = ObjectStoreCapabilities.readUrl(store, "a", ReadUrlOptions.defaults()).url();
    UrlSigner after = signer("k2:" + OTHER_BYTES + ", k1:" + KEY_BYTES);
    assertThat(verify(after, "GET", signedBefore)).isInstanceOf(SignedUrlCheck.Allowed.class);
    assertThat(ObjectStoreCapabilities.readUrl(store, "a", ReadUrlOptions.defaults()).url()).contains("&kid=k2&");
    UrlSigner only = signer("k2:" + OTHER_BYTES);
    assertThat(verify(only, "GET", signedBefore)).isInstanceOf(SignedUrlCheck.Invalid.class);
  }

  @Test
  void keysAreReadAndTheirFailuresNeverShowTheMaterial() {
    assertThat(UrlSigner.parseKeys("k1:" + KEY_BYTES + "==")).hasSize(1);
    assertThat(UrlSigner.parseKeys("a.b_c-1:" + KEY_BYTES + KEY_BYTES.substring(0, 20))).hasSize(1);
    for (String bad :
        List.of(
            KEY_BYTES, // no kid
            ":" + KEY_BYTES,
            "k 1:" + KEY_BYTES,
            "k1:" + KEY_BYTES.substring(0, 40), // 30 bytes
            "k1:" + KEY_BYTES.repeat(3), // over 64 bytes
            "k1:not*base64*at*all*AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "k1:" + KEY_BYTES + ",k1:" + OTHER_BYTES, // a kid twice
            "k1:" + KEY_BYTES + ",k2:" + OTHER_BYTES + ",k3:" + KEY_BYTES, // three keys
            "k1:" + KEY_BYTES + ",")) {
      assertThatIllegalArgumentException()
          .as(bad)
          .isThrownBy(() -> UrlSigner.parseKeys(bad))
          .satisfies(e -> assertThat(e.getMessage()).doesNotContain(KEY_BYTES.substring(0, 12)).doesNotContain(OTHER_BYTES.substring(0, 12)));
    }
    assertThat(UrlSigner.parseKeys("k1:" + KEY_BYTES).get(0).toString()).doesNotContain(KEY_BYTES.substring(0, 12));
    assertThat(UrlSigner.randomKey().kid).isEqualTo(UrlSigner.PROCESS_KID);
  }

  @Test
  void withoutABaseUrlTheStoreCannotSign() {
    store.bindSigner(new UrlSigner(List.of(UrlSigner.randomKey()), "", clock));
    assertThatThrownBy(() -> ObjectStoreCapabilities.readUrl(store, "a", ReadUrlOptions.defaults()))
        .isInstanceOf(ObjectStoreUnsupportedException.class)
        .hasMessageContaining("public-base-url");
  }

  @Test
  void queryEscapingIsGos() {
    assertThat(UrlSigner.queryEscape("a/b c;d=e~f_g.h-i+é")).isEqualTo("a%2Fb+c%3Bd%3De~f_g.h-i%2B%C3%A9");
  }
}
