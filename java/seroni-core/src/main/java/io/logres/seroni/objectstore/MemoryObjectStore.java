package io.logres.seroni.objectstore;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.DigestOutputStream;
import java.security.MessageDigest;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import org.jspecify.annotations.Nullable;

/**
 * In-process values: lost when the JVM stops, so for tests and for throwaway use. Its signed URLs
 * are application routes; a streamed write is read into memory, then swapped in.
 */
final class MemoryObjectStore implements ObjectStore, Presigner, Streamer, Lister, Multiparter, RouteSigned {

  private final String name;
  private final int maxBytes;
  private final long maxStream;
  private final InstantSource clock;
  private final ConcurrentHashMap<String, StoredObject> values = new ConcurrentHashMap<>();
  private final Map<String, MemoryUpload> uploads = new HashMap<>(); // guarded by itself
  private volatile @Nullable UrlSigner signer;

  /** An unfinished multipart upload. */
  private record MemoryUpload(String key, String contentType, Instant started, Map<Integer, MemoryPart> parts) {}

  @SuppressWarnings("ArrayRecordComponent")
  private record MemoryPart(byte[] data, String tag) {}

  MemoryObjectStore(String name, int maxBytes) {
    this(name, maxBytes, maxBytes, InstantSource.system());
  }

  MemoryObjectStore(String name, int maxBytes, long maxStream, InstantSource clock) {
    this.name = name;
    this.maxBytes = maxBytes;
    this.maxStream = maxStream;
    this.clock = clock;
  }

  @Override
  public String name() {
    return name;
  }

  @Override
  public void put(String key, byte[] content) {
    put(key, content, StoredObject.DEFAULT_CONTENT_TYPE);
  }

  @Override
  public void put(String key, byte[] content, @Nullable String contentType) {
    ObjectKeys.check(key);
    String type = StoredObject.checkContentType(contentType);
    ObjectStoreFactories.checkSize(content.length, maxBytes);
    values.put(key, new StoredObject(content.clone(), type));
  }

  @Override
  public Optional<byte[]> get(String key) {
    return read(key).map(StoredObject::content);
  }

  @Override
  public Optional<StoredObject> read(String key) {
    ObjectKeys.check(key);
    StoredObject v = values.get(key);
    if (v == null) {
      return Optional.empty();
    }
    if (v.content().length > maxBytes) { // written by a stream or an upload
      throw new ObjectStoreException(
          "object store '" + name + "': '" + key + "' is " + v.content().length + " bytes, over the limit of " + maxBytes);
    }
    return Optional.of(new StoredObject(v.content().clone(), v.contentType()));
  }

  @Override
  public void delete(String key) {
    ObjectKeys.check(key);
    values.remove(key);
  }

  // ---- signed URLs -------------------------------------------------------------------------

  @Override
  public void bindSigner(UrlSigner value) {
    this.signer = value;
  }

  @Override
  public long streamLimit() {
    return maxStream;
  }

  private UrlSigner signer() {
    UrlSigner s = signer;
    if (s == null) {
      throw new ObjectStoreUnsupportedException(
          "object store '" + name + "' cannot sign URLs: it was not built by ObjectStoresModule");
    }
    return s;
  }

  @Override
  public SignedUrl presignRead(String key, ReadUrlOptions options) {
    return signer().read(name, key, options);
  }

  @Override
  public SignedUrl presignWrite(String key, WriteUrlOptions options) {
    ObjectStoreCapabilities.checkStreamSize(options.size(), maxStream);
    return signer().write(name, key, options);
  }

  // ---- streaming ---------------------------------------------------------------------------

  @Override
  public Optional<ObjectStream> openStream(String key) {
    ObjectKeys.check(key);
    StoredObject v = values.get(key);
    if (v == null) {
      return Optional.empty();
    }
    // stored arrays are never changed in place, so the stream may share the bytes
    return Optional.of(new ObjectStream(new ByteArrayInputStream(v.content()), v.content().length, v.contentType()));
  }

  @Override
  public void writeStream(String key, InputStream content, WriteOptions options) {
    ObjectKeys.check(key);
    String type = StoredObject.checkContentType(options.contentType());
    ByteArrayOutputStream buf = new ByteArrayOutputStream();
    try {
      ObjectStoreCapabilities.copyExact(buf, content, options.size(), maxStream);
    } catch (IOException e) {
      throw new ObjectStoreException("object store '" + name + "': cannot write '" + key + "': " + e.getMessage(), e);
    }
    values.put(key, new StoredObject(buf.toByteArray(), type));
  }

  // ---- listing -----------------------------------------------------------------------------

