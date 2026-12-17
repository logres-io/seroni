package io.logres.seroni.clientlifecycle;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.objectstore.ObjectStore;
import io.logres.seroni.objectstore.ObjectStoreCapabilities;
import io.logres.seroni.objectstore.WriteOptions;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.security.DigestInputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/** Writes the files of one step of an export hook. */
public final class ExportFiles {

  /** What an export file's name matches; {@code manifest.json} is not allowed. */
  public static final Pattern FILE_NAME = Pattern.compile("[A-Za-z0-9][A-Za-z0-9._-]{0,99}");

  private final ObjectStore store;
  private final ClientId client;
  private final String run;
  private final String hook;
  private final List<ExportFile> written = new ArrayList<>();

  ExportFiles(ObjectStore store, ClientId client, String run, String hook) {
    this.store = store;
    this.client = client;
    this.run = run;
    this.hook = hook;
  }

  /**
   * Writes one file of the export: its content is read to the end and stored under {@code
   * clients/{client}/exports/{run}/{hook}/{name}}. A step that is repeated writes the same key. The
   * stream is not closed.
   *
   * @param name the file's name, matching {@link #FILE_NAME} and not {@code manifest.json}
   * @param contentType a media type, or null for the store's default
   * @param content the bytes
   * @throws IllegalArgumentException for a name that is not allowed
   * @throws IOException when the stream fails
   */
  public void write(String name, @Nullable String contentType, InputStream content) throws IOException {
    if (!FILE_NAME.matcher(name).matches() || name.equals("manifest.json")) {
      throw new IllegalArgumentException(
          "clientlifecycle: an export file's name must match [A-Za-z0-9][A-Za-z0-9._-]{0,99} and not be manifest.json");
    }
    String key = Exports.prefix(client) + run + "/" + hook + "/" + name;
    MessageDigest digest;
    try {
      digest = MessageDigest.getInstance("SHA-256");
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException("SHA-256 is not available", e);
    }
    Counting counted = new Counting(new DigestInputStream(content, digest));
    ObjectStoreCapabilities.write(store, key, counted, WriteOptions.of(contentType));
    ExportFile file = new ExportFile(hook, name, key, contentType, counted.count, HexFormat.of().formatHex(digest.digest()));
    written.removeIf(e -> e.key().equals(key));
    written.add(file);
  }

  List<ExportFile> written() {
    return List.copyOf(written);
  }

  /** Counts the bytes read through it. */
  private static final class Counting extends FilterInputStream {
    long count;

    Counting(InputStream in) {
      super(in);
    }

    @Override
    public int read() throws IOException {
      int b = super.read();
      if (b >= 0) {
        count++;
      }
      return b;
    }

    @Override
    public int read(byte[] b, int off, int len) throws IOException {
      int n = super.read(b, off, len);
      if (n > 0) {
        count += n;
      }
      return n;
    }

    @Override
    public void close() {
      // the caller's stream: the caller closes it
    }
  }
}
