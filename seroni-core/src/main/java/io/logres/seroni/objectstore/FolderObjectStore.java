package io.logres.seroni.objectstore;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.SequenceInputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.DirectoryStream;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.NoSuchFileException;
import java.nio.file.NotDirectoryException;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.DigestInputStream;
import java.security.MessageDigest;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.stream.Stream;
import org.jspecify.annotations.Nullable;

/**
 * Values as files under one folder, a key's {@code /} being folders. A put writes a temporary file
 * beside the target and moves it into place, so a reader sees the old value or the new one. Keys
 * cannot start a segment with a dot (see {@link ObjectKeys}), so temporary files never collide with
 * a key and a key cannot leave the folder.
 *
 * <p>A value's content type is the hidden file {@code .<name>.content-type} beside it (a key's
 * segment never starts with a dot, so it never collides with a key), written the same way; no such
 * file means {@link StoredObject#DEFAULT_CONTENT_TYPE}. A whole-value put writes the type before the
 * value, so a reader racing a put may see the new type with the old bytes for that instant; a
 * streamed write and a completed upload write it after the value, so a stream that fails changes
 * nothing.
 *
 * <p>An unfinished multipart upload is the hidden folder {@code .uploads/<id>/} (contract section
 * 16.1, the same layout as the Go framework's): the file {@code meta} (the key, the content type and
 * the start time in seconds, a line each) and, per part, the file {@code <number>} and its tag in
 * {@code <number>.tag}.
 */
final class FolderObjectStore implements ObjectStore, Presigner, Streamer, Lister, Multiparter, RouteSigned {

  private static final String UPLOADS = ".uploads";

  private final String name;
  private final Path root;
  private final int maxBytes;
  private final long maxStream;
  private final InstantSource clock;
  private volatile @Nullable UrlSigner signer;

  FolderObjectStore(String name, Path root, int maxBytes) {
    this(name, root, maxBytes, ObjectStoreCapabilities.DEFAULT_MAX_STREAM_BYTES, InstantSource.system());
  }

  FolderObjectStore(String name, Path root, int maxBytes, long maxStream, InstantSource clock) {
    this.name = name;
    this.root = root;
    this.maxBytes = maxBytes;
    this.maxStream = maxStream;
    this.clock = clock;
  }

  /** Every resolved key lies under the root, so it always has a parent folder. */
  private static Path parentOf(Path target) {
    Path parent = target.getParent();
    if (parent == null) {
      throw new IllegalStateException("a key resolved to a path without a parent: " + target);
    }
    return parent;
  }

  @Override
  public String name() {
    return name;
  }

  private Path resolve(String key) {
    ObjectKeys.check(key);
    Path p = root.resolve(key).normalize();
    if (!p.startsWith(root)) {
      throw new IllegalArgumentException("key escapes the store folder");
    }
    return p;
  }

  private ObjectStoreException fail(String op, String key, Exception e) {
    return new ObjectStoreException("object store '" + name + "': cannot " + op + " '" + key + "'", e);
  }

  /** The hidden file holding a value's content type. */
  private static Path typeFile(Path target) {
    return parentOf(target).resolve("." + target.getFileName() + ".content-type");
  }

  @Override
  public void put(String key, byte[] content) {
    put(key, content, StoredObject.DEFAULT_CONTENT_TYPE);
  }

  @Override
  public void put(String key, byte[] content, @Nullable String contentType) {
    Path target = resolve(key);
    String type = StoredObject.checkContentType(contentType);
    ObjectStoreFactories.checkSize(content.length, maxBytes);
    try {
      Path dir = parentOf(target);
      Files.createDirectories(dir);
      refuseLinks(dir);
      writeType(target, type);
      replace(target, content);
    } catch (IOException e) {
      throw fail("write", key, e);
    }
  }

