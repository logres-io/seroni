package io.logres.seroni.objectstore.s3;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.objectstore.ObjectStore;
import io.logres.seroni.objectstore.ListOptions;
import io.logres.seroni.objectstore.Multiparter;
import io.logres.seroni.objectstore.ObjectStoreCapabilities;
import io.logres.seroni.objectstore.ObjectStoreCapabilityContract;
import io.logres.seroni.objectstore.Page;
import io.logres.seroni.objectstore.PartUrlOptions;
import io.logres.seroni.objectstore.SignedUrl;
import io.logres.seroni.objectstore.Upload;
import io.logres.seroni.objectstore.UploadResult;
import io.logres.seroni.objectstore.WriteOptions;
import io.logres.seroni.objectstore.WriteUrlOptions;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.SequenceInputStream;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import io.logres.seroni.objectstore.ObjectStoreException;
import io.logres.seroni.objectstore.ObjectStores;
import io.logres.seroni.objectstore.StoredObject;
import java.nio.file.Path;
import java.util.Map;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * The S3 driver against an in-process S3: the real SDK, real HTTP, plain S3 semantics, presigned
 * URLs verified with the SDK's own signer.
 */
class S3ObjectStoreTest extends ObjectStoreCapabilityContract {

  private static FakeS3 s3;
  private static Running<ObjectStores> app;
  private static ObjectStore store;

  @TempDir static Path dir;

  @BeforeAll
  static void start() throws Exception {
    System.setProperty("aws.accessKeyId", "test");
    System.setProperty("aws.secretAccessKey", "test");
    s3 = new FakeS3("test-bucket");
    var s3Store =
        S3ObjectStores.s3("test-bucket")
            .withEndpoint(s3.endpoint())
            .withRegion("us-east-1")
            .withPrefix("p/q")
            .withMaxBytes(4096)
            .withMaxStreamBytes(REQUIRED_STREAM_LIMIT);
    App fw =
        App.create(
            "s3-object-store-test",
            AppOptions.builder().configDirectory(dir).environment(Map.of()).build());
    ObjectStores.declare(fw);
    app = fw.start(b -> ObjectStores.builder(b).storeFactory("s3", s3Store::create).build());
    store = app.services().get("s3");
  }

  @AfterAll
  static void stop() throws Exception {
    app.close();
    s3.close();
  }

  @Override
  protected ObjectStore store() {
    return store;
  }

  @Override
  protected int limit() {
    return 4096;
  }

  @Test
  void valuesLiveUnderThePrefixInTheBucket() {
    store.put("hello/world.json", new byte[] {1, 2});
    assertThat(s3.objects).containsKey("p/q/hello/world.json");
  }

  @Test
  void theContentTypeIsTheObjectsContentTypeAndS3sOwnDefaultReadsAsOctetStream() {
    store.put("typed/photo", new byte[] {1}, "image/jpeg");
    assertThat(s3.types).containsEntry("p/q/typed/photo", "image/jpeg");
    // an object put by another tool without a type: S3 answers binary/octet-stream
    s3.objects.put("p/q/typed/foreign", new byte[] {2});
    s3.types.put("p/q/typed/foreign", "binary/octet-stream");
    assertThat(store.read("typed/foreign").orElseThrow().contentType()).isEqualTo(StoredObject.DEFAULT_CONTENT_TYPE);
  }

  @Test
  void aServerErrorOnReadWriteAndDeleteIsAnObjectStoreException() {
    s3.failNext.set(100);
    try {
      assertThatThrownBy(() -> store.get("x")).isInstanceOf(ObjectStoreException.class).hasMessageContaining("cannot read 'x'");
      assertThatThrownBy(() -> store.put("x", new byte[] {1})).isInstanceOf(ObjectStoreException.class).hasMessageContaining("cannot write 'x'");
      assertThatThrownBy(() -> store.delete("x")).isInstanceOf(ObjectStoreException.class).hasMessageContaining("cannot delete 'x'");
    } finally {
      s3.failNext.set(0);
    }
  }

  @Test
  void aMissingBucketFailsStartupNamingTheStore() throws Exception {
    var lostStore =
        S3ObjectStores.s3("no-such-bucket").withEndpoint(s3.endpoint()).withRegion("us-east-1");
    Throwable t =
        org.assertj.core.api.Assertions.catchThrowable(
            () -> {
              App fw =
                  App.create(
                      "s3-missing-bucket",
                      AppOptions.builder().configDirectory(dir).environment(Map.of()).build());
              ObjectStores.declare(fw);
              fw.start(b -> ObjectStores.builder(b).storeFactory("lost", lostStore::create).build())
                  .close();
            });
    assertThat(t).isInstanceOf(StartupException.class);
    assertThat(t.getMessage()).contains("object store 'lost'").contains("no-such-bucket");
  }

  @Test
  void verifyAtStartupCanBeTurnedOff() {
    var quietStore =
        S3ObjectStores.s3("no-such-bucket")
            .withEndpoint(s3.endpoint())
            .withRegion("us-east-1")
            .withVerifyAtStartup(false);
    App fw =
        App.create(
            "s3-no-verify",
            AppOptions.builder().configDirectory(dir).environment(Map.of()).build());
    ObjectStores.declare(fw);
    try (Running<ObjectStores> a =
        fw.start(b -> ObjectStores.builder(b).storeFactory("quiet", quietStore::create).build())) {
      assertThat(a.services().get("quiet")).isNotNull();
    }
  }

