package io.logres.seroni.objectstore.s3;

import io.logres.seroni.objectstore.ListOptions;
import io.logres.seroni.objectstore.Lister;
import io.logres.seroni.objectstore.Multiparter;
import io.logres.seroni.objectstore.ObjectKeys;
import io.logres.seroni.objectstore.ObjectStore;
import io.logres.seroni.objectstore.ObjectStoreCapabilities;
import io.logres.seroni.objectstore.ObjectStoreException;
import io.logres.seroni.objectstore.ObjectStream;
import io.logres.seroni.objectstore.Page;
import io.logres.seroni.objectstore.Part;
import io.logres.seroni.objectstore.PartUrlOptions;
import io.logres.seroni.objectstore.Presigner;
import io.logres.seroni.objectstore.ReadUrlOptions;
import io.logres.seroni.objectstore.SignedUrl;
import io.logres.seroni.objectstore.StoredObject;
import io.logres.seroni.objectstore.Streamer;
import io.logres.seroni.objectstore.Upload;
import io.logres.seroni.objectstore.UploadResult;
import io.logres.seroni.objectstore.WriteOptions;
import io.logres.seroni.objectstore.WriteUrlOptions;
import java.io.IOException;
import java.io.InputStream;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.jspecify.annotations.Nullable;
import software.amazon.awssdk.auth.credentials.DefaultCredentialsProvider;
import software.amazon.awssdk.awscore.exception.AwsServiceException;
import software.amazon.awssdk.awscore.presigner.PresignedRequest;
import software.amazon.awssdk.core.ResponseInputStream;
import software.amazon.awssdk.core.checksums.RequestChecksumCalculation;
import software.amazon.awssdk.core.checksums.ResponseChecksumValidation;
import software.amazon.awssdk.core.exception.SdkException;
import software.amazon.awssdk.core.sync.RequestBody;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.s3.S3Client;
import software.amazon.awssdk.services.s3.S3ClientBuilder;
import software.amazon.awssdk.services.s3.S3Configuration;
import software.amazon.awssdk.services.s3.S3ServiceClientConfiguration;
import software.amazon.awssdk.services.s3.model.AbortMultipartUploadRequest;
import software.amazon.awssdk.services.s3.model.CompleteMultipartUploadRequest;
import software.amazon.awssdk.services.s3.model.CompletedMultipartUpload;
import software.amazon.awssdk.services.s3.model.CompletedPart;
import software.amazon.awssdk.services.s3.model.CreateMultipartUploadRequest;
import software.amazon.awssdk.services.s3.model.CreateMultipartUploadResponse;
import software.amazon.awssdk.services.s3.model.DeleteObjectRequest;
import software.amazon.awssdk.services.s3.model.GetObjectRequest;
import software.amazon.awssdk.services.s3.model.GetObjectResponse;
import software.amazon.awssdk.services.s3.model.HeadBucketRequest;
import software.amazon.awssdk.services.s3.model.ListMultipartUploadsRequest;
import software.amazon.awssdk.services.s3.model.ListMultipartUploadsResponse;
import software.amazon.awssdk.services.s3.model.ListObjectsV2Request;
import software.amazon.awssdk.services.s3.model.ListObjectsV2Response;
import software.amazon.awssdk.services.s3.model.ListPartsRequest;
import software.amazon.awssdk.services.s3.model.ListPartsResponse;
import software.amazon.awssdk.services.s3.model.MultipartUpload;
import software.amazon.awssdk.services.s3.model.NoSuchKeyException;
import software.amazon.awssdk.services.s3.model.PutObjectRequest;
import software.amazon.awssdk.services.s3.model.S3Object;
import software.amazon.awssdk.services.s3.model.UploadPartRequest;
import software.amazon.awssdk.services.s3.model.UploadPartResponse;
import software.amazon.awssdk.services.s3.presigner.S3Presigner;
import software.amazon.awssdk.services.s3.presigner.model.GetObjectPresignRequest;
import software.amazon.awssdk.services.s3.presigner.model.PutObjectPresignRequest;
import software.amazon.awssdk.services.s3.presigner.model.UploadPartPresignRequest;