  private void writeType(Path target, String type) throws IOException {
    if (type.equals(StoredObject.DEFAULT_CONTENT_TYPE)) {
      Files.deleteIfExists(typeFile(target));
    } else {
      replace(typeFile(target), type.getBytes(StandardCharsets.US_ASCII));
    }
  }

  private void replace(Path target, byte[] content) throws IOException {
    replaceFrom(target, new ByteArrayInputStream(content), 0, Long.MAX_VALUE);
  }

  /**
   * Writes what the stream yields (under the rules of a streamed write) to a hidden temporary file
   * beside the target and moves it into place; on any failure nothing is left behind and the target
   * is untouched.
   */
  private long replaceFrom(Path target, InputStream in, long size, long limit) throws IOException {
    Path tmp = parentOf(target).resolve(".tmp-" + UUID.randomUUID());
    try {
      long n;
      try (OutputStream out = Files.newOutputStream(tmp, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE)) {
        n = ObjectStoreCapabilities.copyExact(out, in, size, limit);
      }
      try {
        Files.move(tmp, target, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
      } catch (AtomicMoveNotSupportedException e) {
        Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
      }
      return n;
    } finally {
      try {
        Files.deleteIfExists(tmp);
      } catch (IOException ignored) {
        // the temporary file is hidden and harmless
      }
    }
  }

  @Override
  public Optional<byte[]> get(String key) {
    return read(key).map(StoredObject::content);
  }

  @Override
  public Optional<StoredObject> read(String key) {
    Path target = resolve(key);
    try {
      if (!Files.isRegularFile(target, LinkOption.NOFOLLOW_LINKS)) {
        return Optional.empty();
      }
      refuseLinks(parentOf(target));
      long size = Files.size(target);
      if (size > maxBytes) {
        throw new ObjectStoreException(
            "object store '" + name + "': '" + key + "' is " + size + " bytes, over the limit of " + maxBytes);
      }
      byte[] content = Files.readAllBytes(target);
      return Optional.of(new StoredObject(content, readType(target, key)));
    } catch (NoSuchFileException e) {
      return Optional.empty();
    } catch (IOException e) {
      throw fail("read", key, e);
    }
  }

  /** A value's content type: the default without a type file; a type file without one fails. */
  private String readType(Path target, String key) throws IOException {
    Path typeFile = typeFile(target);
    if (!Files.isRegularFile(typeFile, LinkOption.NOFOLLOW_LINKS)) {
      return StoredObject.DEFAULT_CONTENT_TYPE;
    }
    String type = new String(Files.readAllBytes(typeFile), StandardCharsets.US_ASCII);
    if (type.isEmpty()) {
      throw new ObjectStoreException("object store '" + name + "': the content type of '" + key + "' is not a media type");
    }
    try {
      StoredObject.checkContentType(type);
    } catch (IllegalArgumentException e) {
      // a type file this store did not write: a store failure, not a guess
      throw new ObjectStoreException("object store '" + name + "': the content type of '" + key + "' is not a media type", e);
    }
    return type;
  }

  @Override
  public void delete(String key) {
    Path target = resolve(key);
    try {
      if (Files.isRegularFile(target, LinkOption.NOFOLLOW_LINKS)) {
        refuseLinks(parentOf(target));
        Files.deleteIfExists(target);
        Files.deleteIfExists(typeFile(target));
      }
    } catch (IOException e) {
      throw fail("delete", key, e);
    }
  }

  /** A folder reached through a symbolic link could lead outside the store, so it is refused. */
  private void refuseLinks(Path dir) throws IOException {
    Path real = dir.toRealPath();
    if (!real.startsWith(root)) {
      throw new ObjectStoreException("object store '" + name + "': '" + dir + "' leads outside the store folder");
    }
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

  /** Opens the value's file. A put that replaces the value meanwhile does not disturb the reader. */
  @Override
  public Optional<ObjectStream> openStream(String key) {
    Path target = resolve(key);
    InputStream in = null;
    try {
      if (!Files.isRegularFile(target, LinkOption.NOFOLLOW_LINKS)) {
        return Optional.empty();
      }
      refuseLinks(parentOf(target));
      in = Files.newInputStream(target, LinkOption.NOFOLLOW_LINKS);
      long size = Files.size(target);
      String type = readType(target, key);
      return Optional.of(new ObjectStream(in, size, type));
    } catch (NoSuchFileException e) {
      closeQuietly(in);
      return Optional.empty();
    } catch (IOException e) {
      closeQuietly(in);
      throw fail("read", key, e);
    } catch (RuntimeException e) {
      closeQuietly(in);
      throw e;
    }
  }

  private static void closeQuietly(@Nullable InputStream in) {
    if (in != null) {
      try {
        in.close();
      } catch (IOException ignored) {
        // nothing more to do
      }
    }
  }

  /** Writes the stream to the hidden temporary file and moves it into place, then the type file. */
  @Override
  public void writeStream(String key, InputStream content, WriteOptions options) {
    Path target = resolve(key);
    String type = StoredObject.checkContentType(options.contentType());
    if (options.size() > 0) {
      ObjectStoreCapabilities.checkStreamSize(options.size(), maxStream);
    }
    try {
      Path dir = parentOf(target);
      Files.createDirectories(dir);
      refuseLinks(dir);
      replaceFrom(target, content, options.size(), maxStream);
      writeType(target, type);
    } catch (IOException e) {
      throw fail("write", key, e);
    }
  }

  // ---- listing -----------------------------------------------------------------------------

  /**
   * Walks the folder, leaving out every hidden file and folder (temporary files, type files,
   * unfinished uploads), and sorts what it found: the folder driver is for local development and
   * tests.
   */
  @Override
  public Page listPage(ListOptions options) {
    List<Page.Entry> entries = new ArrayList<>();
    try {
      Files.walkFileTree(
          root,
          new SimpleFileVisitor<>() {
            @Override
            public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) {
              Path file = dir.getFileName();
              if (!dir.equals(root) && file != null && file.toString().startsWith(".")) {
                return FileVisitResult.SKIP_SUBTREE;
              }
              return FileVisitResult.CONTINUE;
            }

            @Override
            public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) {
              Path fileName = file.getFileName();
              if (fileName == null || fileName.toString().startsWith(".") || !attrs.isRegularFile()) {
                return FileVisitResult.CONTINUE;
              }
              String key = root.relativize(file).toString().replace(file.getFileSystem().getSeparator(), "/");
              if (!key.startsWith(options.prefix()) || key.compareTo(options.after()) <= 0 || !isKey(key)) {
                return FileVisitResult.CONTINUE;
              }
              entries.add(new Page.Entry(key, attrs.size()));
              return FileVisitResult.CONTINUE;
            }

            @Override
            public FileVisitResult visitFileFailed(Path file, IOException exc) throws IOException {
              if (exc instanceof NoSuchFileException) {
                return FileVisitResult.CONTINUE; // removed while walking
              }
              throw exc;
            }
          });
    } catch (IOException e) {
      throw new ObjectStoreException("object store '" + name + "': cannot list", e);
    }
    return MemoryObjectStore.pageOf(entries, options.limit());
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

  private Path uploadDir(String id) {
    return root.resolve(UPLOADS).resolve(id);
  }

  private Path partFile(String id, int n) {
    return uploadDir(id).resolve(Integer.toString(n));
  }

  /** An unfinished upload as its meta file says. */
  private record FolderUpload(String key, String contentType, Instant started) {}

  /** Reads an upload's meta file; null when there is no such upload. */
  private @Nullable FolderUpload readUpload(String id) throws IOException {
    if (!Uploads.isId(id)) {
      return null;
    }
    byte[] meta;
    try {
      meta = Files.readAllBytes(uploadDir(id).resolve("meta"));
    } catch (NoSuchFileException | NotDirectoryException e) {
      return null;
    }
    String[] lines = new String(meta, StandardCharsets.UTF_8).split("\n", -1);
    if (lines.length < 3) {
      throw new IOException("the upload's meta file is not complete");
    }
    long seconds;
    try {
      seconds = Long.parseLong(lines[2]);
    } catch (NumberFormatException e) {
      throw new IOException("the upload's meta file holds no start time", e);
    }
    return new FolderUpload(lines[0], lines[1], Instant.ofEpochSecond(seconds));
  }

  /** The unfinished upload {@code up} names, or null. */
  private @Nullable FolderUpload upload(Upload up) {
    try {
      FolderUpload u = readUpload(up.id());
      return u == null || !u.key().equals(up.key()) ? null : u;
    } catch (IOException e) {
      throw fail("read the upload of", up.key(), e);
    }
  }

  @Override
  public Upload startUpload(String key, String contentType) {
    ObjectKeys.check(key);
    String id = Uploads.newId();
    try {
      Path dir = uploadDir(id);
      Files.createDirectories(dir);
      refuseLinks(dir);
      String meta = key + "\n" + StoredObject.checkContentType(contentType) + "\n" + clock.instant().getEpochSecond() + "\n";
      replace(dir.resolve("meta"), meta.getBytes(StandardCharsets.UTF_8));
    } catch (IOException e) {
      throw fail("start an upload to", key, e);
    }
    return new Upload(key, id);
  }

  @Override
  public UploadResult<SignedUrl> presignPart(Upload upload, int part, PartUrlOptions options) {
    ObjectStoreCapabilities.checkStreamSize(options.size(), maxStream);
    if (upload(upload) == null) {
      return Uploads.notFound(name, upload);
    }
    return new UploadResult.Done<>(signer().part(name, upload, part, options));
  }

  @Override
  public UploadResult<Part> writePart(Upload upload, int part, InputStream content, long size) {
    if (upload(upload) == null) {
      return Uploads.notFound(name, upload);
    }
    MessageDigest digest = Uploads.digest();
    Path file = partFile(upload.id(), part);
    try {
      replaceFrom(file, new DigestInputStream(content, digest), size, maxStream);
    } catch (NoSuchFileException e) {
      return Uploads.notFound(name, upload); // aborted meanwhile
    } catch (IOException e) {
      throw fail("write", upload.key(), e);
    }
    String tag = Uploads.tag(digest);
    try {
      replace(file.resolveSibling(part + ".tag"), tag.getBytes(StandardCharsets.US_ASCII));
    } catch (NoSuchFileException e) {
      return Uploads.notFound(name, upload);
    } catch (IOException e) {
      throw fail("write a part of", upload.key(), e);
    }
    return new UploadResult.Done<>(new Part(part, tag));
  }

  /** The size and tag of a part that was written, or null. */
  private ObjectStoreCapabilities.@Nullable StoredPart storedPart(String id, int n) {
    Path file = partFile(id, n);
    try {
      if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)) {
        return null;
      }
      long size = Files.size(file);
      byte[] tag = Files.readAllBytes(file.resolveSibling(n + ".tag"));
      return new ObjectStoreCapabilities.StoredPart(size, new String(tag, StandardCharsets.US_ASCII));
    } catch (IOException e) {
      return null;
    }
  }

  @Override
  public UploadResult<Long> completeUpload(Upload upload, List<Part> parts) {
    FolderUpload u = upload(upload);
    if (u == null) {
      return Uploads.notFound(name, upload);
    }
    long total = ObjectStoreCapabilities.checkParts(parts, n -> storedPart(upload.id(), n));
    if (total > maxStream) {
      try {
        removeUpload(upload.id()); // nothing can make it smaller
      } catch (IOException ignored) {
        // the clean-up loop takes what is left
      }
      ObjectStoreCapabilities.checkStreamSize(total, maxStream);
    }
    List<InputStream> streams = new ArrayList<>();
    try {
      for (Part p : parts) {
        try {
          streams.add(Files.newInputStream(partFile(upload.id(), p.number()), LinkOption.NOFOLLOW_LINKS));
        } catch (NoSuchFileException e) {
          return Uploads.notFound(name, upload); // aborted meanwhile
        }
      }
      Path target = resolve(u.key());
      Path dir = parentOf(target);
      Files.createDirectories(dir);
      refuseLinks(dir);
      try (InputStream whole = new SequenceInputStream(Collections.enumeration(streams))) {
        replaceFrom(target, whole, total, maxStream);
      }
      writeType(target, u.contentType());
      removeUpload(upload.id());
      return new UploadResult.Done<>(total);
    } catch (IOException e) {
      throw fail("complete the upload of", upload.key(), e);
    } finally {
      for (InputStream in : streams) {
        closeQuietly(in);
      }
    }
  }

  @Override
  public void abortUpload(Upload upload) {
    try {
      FolderUpload u = readUpload(upload.id());
      if (u == null || !u.key().equals(upload.key())) {
        return;
      }
      removeUpload(upload.id());
    } catch (IOException e) {
      throw fail("abort the upload of", upload.key(), e);
    }
  }

  /**
   * Removes an upload's folder. The meta file goes first, so that from then on the upload does not
   * exist for a part that arrives; a part that was already being written may put its file back while
   * the folder is emptied, so the removal is tried again, and a folder left without its meta file is
   * taken by a later {@link #abortUploadsBefore}.
   */
  private void removeUpload(String id) throws IOException {
    Path dir = uploadDir(id);
    Files.deleteIfExists(dir.resolve("meta"));
    for (int i = 0; ; i++) {
      try {
        deleteTree(dir);
        return;
      } catch (IOException e) {
        if (i == 2) {
          throw e;
        }
      }
    }
  }

  private static void deleteTree(Path dir) throws IOException {
    if (!Files.exists(dir, LinkOption.NOFOLLOW_LINKS)) {
      return;
    }
    try (Stream<Path> walk = Files.walk(dir)) {
      for (Path p : walk.sorted(Comparator.reverseOrder()).toList()) {
        Files.deleteIfExists(p);
      }
    } catch (NoSuchFileException e) {
      // removed meanwhile
    }
  }

  @Override
  public int abortUploadsBefore(Instant before) {
    Path dir = root.resolve(UPLOADS);
    if (!Files.isDirectory(dir, LinkOption.NOFOLLOW_LINKS)) {
      return 0;
    }
    List<Path> entries = new ArrayList<>();
    try (DirectoryStream<Path> list = Files.newDirectoryStream(dir)) {
      list.forEach(entries::add);
    } catch (IOException e) {
      throw new ObjectStoreException("object store '" + name + "': cannot list the uploads", e);
    }
    int n = 0;
    for (Path e : entries) {
      Path file = e.getFileName();
      String id = file == null ? "" : file.toString();
      if (!Uploads.isId(id)) {
        continue;
      }
      FolderUpload u;
      try {
        u = readUpload(id);
      } catch (IOException ex) {
        continue;
      }
      try {
        if (u == null) {
          // No meta file: an upload being started, or what an abort left behind when a part arrived
          // during it. The folder's own time tells them apart.
          if (Files.getLastModifiedTime(e, LinkOption.NOFOLLOW_LINKS).toInstant().isBefore(before)) {
            removeUpload(id);
          }
          continue;
        }
        if (!u.started().isBefore(before)) {
          continue;
        }
        removeUpload(id);
        n++;
      } catch (NoSuchFileException ex) {
        // removed meanwhile
      } catch (IOException ex) {
        throw new ObjectStoreException("object store '" + name + "': cannot abort an upload", ex);
      }
    }
    return n;
  }

  /** Nothing else cleans a folder. */
  @Override
  public boolean cleansUploads() {
    return true;
  }
}