  @Test
  void badBucketNamesAndPrefixesAreRefusedWhenBuilt() {
    for (String bad : new String[] {"", "UPPER", "a", "has space", "-lead", "trail-"}) {
      assertThatThrownBy(() -> S3ObjectStores.s3(bad)).as(bad).isInstanceOf(IllegalArgumentException.class);
    }
    assertThatThrownBy(() -> S3ObjectStores.s3("good-name").withPrefix("../x")).isInstanceOf(IllegalArgumentException.class);
  }

  @Test
  void aWriteUrlHasTheLengthAndTheTypeAmongItsSignedHeaders() {
    SignedUrl u = ObjectStoreCapabilities.writeUrl(store, "a/b.jpg", WriteUrlOptions.of("image/jpeg", 10).withExpiry(Duration.ofHours(1)));
    assertThat(u.url())
        .startsWith(s3.endpoint() + "/test-bucket/p/q/a/b.jpg?")
        .contains("X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost")
        .contains("X-Amz-Expires=3600")
        .contains("X-Amz-Algorithm=AWS4-HMAC-SHA256");
    assertThat(u.method()).isEqualTo("PUT");
    assertThat(u.headers()).containsExactlyEntriesOf(java.util.Map.of("Content-Type", "image/jpeg"));
    Upload up = ObjectStoreCapabilities.startUpload(store, "a/big.bin", null);
    SignedUrl p = ((UploadResult.Done<SignedUrl>) ObjectStoreCapabilities.partUrl(store, up, 3, PartUrlOptions.of(77))).value();
    assertThat(p.url()).contains("X-Amz-SignedHeaders=content-length%3Bhost").contains("partNumber=3");
    ObjectStoreCapabilities.abortUpload(store, up);
  }

  @Test
  void anObjectUnderThePrefixWhoseNameIsNotAKeyIsLeftOutOfAListing() {
    store.put("l/a", new byte[] {1});
    store.put("l/c", new byte[] {1});
    s3.objects.put("p/q/l/b with a space", new byte[] {1});
    s3.objects.put("p/q/l/b/", new byte[] {1});
    List<String> keys = new ArrayList<>();
    String after = "";
    for (int i = 0; i < 10; i++) {
      Page page = ObjectStoreCapabilities.list(store, ListOptions.under("l/").withAfter(after).withLimit(1));
      page.entries().forEach(e -> keys.add(e.key()));
      after = page.next();
      if (after.isEmpty()) {
        break;
      }
    }
    assertThat(keys).containsExactly("l/a", "l/c");
  }

  @Test
  void aStreamThatFailsAfterTheFirstPartLeavesNoUploadBehind() {
    InputStream broken =
        new SequenceInputStream(
            new ByteArrayInputStream(new byte[9 << 20]),
            new InputStream() {
              @Override
              public int read() throws IOException {
                throw new IOException("the source broke");
              }
            });
    assertThatThrownBy(() -> ObjectStoreCapabilities.write(store, "s/broken.bin", broken, WriteOptions.of(null)))
        .isInstanceOf(ObjectStoreException.class)
        .hasMessageContaining("cannot write 's/broken.bin'");
    assertThat(s3.uploads.values()).noneMatch(u -> u.key().equals("p/q/s/broken.bin"));
    assertThat(s3.objects).doesNotContainKey("p/q/s/broken.bin");
  }

  @Test
  void aServerErrorOnTheCapabilitiesIsAnObjectStoreException() {
    s3.failNext.set(1000);
    try {
      assertThatThrownBy(() -> ObjectStoreCapabilities.list(store, ListOptions.all())).isInstanceOf(ObjectStoreException.class).hasMessageContaining("cannot list");
      assertThatThrownBy(() -> ObjectStoreCapabilities.open(store, "x")).isInstanceOf(ObjectStoreException.class).hasMessageContaining("cannot read 'x'");
      assertThatThrownBy(() -> ObjectStoreCapabilities.startUpload(store, "x", null))
          .isInstanceOf(ObjectStoreException.class)
          .hasMessageContaining("cannot start an upload to 'x'");
      assertThatThrownBy(() -> ObjectStoreCapabilities.abortUploadsBefore(store, Instant.EPOCH))
          .isInstanceOf(ObjectStoreException.class)
          .hasMessageContaining("cannot list the unfinished uploads");
    } finally {
      s3.failNext.set(0);
    }
  }

  @Test
  void theCleanupLoopCanBeToldToLeaveAStoreToItsLifecycleRule() {
    assertThat(((Multiparter) store).cleansUploads()).isTrue();
    var quietStore =
        S3ObjectStores.s3("test-bucket")
            .withEndpoint(s3.endpoint())
            .withRegion("us-east-1")
            .withUploadCleanup(false);
    App fw =
        App.create(
            "s3-no-cleanup",
            AppOptions.builder().configDirectory(dir).environment(Map.of()).build());
    ObjectStores.declare(fw);
    try (Running<ObjectStores> a =
        fw.start(b -> ObjectStores.builder(b).storeFactory("quiet", quietStore::create).build())) {
      assertThat(((Multiparter) a.services().get("quiet")).cleansUploads()).isFalse();
    }
    assertThatThrownBy(() -> S3ObjectStores.s3("good-name").withMaxStreamBytes(0)).isInstanceOf(IllegalArgumentException.class);
  }
}