/**
 * Values as S3 objects. Closing the store closes the SDK client and its presigner.
 *
 * <p>The capabilities beside the whole-value operations (object-stores contract sections 12 to 16):
 * signed URLs are made by the SDK's presigner over the store's own client (Signature Version 4 in
 * the query string), so with the same credentials, region, endpoint and addressing as every other
 * call; a streamed write is read a part at a time (8 MiB, more when the stream limit needs more than
 * 10,000 parts), one {@code PutObject} when it ends within the first part, else a multipart upload
 * the driver starts, completes and, on any failure, aborts.
 */
final class S3ObjectStore implements ObjectStore, Presigner, Streamer, Lister, Multiparter, AutoCloseable {

  /** The part size of a streamed write: 8 MiB, held in memory one at a time. */
  private static final long STREAM_PART_BYTES = 8L << 20;

  private final String name;
  private final S3Client client;
  private final S3Presigner presigner;
  private final String bucket;
  private final String prefix;
  private final int maxBytes;
  private final long maxStream;
  private final boolean cleanup;
  private final InstantSource clock;

  private S3ObjectStore(
      String name,
      S3Client client,
      S3Presigner presigner,
      String bucket,
      String prefix,
      int maxBytes,
      long maxStream,
      boolean cleanup,
      InstantSource clock) {
    this.name = name;
    this.client = client;
    this.presigner = presigner;
    this.bucket = bucket;
    this.prefix = prefix;
    this.maxBytes = maxBytes;
    this.maxStream = maxStream;
    this.cleanup = cleanup;
    this.clock = clock;
  }

  static S3ObjectStore open(String name, S3ObjectStores.S3Store config, InstantSource clock) {
    S3ClientBuilder b = S3Client.builder().credentialsProvider(DefaultCredentialsProvider.builder().build());
    if (config.region() != null) {
      b.region(Region.of(config.region()));
    }
    if (config.endpoint() != null) {
      // S3-compatible services: path-style addressing, and checksums only where required (not all accept the trailer).
      b.endpointOverride(config.endpoint())
          .forcePathStyle(true)
          .requestChecksumCalculation(RequestChecksumCalculation.WHEN_REQUIRED)
          .responseChecksumValidation(ResponseChecksumValidation.WHEN_REQUIRED);
    }
    S3Client client = b.build();
    try {
      if (config.verifyAtStartup()) {
        client.headBucket(HeadBucketRequest.builder().bucket(config.bucket()).build());
      }
    } catch (RuntimeException e) {
      client.close();
      throw new IllegalStateException(
          "S3 bucket '" + config.bucket() + "' cannot be reached (it must exist, and the role needs s3:ListBucket; or turn off verifyAtStartup): " + e.getMessage(), e);
    }
    // The presigner signs with the client's own credentials, region, endpoint and addressing. Given
    // the client alone it still looks the region up on the SDK's default chain, so both are passed.
    S3ServiceClientConfiguration cc = client.serviceClientConfiguration();
    S3Presigner.Builder pb =
        S3Presigner.builder()
            .s3Client(client)
            .region(cc.region())
            .credentialsProvider(cc.credentialsProvider())
            .serviceConfiguration(S3Configuration.builder().pathStyleAccessEnabled(config.endpoint() != null).build());
    if (config.endpoint() != null) {
      pb.endpointOverride(config.endpoint());
    }
    S3Presigner presigner;
    try {
      presigner = pb.build();
    } catch (RuntimeException e) {
      client.close();
      throw e;
    }
    String p = config.prefix() == null ? "" : config.prefix() + "/";
    return new S3ObjectStore(
        name, client, presigner, config.bucket(), p, config.maxBytes(), config.maxStreamBytes(), config.uploadCleanup(), clock);
  }

  @Override
  public String name() {
    return name;
  }

  private ObjectStoreException fail(String op, String key, Exception e) {
    return new ObjectStoreException("object store '" + name + "': cannot " + op + " '" + key + "': " + e.getMessage(), e);
  }