  @Override
  public Page listPage(ListOptions options) {
    List<Page.Entry> entries = new ArrayList<>();
    for (Map.Entry<String, StoredObject> e : values.entrySet()) {
      String k = e.getKey();
      if (k.startsWith(options.prefix()) && k.compareTo(options.after()) > 0) {
        entries.add(new Page.Entry(k, e.getValue().content().length));
      }
    }
    return pageOf(entries, options.limit());
  }

  /** Sorts the entries by key and cuts them to one page. */
  static Page pageOf(List<Page.Entry> entries, int limit) {
    List<Page.Entry> sorted = new ArrayList<>(entries);
    sorted.sort((a, b) -> a.key().compareTo(b.key()));
    if (sorted.size() > limit) {
      List<Page.Entry> page = sorted.subList(0, limit);
      return new Page(page, page.get(limit - 1).key());
    }
    return new Page(sorted, "");
  }

  // ---- multipart uploads -------------------------------------------------------------------

  @Override
  public Upload startUpload(String key, String contentType) {
    ObjectKeys.check(key);
    String id = Uploads.newId();
    synchronized (uploads) {
      uploads.put(id, new MemoryUpload(key, StoredObject.checkContentType(contentType), clock.instant(), new HashMap<>()));
    }
    return new Upload(key, id);
  }

  /** The unfinished upload, or null; the caller holds the lock. */
  private @Nullable MemoryUpload upload(Upload up) {
    MemoryUpload u = uploads.get(up.id());
    return u == null || !u.key().equals(up.key()) ? null : u;
  }

  private boolean exists(Upload up) {
    synchronized (uploads) {
      return upload(up) != null;
    }
  }

  @Override
  public UploadResult<SignedUrl> presignPart(Upload upload, int part, PartUrlOptions options) {
    ObjectStoreCapabilities.checkStreamSize(options.size(), maxStream);
    if (!exists(upload)) {
      return Uploads.notFound(name, upload);
    }
    return new UploadResult.Done<>(signer().part(name, upload, part, options));
  }

  @Override
  public UploadResult<Part> writePart(Upload upload, int part, InputStream content, long size) {
    if (!exists(upload)) {
      return Uploads.notFound(name, upload);
    }
    ByteArrayOutputStream buf = new ByteArrayOutputStream();
    MessageDigest digest = Uploads.digest();
    try (OutputStream out = new DigestOutputStream(buf, digest)) {
      ObjectStoreCapabilities.copyExact(out, content, size, maxStream);
    } catch (IOException e) {
      throw new ObjectStoreException("object store '" + name + "': cannot write '" + upload.key() + "': " + e.getMessage(), e);
    }
    String tag = Uploads.tag(digest);
    synchronized (uploads) {
      MemoryUpload u = upload(upload); // it may have been aborted meanwhile
      if (u == null) {
        return Uploads.notFound(name, upload);
      }
      u.parts().put(part, new MemoryPart(buf.toByteArray(), tag));
    }
    return new UploadResult.Done<>(new Part(part, tag));
  }

  @Override
  public UploadResult<Long> completeUpload(Upload upload, List<Part> parts) {
    synchronized (uploads) {
      MemoryUpload u = upload(upload);
      if (u == null) {
        return Uploads.notFound(name, upload);
      }
      long total =
          ObjectStoreCapabilities.checkParts(
              parts,
              n -> {
                MemoryPart p = u.parts().get(n);
                return p == null ? null : new ObjectStoreCapabilities.StoredPart(p.data().length, p.tag());
              });
      if (total > maxStream) {
        uploads.remove(upload.id()); // nothing can make it smaller
        ObjectStoreCapabilities.checkStreamSize(total, maxStream);
      }
      ByteArrayOutputStream whole = new ByteArrayOutputStream();
      for (Part p : parts) {
        MemoryPart stored = u.parts().get(p.number());
        if (stored != null) {
          whole.writeBytes(stored.data());
        }
      }
      values.put(u.key(), new StoredObject(whole.toByteArray(), u.contentType()));
      uploads.remove(upload.id());
      return new UploadResult.Done<>(total);
    }
  }

  @Override
  public void abortUpload(Upload upload) {
    synchronized (uploads) {
      if (upload(upload) != null) {
        uploads.remove(upload.id());
      }
    }
  }

  @Override
  public int abortUploadsBefore(Instant before) {
    int n = 0;
    synchronized (uploads) {
      for (Iterator<MemoryUpload> it = uploads.values().iterator(); it.hasNext(); ) {
        if (it.next().started().isBefore(before)) {
          it.remove();
          n++;
        }
      }
    }
    return n;
  }

  /** Nothing else cleans a memory store. */
  @Override
  public boolean cleansUploads() {
    return true;
  }
}
