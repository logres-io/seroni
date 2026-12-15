package io.logres.seroni.objectstore;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class FolderObjectStoreTest extends ObjectStoreContract {

  @TempDir Path dir;

  private ObjectStore store;

  private ObjectStore make() throws IOException {
    if (store == null) {
      store = new FolderObjectStore("t", dir.toRealPath(), 4096);
    }
    return store;
  }

  @Override
  protected ObjectStore store() {
    try {
      return make();
    } catch (IOException e) {
      throw new IllegalStateException(e);
    }
  }

  @Override
  protected int limit() {
    return 4096;
  }

  @Test
  void aPutLeavesNoTemporaryFileBehind() throws IOException {
    store().put("a/b.json", new byte[] {1});
    try (var files = Files.walk(dir)) {
      assertThat(files.filter(Files::isRegularFile).map(p -> dir.relativize(p).toString())).containsExactly("a/b.json");
    }
  }

  @Test
  void theContentTypeIsAHiddenFileBesideTheValueAndGoesWithIt() throws IOException {
    store().put("a/photo", new byte[] {1}, "image/jpeg");
    try (var files = Files.walk(dir)) {
      assertThat(files.filter(Files::isRegularFile).map(p -> dir.relativize(p).toString()))
          .containsExactlyInAnyOrder("a/photo", "a/.photo.content-type");
    }
    assertThat(Files.readString(dir.resolve("a/.photo.content-type"))).isEqualTo("image/jpeg");
    store().delete("a/photo");
    try (var files = Files.walk(dir)) {
      assertThat(files.filter(Files::isRegularFile)).isEmpty();
    }
  }

  @Test
  void aTypeFileThatHoldsNoMediaTypeIsAStoreFailureNotAGuess() throws IOException {
    ObjectStore s = store();
    s.put("c", new byte[] {1}, "text/csv");
    for (String broken : new String[] {"not a type", "", "text/plain; x"}) {
      Files.writeString(dir.resolve(".c.content-type"), broken);
      assertThatThrownBy(() -> s.read("c")).as("'%s'", broken).isInstanceOf(ObjectStoreException.class);
    }
  }

  @Test
  void aSymbolicLinkOutOfTheFolderIsNotFollowed() throws IOException {
    Path outside = Files.createTempDirectory("outside");
    Files.writeString(outside.resolve("secret"), "nope");
    Files.createSymbolicLink(dir.resolve("link"), outside);
    ObjectStore s = store();
    assertThatThrownBy(() -> s.put("link/secret", new byte[] {1})).isInstanceOf(ObjectStoreException.class);
    assertThatThrownBy(() -> s.get("link/secret")).isInstanceOf(ObjectStoreException.class);
    assertThat(Files.readString(outside.resolve("secret"))).isEqualTo("nope");
  }

  @Test
  void aValueReplacedByAFileTooLargeOnDiskIsRefusedOnRead() throws IOException {
    ObjectStore s = store();
    s.put("big", new byte[1]);
    Files.write(dir.resolve("big"), new byte[5000]);
    assertThatThrownBy(() -> s.get("big")).isInstanceOf(ObjectStoreException.class).hasMessageContaining("over the limit");
  }

  @Test
  void aKeyUsedAsAValueCannotAlsoBeAFolder() {
    ObjectStore s = store();
    s.put("x", new byte[] {1});
    assertThatThrownBy(() -> s.put("x/y", new byte[] {1})).isInstanceOf(ObjectStoreException.class);
  }

  @Test
  void anUnfinishedUploadIsAHiddenFolderInTheLayoutEveryImplementationShares() throws IOException {
    ObjectStore s = store();
    Upload up = ObjectStoreCapabilities.startUpload(s, "v/video.mp4", "video/mp4");
    ObjectStoreCapabilities.writePart(s, up, 2, new java.io.ByteArrayInputStream(new byte[] {1, 2, 3}), 3);
    Path folder = dir.resolve(".uploads").resolve(up.id());
    String[] meta = Files.readString(folder.resolve("meta")).split("\n", -1);
    assertThat(meta).hasSize(4);
    assertThat(meta[0]).isEqualTo("v/video.mp4");
    assertThat(meta[1]).isEqualTo("video/mp4");
    assertThat(Long.parseLong(meta[2])).isPositive();
    assertThat(Files.readAllBytes(folder.resolve("2"))).containsExactly(1, 2, 3);
    // the first 32 hexadecimal digits of the SHA-256 of the bytes, in double quotes
    assertThat(Files.readString(folder.resolve("2.tag"))).isEqualTo("\"039058c6f2c0cb492c533b0a4d14ef77\"");
    assertThat(ObjectStoreCapabilities.list(s, ListOptions.all()).entries()).isEmpty();
    ObjectStoreCapabilities.abortUpload(s, up);
    assertThat(folder).doesNotExist();
  }

  @Test
  void anUploadAnotherImplementationStartedCanBeCompletedHere() throws IOException {
    String id = "ab".repeat(16);
    Path folder = dir.resolve(".uploads").resolve(id);
    Files.createDirectories(folder);
    Files.writeString(folder.resolve("meta"), "shared/x.bin\ntext/plain\n1796292000\n");
    Files.write(folder.resolve("1"), new byte[] {9, 9});
    Files.writeString(folder.resolve("1.tag"), "\"abc\"");
    UploadResult<Long> done = ObjectStoreCapabilities.completeUpload(store(), new Upload("shared/x.bin", id), java.util.List.of(new Part(1, "abc")));
    assertThat(done).isEqualTo(new UploadResult.Done<>(2L));
    assertThat(store().read("shared/x.bin").orElseThrow().contentType()).isEqualTo("text/plain");
    assertThat(folder).doesNotExist();
  }

  @Test
  void aStreamThatFailsLeavesTheEarlierValueAndNoTemporaryFile() throws IOException {
    store().put("s/a", new byte[] {1});
    java.io.InputStream broken =
        new java.io.InputStream() {
          private int n;

          @Override
          public int read() throws IOException {
            if (n++ > 10) {
              throw new IOException("the source broke");
            }
            return 7;
          }
        };
    assertThatThrownBy(() -> ObjectStoreCapabilities.write(store(), "s/a", broken, WriteOptions.of(null))).isInstanceOf(ObjectStoreException.class);
    assertThat(store().get("s/a")).contains(new byte[] {1});
    try (var files = Files.walk(dir)) {
      assertThat(files.filter(Files::isRegularFile).map(p -> dir.relativize(p).toString())).containsExactly("s/a");
    }
  }
}