  private ObjectStoreException failStore(String what, Exception e) {
    return new ObjectStoreException("object store '" + name + "': cannot " + what + ": " + e.getMessage(), e);
  }

  private static boolean isCode(SdkException e, String code) {
    return e instanceof AwsServiceException a && a.awsErrorDetails() != null && code.equals(a.awsErrorDetails().errorCode());
  }

  @Override
  public void put(String key, byte[] content) {
    put(key, content, StoredObject.DEFAULT_CONTENT_TYPE);
  }

  @Override
  public void put(String key, byte[] content, @Nullable String contentType) {
    ObjectKeys.check(key);
    String type = StoredObject.checkContentType(contentType);
    if (content.length > maxBytes) {
      throw new IllegalArgumentException("content is " + content.length + " bytes, over the store's limit of " + maxBytes);
    }
    try {
      client.putObject(PutObjectRequest.builder().bucket(bucket).key(prefix + key).contentType(type).build(), RequestBody.fromBytes(content));
    } catch (SdkException e) {
      throw fail("write", key, e);
    }
  }

  @Override
  public Optional<byte[]> get(String key) {
    return read(key).map(StoredObject::content);
  }

  /**
   * The object's bytes and {@code Content-Type}. An object put by something else without a type
   * (S3 answers {@code binary/octet-stream}) reads as {@link StoredObject#DEFAULT_CONTENT_TYPE}.
   */
  @Override
  public Optional<StoredObject> read(String key) {
    ObjectKeys.check(key);
    try (ResponseInputStream<GetObjectResponse> in =
        client.getObject(GetObjectRequest.builder().bucket(bucket).key(prefix + key).build())) {
      Long length = in.response().contentLength();
      if (length != null && length > maxBytes) {
        in.abort();
        throw new ObjectStoreException(
            "object store '" + name + "': '" + key + "' is " + length + " bytes, over the limit of " + maxBytes);
      }
      byte[] content = in.readNBytes(maxBytes + 1);
      if (content.length > maxBytes) {
        throw new ObjectStoreException("object store '" + name + "': '" + key + "' is over the limit of " + maxBytes);
      }
      return Optional.of(new StoredObject(content, contentType(key, in.response().contentType())));
    } catch (NoSuchKeyException e) {
      return Optional.empty();
    } catch (SdkException | IOException e) {
      throw fail("read", key, e);
    }
  }

  /** An object's type as stored: S3's own default reads as the framework's. */
  private String contentType(String key, @Nullable String type) {
    if (type == null || type.isBlank() || type.equals("binary/octet-stream")) {
      return StoredObject.DEFAULT_CONTENT_TYPE;
    }
    try {
      return StoredObject.checkContentType(type);
    } catch (IllegalArgumentException e) {
      // an object something else put with a Content-Type that is not a media type
      throw new ObjectStoreException("object store '" + name + "': the content type of '" + key + "' is not a media type", e);
    }
  }

  @Override
  public void delete(String key) {
    ObjectKeys.check(key);
    try {
      client.deleteObject(DeleteObjectRequest.builder().bucket(bucket).key(prefix + key).build());
    } catch (SdkException e) {
      throw fail("delete", key, e);
    }
  }

  @Override
  public void close() {
    presigner.close();
    client.close();
  }

  // ---- signed URLs -------------------------------------------------------------------------

  /** Signs a {@code GetObject}; the download name becomes {@code response-content-disposition}. */
  @Override
  public SignedUrl presignRead(String key, ReadUrlOptions options) {
    ObjectKeys.check(key);
    GetObjectRequest.Builder get = GetObjectRequest.builder().bucket(bucket).key(prefix + key);
    String download = options.downloadName();
    if (download != null && !download.isEmpty()) {
      get.responseContentDisposition("attachment; filename=\"" + download + "\"");
    }
    PresignedRequest req;
    try {
      req = presigner.presignGetObject(GetObjectPresignRequest.builder().signatureDuration(options.expiry()).getObjectRequest(get.build()).build());
    } catch (SdkException e) {
      throw fail("sign a URL for", key, e);
    }
    return new SignedUrl("GET", req.url().toString(), Map.of(), clock.instant().plus(options.expiry()));
  }

