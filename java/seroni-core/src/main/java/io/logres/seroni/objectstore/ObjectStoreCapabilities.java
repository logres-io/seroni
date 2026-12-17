package io.logres.seroni.objectstore;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.function.IntFunction;
import org.jspecify.annotations.Nullable;

/**
 * The capabilities beside the whole-value operations (object-stores contract sections 10 to 16):
 * signed URLs ({@link #readUrl}, {@link #writeUrl}), streaming ({@link #open}, {@link #write}),
 * listing ({@link #list}) and multipart uploads ({@link #startUpload}, {@link #partUrl}, {@link
 * #writePart}, {@link #completeUpload}, {@link #abortUpload}, {@link #abortUploadsBefore}).
 *
 * <p>{@link ObjectStore} does not change: each capability is an optional driver interface ({@link
 * Presigner}, {@link Streamer}, {@link Lister}, {@link Multiparter}). These functions check the
 * arguments and answer {@link ObjectStoreUnsupportedException}, naming the store, for a driver
 * without the capability. The framework's three drivers implement all four. A refused argument is
 * {@link IllegalArgumentException} and a service failure {@link ObjectStoreException}, as for the
 * whole-value operations.
 *
 * <pre>{@code
 * SignedUrl url = ObjectStoreCapabilities.writeUrl(store, key, WriteUrlOptions.of("image/jpeg", size));
 * }</pre>
 */
public final class ObjectStoreCapabilities {

  /** The largest value a streamed write, a write URL or a multipart upload may store on the folder and s3 drivers unless told otherwise: 5 GiB. */
  public static final long DEFAULT_MAX_STREAM_BYTES = 5L << 30;

  /** How long a signed URL works when no expiry is given: 15 minutes. */
  public static final Duration DEFAULT_URL_EXPIRY = Duration.ofMinutes(15);

  /** The shortest expiry of a signed URL. */
  public static final Duration MIN_URL_EXPIRY = Duration.ofSeconds(1);

  /** The longest expiry of a signed URL (the most S3's signature allows): 7 days. */
  public static final Duration MAX_URL_EXPIRY = Duration.ofDays(7);

  /** The least size of every part of a multipart upload except the last: 5 MiB. */
  public static final long MIN_PART_BYTES = 5L << 20;

  /** The highest part number. */
  public static final int MAX_PARTS = 10_000;

  /** The most entries one page of a listing holds, and the default. */
  public static final int MAX_LIST_LIMIT = 1000;

  /** The longest download name, in characters. */
  public static final int MAX_DOWNLOAD_NAME_LENGTH = 255;

  /** The longest upload id, in characters. */
  public static final int MAX_UPLOAD_ID_LENGTH = 1024;

  private ObjectStoreCapabilities() {}

  private static ObjectStoreUnsupportedException unsupported(ObjectStore store, String what) {
    return new ObjectStoreUnsupportedException("object store '" + store.name() + "' cannot " + what);
  }

  // ---- signed URLs -------------------------------------------------------------------------

  /**
   * A signed URL that answers {@code GET} with the value of the key until it expires. (The
   * application's signed routes also answer {@code HEAD}; S3 signs the method, so its URL does not.)
   * It does not check that the value exists: the URL answers {@code 404} when it does not. The
   * caller has already decided that whoever gets the URL may read the value.
   *
   * @param store the store
   * @param key the key
   * @param options the expiry and the download name
   * @return the URL; a credential, which prints as {@value SignedUrl#REDACTED}
   * @throws IllegalArgumentException for a key, download name or expiry that is not allowed
   * @throws ObjectStoreUnsupportedException for a store that cannot sign URLs
   * @throws ObjectStoreException when signing fails
   */
  public static SignedUrl readUrl(ObjectStore store, String key, ReadUrlOptions options) {
    if (!(store instanceof Presigner p)) {
      throw unsupported(store, "sign URLs");
    }
    ObjectKeys.check(key);
    String name = options.downloadName() == null ? "" : options.downloadName();
    checkDownloadName(name);
    Duration expiry = checkExpiry(options.expiry());
    return p.presignRead(key, new ReadUrlOptions(expiry, name.isEmpty() ? null : name));
  }

