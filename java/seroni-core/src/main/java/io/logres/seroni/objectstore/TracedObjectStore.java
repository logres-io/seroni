package io.logres.seroni.objectstore;

import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.metrics.Counter;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.metrics.Timer;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.Trace;
import java.io.InputStream;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.function.Supplier;
import org.jspecify.annotations.Nullable;

/**
 * Decorates an {@link ObjectStore} with {@link Kind#CLIENT} trace spans and Prometheus metrics
 * ({@code fw_objectstore_operation_duration_seconds}, {@code fw_objectstore_operation_errors_total})
 * while preserving every optional driver capability interface ({@link Presigner}, {@link Streamer},
 * {@link Lister}, {@link Multiparter}, {@link RouteSigned}). Never records object keys or signed
 * URLs as span attributes.
 */
class TracedObjectStore implements ObjectStore, AutoCloseable {

  final ObjectStore delegate;
  private final String storeName;
  private final MonotonicClock clock;
  private final Timer duration;
  private final Counter errors;

  TracedObjectStore(
      ObjectStore delegate, MonotonicClock clock, Timer duration, Counter errors) {
    this.delegate = delegate;
    this.storeName = delegate.name();
    this.clock = clock;
    this.duration = duration;
    this.errors = errors;
  }

  static ObjectStore wrap(ObjectStore store, MonotonicClock clock, Metrics metrics) {
    if (store instanceof TracedObjectStore) {
      return store;
    }
    Timer duration =
        metrics.timer(
            "fw_objectstore_operation_duration_seconds",
            "Duration of object store operations by store and operation.",
            "store",
            "operation");
    Counter errors =
        metrics.counter(
            "fw_objectstore_operation_errors_total",
            "Failed object store operations by store and operation.",
            "store",
            "operation");
    if (store instanceof Presigner
        && store instanceof Streamer
        && store instanceof Lister
        && store instanceof Multiparter) {
      if (store instanceof RouteSigned) {
        return new RoutedFullTracedObjectStore(store, clock, duration, errors);
      }
      return new FullTracedObjectStore(store, clock, duration, errors);
    }
    return new TracedObjectStore(store, clock, duration, errors);
  }

  <T> T observe(String op, Supplier<T> action) {
    Span active = Trace.current();
    Span span =
        active == Span.none()
            ? Span.none()
            : active.child(
                Kind.CLIENT,
                "objectstore " + op,
                Attr.string("fw.objectstore.store", storeName),
                Attr.string("fw.objectstore.operation", op));
    long start = clock.nanos();
    try {
      return action.get();
    } catch (RuntimeException e) {
      errors.labels(storeName, op).inc();
      span.fail(e);
      throw e;
    } finally {
      duration.labels(storeName, op).record(Duration.ofNanos(clock.nanos() - start));
      span.end();
    }
  }

  void observeVoid(String op, Runnable action) {
    observe(
        op,
        () -> {
          action.run();
          return Boolean.TRUE;
        });
  }

  @Override
  public String name() {
    return storeName;
  }

  @Override
  public void put(String key, byte[] content) {
    observeVoid("put", () -> delegate.put(key, content));
  }

  @Override
  public void put(String key, byte[] content, @Nullable String contentType) {
    observeVoid("put", () -> delegate.put(key, content, contentType));
  }

  @Override
  public Optional<StoredObject> read(String key) {
    return observe("read", () -> delegate.read(key));
  }

  @Override
  public Optional<byte[]> get(String key) {
    return observe("get", () -> delegate.get(key));
  }

  @Override
  public void delete(String key) {
    observeVoid("delete", () -> delegate.delete(key));
  }

  @Override
  public void close() throws Exception {
    if (delegate instanceof AutoCloseable c) {
      c.close();
    }
  }

  static class FullTracedObjectStore extends TracedObjectStore
      implements Presigner, Streamer, Lister, Multiparter {

    FullTracedObjectStore(
        ObjectStore delegate, MonotonicClock clock, Timer duration, Counter errors) {
      super(delegate, clock, duration, errors);
    }

    @Override
    public SignedUrl presignRead(String key, ReadUrlOptions options) {
      return observe("presign_read", () -> ((Presigner) delegate).presignRead(key, options));
    }

    @Override
    public SignedUrl presignWrite(String key, WriteUrlOptions options) {
      return observe("presign_write", () -> ((Presigner) delegate).presignWrite(key, options));
    }

    @Override
    public Optional<ObjectStream> openStream(String key) {
      return observe("open_stream", () -> ((Streamer) delegate).openStream(key));
    }

    @Override
    public void writeStream(String key, InputStream content, WriteOptions options) {
      observeVoid("write_stream", () -> ((Streamer) delegate).writeStream(key, content, options));
    }

    @Override
    public Page listPage(ListOptions options) {
      return observe("list", () -> ((Lister) delegate).listPage(options));
    }

    @Override
    public Upload startUpload(String key, String contentType) {
      return observe("start_upload", () -> ((Multiparter) delegate).startUpload(key, contentType));
    }

    @Override
    public UploadResult<SignedUrl> presignPart(Upload upload, int part, PartUrlOptions options) {
      return observe("presign_part", () -> ((Multiparter) delegate).presignPart(upload, part, options));
    }

    @Override
    public UploadResult<Part> writePart(Upload upload, int part, InputStream content, long size) {
      return observe("write_part", () -> ((Multiparter) delegate).writePart(upload, part, content, size));
    }

    @Override
    public UploadResult<Long> completeUpload(Upload upload, List<Part> parts) {
      return observe("complete_upload", () -> ((Multiparter) delegate).completeUpload(upload, parts));
    }

    @Override
    public void abortUpload(Upload upload) {
      observeVoid("abort_upload", () -> ((Multiparter) delegate).abortUpload(upload));
    }

    @Override
    public int abortUploadsBefore(Instant before) {
      return observe("abort_uploads_before", () -> ((Multiparter) delegate).abortUploadsBefore(before));
    }

    @Override
    public boolean cleansUploads() {
      return ((Multiparter) delegate).cleansUploads();
    }
  }

  static final class RoutedFullTracedObjectStore extends FullTracedObjectStore
      implements RouteSigned {

    RoutedFullTracedObjectStore(
        ObjectStore delegate, MonotonicClock clock, Timer duration, Counter errors) {
      super(delegate, clock, duration, errors);
    }

    @Override
    public void bindSigner(UrlSigner signer) {
      ((RouteSigned) delegate).bindSigner(signer);
    }

    @Override
    public long streamLimit() {
      return ((RouteSigned) delegate).streamLimit();
    }
  }
}