  /**
   * Signs a {@code PutObject} with {@code content-type} and {@code content-length} among the signed
   * headers, so S3 refuses a request whose type or length differs.
   */
  @Override
  public SignedUrl presignWrite(String key, WriteUrlOptions options) {
    ObjectKeys.check(key);
    ObjectStoreCapabilities.checkStreamSize(options.size(), maxStream);
    String type = StoredObject.checkContentType(options.contentType());
    PresignedRequest req;
    try {
      req =
          presigner.presignPutObject(
              PutObjectPresignRequest.builder()
                  .signatureDuration(options.expiry())
                  .putObjectRequest(
                      PutObjectRequest.builder().bucket(bucket).key(prefix + key).contentType(type).contentLength(options.size()).build())
                  .build());
    } catch (SdkException e) {
      throw fail("sign a URL for", key, e);
    }
    signedLength(req, key);
    return new SignedUrl("PUT", req.url().toString(), Map.of("Content-Type", type), clock.instant().plus(options.expiry()));
  }

  /**
   * Makes sure the SDK put the length among the signed headers: the size bound of a write URL rests
   * on it, so a URL without it is never handed out.
   */
  private void signedLength(PresignedRequest req, String key) {
    for (String header : req.signedHeaders().keySet()) {
      if (header.equalsIgnoreCase("Content-Length")) {
        return;
      }
    }
    throw new ObjectStoreException("object store '" + name + "': cannot sign a URL for '" + key + "': the SDK did not sign the content length");
  }

  // ---- streaming ---------------------------------------------------------------------------

  /** The object's body as S3 sends it. */
  @Override
  public Optional<ObjectStream> openStream(String key) {
    ObjectKeys.check(key);
    ResponseInputStream<GetObjectResponse> in;
    try {
      in = client.getObject(GetObjectRequest.builder().bucket(bucket).key(prefix + key).build());
    } catch (NoSuchKeyException e) {
      return Optional.empty();
    } catch (SdkException e) {
      throw fail("read", key, e);
    }
    try {
      Long length = in.response().contentLength();
      return Optional.of(new ObjectStream(in, length == null ? -1 : length, contentType(key, in.response().contentType())));
    } catch (RuntimeException e) {
      in.abort();
      throw e;
    }
  }

  /** The part size of a streamed write: 8 MiB, or more when the stream limit needs more than 10,000 parts. */
  private long partSize() {
    return Math.max(STREAM_PART_BYTES, (maxStream + ObjectStoreCapabilities.MAX_PARTS - 1) / ObjectStoreCapabilities.MAX_PARTS);
  }

  /**
   * Reads the stream a part at a time. A stream that ends within the first part is one {@code
   * PutObject}; a longer one is a multipart upload this driver starts, completes and, on any
   * failure, aborts. The stream need not be of known length, and at most one part is in memory.
   */
  @Override
  public void writeStream(String key, InputStream content, WriteOptions options) {
    ObjectKeys.check(key);
    String type = StoredObject.checkContentType(options.contentType());
    long stated = options.size();
    long limit = maxStream;
    if (stated > 0) {
      ObjectStoreCapabilities.checkStreamSize(stated, limit);
      limit = stated;
    }
    // One byte more than allowed may be read, to see that the stream has more.
    long[] left = {limit < Long.MAX_VALUE ? limit + 1 : limit};
    int size = (int) Math.min(partSize(), Integer.MAX_VALUE - 8);
    byte[] first = readPart(content, size, left, key);
    long total = first.length;
    boolean ended = first.length < size;
    check(total, ended, limit, stated);
    if (ended) {
      try {
        client.putObject(PutObjectRequest.builder().bucket(bucket).key(prefix + key).contentType(type).build(), RequestBody.fromBytes(first));
      } catch (SdkException e) {
        throw fail("write", key, e);
      }
      return;
    }
    Upload up = startUpload(key, type);
    boolean done = false;
    try {
      List<CompletedPart> parts = new ArrayList<>();
      byte[] buf = first;
      for (int n = 1; ; n++) {
        UploadPartResponse out;
        try {
          out =
              client.uploadPart(
                  UploadPartRequest.builder().bucket(bucket).key(prefix + key).uploadId(up.id()).partNumber(n).build(),
                  RequestBody.fromBytes(buf));
        } catch (SdkException e) {
          throw fail("write", key, e);
        }
        parts.add(CompletedPart.builder().partNumber(n).eTag(out.eTag()).build());
        if (ended) {
          break;
        }
        buf = readPart(content, size, left, key);
        ended = buf.length < size;
        total += buf.length;
        check(total, ended, limit, stated);
        if (buf.length == 0) {
          break; // the stream ended exactly at a part's end
        }
      }
      try {
        client.completeMultipartUpload(
            CompleteMultipartUploadRequest.builder()
                .bucket(bucket)
                .key(prefix + key)
                .uploadId(up.id())
                .multipartUpload(CompletedMultipartUpload.builder().parts(parts).build())
                .build());
      } catch (SdkException e) {
        throw fail("write", key, e);
      }
      done = true;
    } finally {
      if (!done) {
        try {
          abortUpload(up);
        } catch (RuntimeException ignored) {
          // the clean-up loop or the bucket's lifecycle rule takes what is left
        }
      }
    }
  }