  /**
   * A signed URL that accepts one shape of {@code PUT} until it expires: this key, exactly {@code
   * options.size()} bytes, sent with the {@code Content-Type} in the result's headers. The upload
   * replaces any earlier value. The caller has already decided that whoever gets the URL may write
   * the value, and how large it may be.
   *
   * @param store the store
   * @param key the key
   * @param options the content type, the exact size and the expiry
   * @return the URL; a credential, which prints as {@value SignedUrl#REDACTED}
   * @throws IllegalArgumentException for a key, content type, size or expiry that is not allowed
   * @throws ObjectStoreUnsupportedException for a store that cannot sign URLs
   * @throws ObjectStoreException when signing fails
   */
  public static SignedUrl writeUrl(ObjectStore store, String key, WriteUrlOptions options) {
    if (!(store instanceof Presigner p)) {
      throw unsupported(store, "sign URLs");
    }
    ObjectKeys.check(key);
    String type = StoredObject.checkContentType(options.contentType());
    if (options.size() < 1) {
      throw new IllegalArgumentException("a write URL states the exact size, at least 1 byte, was " + options.size());
    }
    Duration expiry = checkExpiry(options.expiry());
    return p.presignWrite(key, new WriteUrlOptions(type, options.size(), expiry));
  }

  // ---- streaming ---------------------------------------------------------------------------

  /**
   * Opens the value of the key for reading, whatever its size. Close the result.
   *
   * @param store the store
   * @param key the key
   * @return the value as a stream with its size and content type, or empty when there is none
   * @throws IllegalArgumentException for a key that is not allowed
   * @throws ObjectStoreUnsupportedException for a store that cannot stream
   * @throws ObjectStoreException when the store cannot be read
   */
  public static Optional<ObjectStream> open(ObjectStore store, String key) {
    if (!(store instanceof Streamer s)) {
      throw unsupported(store, "stream values");
    }
    ObjectKeys.check(key);
    return s.openStream(key);
  }

  /**
   * Stores what the stream yields under the key, replacing any earlier value completely and
   * atomically for readers, without holding the value in memory (the s3 driver holds one part of
   * it). The stream is not closed. A value over the store's stream limit, or a stream that does not
   * yield exactly {@code options.size()} bytes when that is given, is refused and nothing is stored.
   *
   * @param store the store
   * @param key the key
   * @param content the bytes
   * @param options the content type and, when known, the exact size
   * @throws IllegalArgumentException for a key or content type that is not allowed, a negative
   *     size, or a broken size rule
   * @throws ObjectStoreUnsupportedException for a store that cannot stream
   * @throws ObjectStoreException when the stream or the store fails
   */
  public static void write(ObjectStore store, String key, InputStream content, WriteOptions options) {
    if (!(store instanceof Streamer s)) {
      throw unsupported(store, "stream values");
    }
    ObjectKeys.check(key);
    String type = StoredObject.checkContentType(options.contentType());
    if (options.size() < 0) {
      throw new IllegalArgumentException("a size is not negative, was " + options.size());
    }
    s.writeStream(key, content, new WriteOptions(type, options.size()));
  }

  // ---- listing -----------------------------------------------------------------------------

  /**
   * One page of the store's keys that start with the prefix and are greater than {@code after}, in
   * ascending order of the key's bytes. Pass the page's {@link Page#next()} as {@code after} to read
   * on; an empty {@code next} ends the listing. A listing is not a snapshot.
   *
   * @param store the store
   * @param options the prefix, the key to start after and the page size
   * @return the page
   * @throws IllegalArgumentException for a prefix, {@code after} or limit that is not allowed
   * @throws ObjectStoreUnsupportedException for a store that cannot list
   * @throws ObjectStoreException when the store cannot be listed
   */
  public static Page list(ObjectStore store, ListOptions options) {
    if (!(store instanceof Lister l)) {
      throw unsupported(store, "list keys");
    }
    checkPrefix(options.prefix());
    if (!options.after().isEmpty()) {
      try {
        ObjectKeys.check(options.after());
      } catch (IllegalArgumentException e) {
        throw new IllegalArgumentException("after: " + e.getMessage(), e);
      }
    }
    int limit = options.limit();
    if (limit == 0) {
      limit = MAX_LIST_LIMIT;
    } else if (limit < 1 || limit > MAX_LIST_LIMIT) {
      throw new IllegalArgumentException("a listing's limit is 1 to " + MAX_LIST_LIMIT + ", was " + limit);
    }
    return l.listPage(new ListOptions(options.prefix(), options.after(), limit));
  }

