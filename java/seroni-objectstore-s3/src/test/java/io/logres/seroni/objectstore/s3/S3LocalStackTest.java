package io.logres.seroni.objectstore.s3;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.objectstore.ObjectStore;
import io.logres.seroni.objectstore.ObjectStoreCapabilityContract;
import io.logres.seroni.objectstore.ObjectStores;
import java.net.URI;
import java.nio.file.Path;
import java.util.Map;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.api.io.TempDir;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.s3.S3Client;
import software.amazon.awssdk.services.s3.model.CreateBucketRequest;
import software.amazon.awssdk.services.s3.model.DeleteBucketRequest;
import software.amazon.awssdk.services.s3.model.DeleteObjectRequest;
import software.amazon.awssdk.services.s3.model.ListObjectsV2Request;
import software.amazon.awssdk.services.s3.model.S3Object;

/**
 * The same contract, the capabilities included, against a real S3-compatible service. Runs only when
 * {@code FW_S3_ENDPOINT} is set (for example {@code http://localhost:4566} for LocalStack); it makes
 * a bucket of its own and removes it. LocalStack must run with {@code
 * S3_SKIP_SIGNATURE_VALIDATION=0}: by default it does not check a presigned URL's signature, and the
 * cases that expect a changed URL, length or content type to be refused then fail.
 */
@EnabledIfEnvironmentVariable(named = "FW_S3_ENDPOINT", matches = ".+")
class S3LocalStackTest extends ObjectStoreCapabilityContract {

  private static final String BUCKET = "fw-objectstore-test-" + Long.toHexString(System.nanoTime());
  private static S3Client admin;
  private static Running<ObjectStores> app;
  private static ObjectStore store;

  @TempDir static Path dir;

  @BeforeAll
  static void start() {
    System.setProperty("aws.accessKeyId", "test");
    System.setProperty("aws.secretAccessKey", "test");
    URI endpoint = URI.create(System.getenv("FW_S3_ENDPOINT"));
    admin = S3Client.builder().endpointOverride(endpoint).region(Region.of("us-east-1")).forcePathStyle(true).build();
    admin.createBucket(CreateBucketRequest.builder().bucket(BUCKET).build());
    var s3Store =
        S3ObjectStores.s3(BUCKET)
            .withEndpoint(endpoint)
            .withRegion("us-east-1")
            .withPrefix("contract")
            .withMaxBytes(4096)
            .withMaxStreamBytes(REQUIRED_STREAM_LIMIT);
    App fw =
        App.create(
            "s3-localstack-test",
            AppOptions.builder().configDirectory(dir).environment(Map.of()).build());
    ObjectStores.declare(fw);
    app = fw.start(b -> ObjectStores.builder(b).storeFactory("s3", s3Store::create).build());
    store = app.services().get("s3");
  }

  @AfterAll
  static void stop() {
    io.logres.seroni.objectstore.ObjectStoreCapabilities.abortUploadsBefore(store, java.time.Instant.now().plusSeconds(3600));
    app.close();
    for (S3Object o : admin.listObjectsV2(ListObjectsV2Request.builder().bucket(BUCKET).build()).contents()) {
      admin.deleteObject(DeleteObjectRequest.builder().bucket(BUCKET).key(o.key()).build());
    }
    admin.deleteBucket(DeleteBucketRequest.builder().bucket(BUCKET).build());
    admin.close();
  }

  @Override
  protected ObjectStore store() {
    return store;
  }

  @Override
  protected int limit() {
    return 4096;
  }
}