  private static void check(long total, boolean ended, long limit, long stated) {
    if (total > limit && stated > 0) {
      throw new IllegalArgumentException("the content is longer than the " + stated + " bytes stated");
    }
    if (total > limit) {
      ObjectStoreCapabilities.checkStreamSize(total, limit);
    }
    if (ended && stated > 0 && total < stated) {
      throw new IllegalArgumentException("the content is " + total + " bytes, not the " + stated + " stated");
    }
  }

  /** Reads up to {@code size} bytes, and never more than {@code left[0]} in all. */
  private byte[] readPart(InputStream in, int size, long[] left, String key) {
    try {
      byte[] part = in.readNBytes((int) Math.min(size, left[0]));
      left[0] -= part.length;
      return part;
    } catch (IOException e) {
      throw fail("write", key, e);
    }
  }

  // ---- listing -----------------------------------------------------------------------------

  /**
   * {@code ListObjectsV2} with {@code StartAfter}. An object under the prefix whose name is not a key
   * (written by something else) is skipped; the call reads on until it has an entry or the listing
   * ends, so a page is empty only at the end.
   */
  @Override
  public Page listPage(ListOptions options) {
    List<Page.Entry> entries = new ArrayList<>();
    String after = options.after();
    while (true) {
      ListObjectsV2Request.Builder in =
          ListObjectsV2Request.builder().bucket(bucket).prefix(prefix + options.prefix()).maxKeys(options.limit());
      if (!after.isEmpty()) {
        in.startAfter(prefix + after);
      }
      ListObjectsV2Response out;
      try {
        out = client.listObjectsV2(in.build());
      } catch (SdkException e) {
        throw failStore("list", e);
      }
      for (S3Object obj : out.contents()) {
        String objectKey = obj.key();
        after = objectKey.startsWith(prefix) ? objectKey.substring(prefix.length()) : objectKey;
        if (!isKey(after)) {
          continue;
        }
        entries.add(new Page.Entry(after, obj.size() == null ? 0 : obj.size()));
      }
      boolean more = Boolean.TRUE.equals(out.isTruncated()) && !out.contents().isEmpty();
      if (!entries.isEmpty() || !more) {
        return new Page(entries, more ? entries.get(entries.size() - 1).key() : "");
      }
    }
  }

  private static boolean isKey(String key) {
    try {
      ObjectKeys.check(key);
      return true;
    } catch (IllegalArgumentException e) {
      return false;
    }
  }

  // ---- multipart uploads -------------------------------------------------------------------