  // ---- multipart uploads -------------------------------------------------------------------

  /**
   * Begins a multipart upload to the key. Nothing is readable under the key until {@link
   * #completeUpload}; an earlier value stays until then.
   *
   * @param store the store
   * @param key the key
   * @param contentType the content type the value is stored with; null or empty for the default
   * @return the upload
   * @throws IllegalArgumentException for a key or content type that is not allowed
   * @throws ObjectStoreUnsupportedException for a store that cannot take multipart uploads
   * @throws ObjectStoreException when the store fails
   */
  public static Upload startUpload(ObjectStore store, String key, @Nullable String contentType) {
    if (!(store instanceof Multiparter m)) {
      throw unsupported(store, "take multipart uploads");
    }
    ObjectKeys.check(key);
    return m.startUpload(key, StoredObject.checkContentType(contentType));
  }

  /**
   * A signed URL that accepts a {@code PUT} of exactly {@code options.size()} bytes as one part of
   * the upload. The answer to that {@code PUT} carries the part's tag in its {@code ETag} header,
   * which the client reports for {@link #completeUpload}.
   *
   * @param store the store
   * @param upload the upload
   * @param part the part's number, 1 to 10,000
   * @param options the exact size and the expiry
   * @return the URL, or {@link UploadResult.NotFound} when the upload does not exist
   * @throws IllegalArgumentException for an upload, number, size or expiry that is not allowed
   * @throws ObjectStoreUnsupportedException for a store that cannot take multipart uploads or sign
   * @throws ObjectStoreException when the store fails
   */
  public static UploadResult<SignedUrl> partUrl(ObjectStore store, Upload upload, int part, PartUrlOptions options) {
    if (!(store instanceof Multiparter m)) {
      throw unsupported(store, "take multipart uploads");
    }
    checkPart(upload, part, options.size());
    Duration expiry = checkExpiry(options.expiry());
    return m.presignPart(upload, part, new PartUrlOptions(options.size(), expiry));
  }

  /**
   * Stores exactly {@code size} bytes of the stream as one part of the upload, for an application
   * that sends a part itself. The s3 driver holds the part in memory. The stream is not closed.
   *
   * @param store the store
   * @param upload the upload
   * @param part the part's number, 1 to 10,000
   * @param content the part's bytes
   * @param size the exact size, at least 1
   * @return the part with its tag, or {@link UploadResult.NotFound} when the upload does not exist
   * @throws IllegalArgumentException for an upload, number or size that is not allowed, or a stream
   *     that is not exactly {@code size} bytes
   * @throws ObjectStoreUnsupportedException for a store that cannot take multipart uploads
   * @throws ObjectStoreException when the stream or the store fails
   */
  public static UploadResult<Part> writePart(ObjectStore store, Upload upload, int part, InputStream content, long size) {
    if (!(store instanceof Multiparter m)) {
      throw unsupported(store, "take multipart uploads");
    }
    checkPart(upload, part, size);
    return m.writePart(upload, part, content, size);
  }

  /**
   * Makes the parts the value of the upload's key, atomically for readers. A tag that does not
   * match, a missing part, or a part other than the last under 5 MiB is refused and the upload stays
   * open; a total over the store's stream limit is refused and the upload is aborted.
   *
   * @param store the store
   * @param upload the upload
   * @param parts every part, in ascending order of number, each with its tag
   * @return the value's size, or {@link UploadResult.NotFound} when the upload does not exist
   * @throws IllegalArgumentException for a refused completion
   * @throws ObjectStoreUnsupportedException for a store that cannot take multipart uploads
   * @throws ObjectStoreException when the store fails
   */
  public static UploadResult<Long> completeUpload(ObjectStore store, Upload upload, List<Part> parts) {
    if (!(store instanceof Multiparter m)) {
      throw unsupported(store, "take multipart uploads");
    }
    checkUpload(upload);
    if (parts.isEmpty()) {
      throw new IllegalArgumentException("an upload is completed with at least one part");
    }
    int last = 0;
    for (Part p : parts) {
      if (p.number() < 1 || p.number() > MAX_PARTS) {
        throw new IllegalArgumentException("a part number is 1 to " + MAX_PARTS + ", was " + p.number());
      }
      if (p.number() <= last) {
        throw new IllegalArgumentException(
            "parts are given in ascending order of number, each once (part " + p.number() + " after part " + last + ")");
      }
      if (bareEtag(p.etag()).isEmpty()) {
        throw new IllegalArgumentException("part " + p.number() + " has no tag");
      }
      last = p.number();
    }
    return m.completeUpload(upload, List.copyOf(parts));
  }

  /**
   * Discards the upload and its parts. Aborting an upload that does not exist is not an error.
   *
   * @param store the store
   * @param upload the upload
   * @throws IllegalArgumentException for an upload that is not allowed
   * @throws ObjectStoreUnsupportedException for a store that cannot take multipart uploads
   * @throws ObjectStoreException when the store fails
   */
  public static void abortUpload(ObjectStore store, Upload upload) {
    if (!(store instanceof Multiparter m)) {
      throw unsupported(store, "take multipart uploads");
    }
    checkUpload(upload);
    m.abortUpload(upload);
  }

  /**
   * Aborts every unfinished upload of the store that was started before the moment. The module's
   * clean-up loop calls it; an application needs it only for a clean-up of its own.
   *
   * @param store the store
   * @param before the moment
   * @return how many were aborted
   * @throws ObjectStoreUnsupportedException for a store that cannot take multipart uploads
   * @throws ObjectStoreException when the store fails
   */
  public static int abortUploadsBefore(ObjectStore store, Instant before) {
    if (!(store instanceof Multiparter m)) {
      throw unsupported(store, "take multipart uploads");
    }
    return m.abortUploadsBefore(before);
  }

  // ---- checks, for drivers -----------------------------------------------------------------

  /**
   * Checks a download name: empty (none), or one key segment (letters, digits, {@code .}, {@code -}
   * and {@code _}, starting with a letter or digit) of at most {@value #MAX_DOWNLOAD_NAME_LENGTH}
   * characters, so that it needs no escaping in a header or a URL.
   *
   * @param name the name
   * @throws IllegalArgumentException when it is not allowed
   */
  public static void checkDownloadName(String name) {
    if (name.isEmpty()) {
      return;
    }
    boolean ok = name.length() <= MAX_DOWNLOAD_NAME_LENGTH && name.indexOf('/') < 0;
    if (ok) {
      try {
        ObjectKeys.check(name);
      } catch (IllegalArgumentException e) {
        ok = false;
      }
    }
    if (!ok) {
      throw new IllegalArgumentException(
          "a download name is letters, digits, '.', '-' and '_', starting with a letter or digit, at most "
              + MAX_DOWNLOAD_NAME_LENGTH
              + " characters: '"
              + printable(name)
              + "'");
    }
  }

  /**
   * Checks a listing prefix: empty (every key), or a key optionally followed by one {@code /}.
   *
   * @param prefix the prefix
   * @throws IllegalArgumentException when it is not allowed
   */
  public static void checkPrefix(String prefix) {
    if (prefix.isEmpty()) {
      return;
    }
    String key = prefix.endsWith("/") ? prefix.substring(0, prefix.length() - 1) : prefix;
    try {
      ObjectKeys.check(key);
    } catch (IllegalArgumentException e) {
      throw new IllegalArgumentException(
          "a listing prefix is empty, or a key optionally followed by '/': '" + printable(prefix) + "'", e);
    }
  }

  /**
   * Refuses a size over a store's stream limit. Drivers use it before and while storing.
   *
   * @param size the size in bytes
   * @param maxStreamBytes the store's stream limit
   * @throws IllegalArgumentException when the size is over the limit
   */
  public static void checkStreamSize(long size, long maxStreamBytes) {
    if (size > maxStreamBytes) {
      throw new IllegalArgumentException(
          "content is " + size + " bytes, over the store's stream limit of " + maxStreamBytes);
    }
  }

  /**
   * A stored part, as a driver knows it at completion.
   *
   * @param size its size in bytes
   * @param etag its tag
   */
  public record StoredPart(long size, String etag) {}