  @Override
  public Upload startUpload(String key, String contentType) {
    ObjectKeys.check(key);
    CreateMultipartUploadResponse out;
    try {
      out =
          client.createMultipartUpload(
              CreateMultipartUploadRequest.builder().bucket(bucket).key(prefix + key).contentType(StoredObject.checkContentType(contentType)).build());
    } catch (SdkException e) {
      throw fail("start an upload to", key, e);
    }
    String id = out.uploadId();
    if (id == null || id.isEmpty()) {
      throw new ObjectStoreException("object store '" + name + "': cannot start an upload to '" + key + "': S3 answered without an upload id");
    }
    return new Upload(key, id);
  }

  /**
   * Signs an {@code UploadPart} with {@code content-length} among the signed headers. S3 answers
   * {@code 404 NoSuchUpload} to the {@code PUT} when the upload does not exist; signing does not ask
   * S3, so this never answers {@link UploadResult.NotFound}.
   */
  @Override
  public UploadResult<SignedUrl> presignPart(Upload upload, int part, PartUrlOptions options) {
    ObjectKeys.check(upload.key());
    ObjectStoreCapabilities.checkStreamSize(options.size(), maxStream);
    PresignedRequest req;
    try {
      req =
          presigner.presignUploadPart(
              UploadPartPresignRequest.builder()
                  .signatureDuration(options.expiry())
                  .uploadPartRequest(
                      UploadPartRequest.builder()
                          .bucket(bucket)
                          .key(prefix + upload.key())
                          .uploadId(upload.id())
                          .partNumber(part)
                          .contentLength(options.size())
                          .build())
                  .build());
    } catch (SdkException e) {
      throw fail("sign a URL for a part of", upload.key(), e);
    }
    signedLength(req, upload.key());
    return new UploadResult.Done<>(new SignedUrl("PUT", req.url().toString(), Map.of(), clock.instant().plus(options.expiry())));
  }

  /**
   * Sends the part, read into memory first: the SDK signs and, on a retry, resends the body. So a
   * part written by the application through this driver is at most 2 GiB.
   */
  @Override
  public UploadResult<Part> writePart(Upload upload, int part, InputStream content, long size) {
    ObjectKeys.check(upload.key());
    ObjectStoreCapabilities.checkStreamSize(size, maxStream);
    if (size > Integer.MAX_VALUE - 9) {
      throw new IllegalArgumentException("a part the application writes through the s3 driver is held in memory: at most 2 GiB, was " + size);
    }
    byte[] body;
    try {
      body = content.readNBytes((int) size + 1);
    } catch (IOException e) {
      throw fail("write a part of", upload.key(), e);
    }
    if (body.length != size) {
      throw new IllegalArgumentException("the part is not the " + size + " bytes stated");
    }
    UploadPartResponse out;
    try {
      out =
          client.uploadPart(
              UploadPartRequest.builder()
                  .bucket(bucket)
                  .key(prefix + upload.key())
                  .uploadId(upload.id())
                  .partNumber(part)
                  .contentLength(size)
                  .build(),
              RequestBody.fromBytes(body));
    } catch (SdkException e) {
      if (isCode(e, "NoSuchUpload")) {
        return new UploadResult.NotFound<>(name, upload.key());
      }
      throw fail("write a part of", upload.key(), e);
    }
    return new UploadResult.Done<>(new Part(part, out.eTag() == null ? "" : out.eTag()));
  }