  /**
   * Checks the parts of a completion against the stored ones: each asked part is there with that
   * tag, and every part but the last is at least {@value #MIN_PART_BYTES} bytes. Drivers use it at
   * completion.
   *
   * @param parts the parts asked for, ascending
   * @param stored the stored part of a number, or null when it was never written
   * @return the total size
   * @throws IllegalArgumentException for a missing part, a tag that does not match or a part too
   *     small
   */
  public static long checkParts(List<Part> parts, IntFunction<@Nullable StoredPart> stored) {
    long total = 0;
    for (int i = 0; i < parts.size(); i++) {
      Part p = parts.get(i);
      StoredPart s = stored.apply(p.number());
      if (s == null) {
        throw new IllegalArgumentException("part " + p.number() + " was never written");
      }
      if (!bareEtag(s.etag()).equals(bareEtag(p.etag()))) {
        throw new IllegalArgumentException("the tag of part " + p.number() + " does not match the part that is stored");
      }
      if (i < parts.size() - 1 && s.size() < MIN_PART_BYTES) {
        throw new IllegalArgumentException(
            "part " + p.number() + " is " + s.size() + " bytes; every part but the last is at least " + MIN_PART_BYTES);
      }
      total += s.size();
    }
    return total;
  }

  /**
   * A part's tag without surrounding white space and double quotes, the form drivers compare.
   *
   * @param tag the tag
   * @return the bare tag
   */
  public static String bareEtag(String tag) {
    String t = tag.strip();
    int from = 0;
    int to = t.length();
    while (from < to && t.charAt(from) == '"') {
      from++;
    }
    while (to > from && t.charAt(to - 1) == '"') {
      to--;
    }
    return t.substring(from, to);
  }

  // ---- shared by the drivers of this module ------------------------------------------------

  static Duration checkExpiry(Duration expiry) {
    if (expiry.isZero()) {
      return DEFAULT_URL_EXPIRY;
    }
    if (expiry.compareTo(MIN_URL_EXPIRY) < 0 || expiry.compareTo(MAX_URL_EXPIRY) > 0) {
      throw new IllegalArgumentException("a signed URL expires after 1s to 168h, was " + expiry);
    }
    return expiry;
  }

  /**
   * Checks an upload's key and the shape of its id (1 to 1,024 printable ASCII characters without
   * spaces).
   *
   * @param upload the upload
   * @throws IllegalArgumentException when it is not allowed
   */
  public static void checkUpload(Upload upload) {
    ObjectKeys.check(upload.key());
    String id = upload.id();
    if (id.isEmpty() || id.length() > MAX_UPLOAD_ID_LENGTH) {
      throw new IllegalArgumentException("an upload id is 1 to " + MAX_UPLOAD_ID_LENGTH + " characters");
    }
    for (int i = 0; i < id.length(); i++) {
      char c = id.charAt(i);
      if (c <= ' ' || c > '~') {
        throw new IllegalArgumentException("an upload id is printable ASCII without spaces");
      }
    }
  }

  static void checkPart(Upload upload, int part, long size) {
    checkUpload(upload);
    if (part < 1 || part > MAX_PARTS) {
      throw new IllegalArgumentException("a part number is 1 to " + MAX_PARTS + ", was " + part);
    }
    if (size < 1) {
      throw new IllegalArgumentException("a part states its exact size, at least 1 byte, was " + size);
    }
  }

  /**
   * Copies the stream under the rules of a streamed write: exactly {@code size} bytes when it is
   * above zero, else everything the stream yields, and never more than {@code limit}.
   *
   * @return the bytes written, which the caller discards on a failure
   * @throws IllegalArgumentException when a rule is broken
   * @throws IOException when the stream or the output fails
   */
  static long copyExact(OutputStream out, InputStream in, long size, long limit) throws IOException {
    long max = limit;
    if (size > 0) {
      checkStreamSize(size, limit);
      max = size;
    }
    long take = max < Long.MAX_VALUE ? max + 1 : max; // one more than allowed, to see that there is more
    byte[] buf = new byte[64 * 1024];
    long n = 0;
    while (n < take) {
      int r = in.read(buf, 0, (int) Math.min(buf.length, take - n));
      if (r < 0) {
        break;
      }
      out.write(buf, 0, r);
      n += r;
    }
    if (n > max && size > 0) {
      throw new IllegalArgumentException("the content is longer than the " + size + " bytes stated");
    }
    if (n > max) {
      checkStreamSize(n, max);
    }
    if (size > 0 && n < size) {
      throw new IllegalArgumentException("the content is " + n + " bytes, not the " + size + " stated");
    }
    return n;
  }

  static String printable(String text) {
    StringBuilder sb = new StringBuilder();
    for (int i = 0; i < Math.min(text.length(), 80); i++) {
      char c = text.charAt(i);
      sb.append(c < 32 || c >= 127 ? '?' : c);
    }
    return sb.toString();
  }
}