  /**
   * Lists the stored parts to check the tags and add up the sizes (S3 has no other way to bound an
   * upload by its total), then completes.
   */
  @Override
  public UploadResult<Long> completeUpload(Upload upload, List<Part> parts) {
    ObjectKeys.check(upload.key());
    Map<Integer, ObjectStoreCapabilities.StoredPart> stored = new HashMap<>();
    Integer marker = null;
    while (true) {
      ListPartsResponse out;
      try {
        ListPartsRequest.Builder in = ListPartsRequest.builder().bucket(bucket).key(prefix + upload.key()).uploadId(upload.id());
        if (marker != null) {
          in.partNumberMarker(marker);
        }
        out = client.listParts(in.build());
      } catch (SdkException e) {
        if (isCode(e, "NoSuchUpload")) {
          return new UploadResult.NotFound<>(name, upload.key());
        }
        throw fail("complete the upload of", upload.key(), e);
      }
      for (software.amazon.awssdk.services.s3.model.Part p : out.parts()) {
        stored.put(
            p.partNumber(),
            new ObjectStoreCapabilities.StoredPart(p.size() == null ? 0 : p.size(), p.eTag() == null ? "" : p.eTag()));
      }
      if (!Boolean.TRUE.equals(out.isTruncated()) || out.parts().isEmpty()) {
        break;
      }
      marker = out.nextPartNumberMarker();
    }
    long total = ObjectStoreCapabilities.checkParts(parts, stored::get);
    if (total > maxStream) {
      try {
        abortUpload(upload); // nothing can make it smaller
      } catch (RuntimeException ignored) {
        // the clean-up loop or the bucket's lifecycle rule takes what is left
      }
      ObjectStoreCapabilities.checkStreamSize(total, maxStream);
    }
    List<CompletedPart> done = new ArrayList<>();
    for (Part p : parts) {
      ObjectStoreCapabilities.StoredPart s = stored.get(p.number());
      done.add(CompletedPart.builder().partNumber(p.number()).eTag(s == null ? p.etag() : s.etag()).build());
    }
    try {
      client.completeMultipartUpload(
          CompleteMultipartUploadRequest.builder()
              .bucket(bucket)
              .key(prefix + upload.key())
              .uploadId(upload.id())
              .multipartUpload(CompletedMultipartUpload.builder().parts(done).build())
              .build());
      return new UploadResult.Done<>(total);
    } catch (SdkException e) {
      if (isCode(e, "NoSuchUpload")) {
        return new UploadResult.NotFound<>(name, upload.key());
      }
      if (isCode(e, "EntityTooSmall") || isCode(e, "InvalidPart") || isCode(e, "InvalidPartOrder")) {
        throw new IllegalArgumentException("S3 refused the parts of the upload of '" + upload.key() + "': " + e.getMessage(), e);
      }
      throw fail("complete the upload of", upload.key(), e);
    }
  }

  @Override
  public void abortUpload(Upload upload) {
    ObjectKeys.check(upload.key());
    try {
      client.abortMultipartUpload(AbortMultipartUploadRequest.builder().bucket(bucket).key(prefix + upload.key()).uploadId(upload.id()).build());
    } catch (SdkException e) {
      if (!isCode(e, "NoSuchUpload")) {
        throw fail("abort the upload of", upload.key(), e);
      }
    }
  }

  /**
   * Lists the unfinished uploads under the store's prefix and aborts the old ones. It needs {@code
   * s3:ListBucketMultipartUploads} on the bucket.
   */
  @Override
  public int abortUploadsBefore(Instant before) {
    int n = 0;
    String keyMarker = null;
    String idMarker = null;
    while (true) {
      ListMultipartUploadsResponse out;
      try {
        ListMultipartUploadsRequest.Builder in = ListMultipartUploadsRequest.builder().bucket(bucket);
        if (!prefix.isEmpty()) {
          in.prefix(prefix);
        }
        if (keyMarker != null) {
          in.keyMarker(keyMarker);
        }
        if (idMarker != null) {
          in.uploadIdMarker(idMarker);
        }
        out = client.listMultipartUploads(in.build());
      } catch (SdkException e) {
        throw failStore("list the unfinished uploads", e);
      }
      for (MultipartUpload u : out.uploads()) {
        if (u.initiated() == null || !u.initiated().isBefore(before)) {
          continue;
        }
        try {
          client.abortMultipartUpload(AbortMultipartUploadRequest.builder().bucket(bucket).key(u.key()).uploadId(u.uploadId()).build());
        } catch (SdkException e) {
          if (!isCode(e, "NoSuchUpload")) {
            throw failStore("abort an unfinished upload", e);
          }
        }
        n++;
      }
      if (!Boolean.TRUE.equals(out.isTruncated()) || out.uploads().isEmpty()) {
        return n;
      }
      keyMarker = out.nextKeyMarker();
      idMarker = out.nextUploadIdMarker();
    }
  }

  @Override
  public boolean cleansUploads() {
    return cleanup;
  }
}
