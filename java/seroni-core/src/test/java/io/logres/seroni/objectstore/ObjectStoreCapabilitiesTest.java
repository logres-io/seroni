package io.logres.seroni.objectstore;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.io.ByteArrayInputStream;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import org.assertj.core.api.ThrowableAssert.ThrowingCallable;
import org.junit.jupiter.api.Test;

/** The capabilities are functions over optional driver interfaces (contract section 10). */
class ObjectStoreCapabilitiesTest {

  /** A driver with the whole-value operations only. */
  private static final ObjectStore PLAIN =
      new ObjectStore() {
        @Override
        public String name() {
          return "plain";
        }

        @Override
        public void put(String key, byte[] content) {}

        @Override
        public Optional<byte[]> get(String key) {
          return Optional.empty();
        }

        @Override
        public void delete(String key) {}
      };

  @Test
  void aDriverWithoutACapabilityAnswersUnsupportedBeforeLookingAtTheArguments() {
    Upload up = new Upload("k", "id");
    List<ThrowingCallable> calls =
        List.of(
            () -> ObjectStoreCapabilities.readUrl(PLAIN, "../bad", ReadUrlOptions.defaults()),
            () -> ObjectStoreCapabilities.writeUrl(PLAIN, "k", WriteUrlOptions.of(null, 0)),
            () -> ObjectStoreCapabilities.open(PLAIN, "k"),
            () -> ObjectStoreCapabilities.write(PLAIN, "k", new ByteArrayInputStream(new byte[0]), WriteOptions.of(null)),
            () -> ObjectStoreCapabilities.list(PLAIN, ListOptions.all()),
            () -> ObjectStoreCapabilities.startUpload(PLAIN, "k", null),
            () -> ObjectStoreCapabilities.partUrl(PLAIN, up, 1, PartUrlOptions.of(1)),
            () -> ObjectStoreCapabilities.writePart(PLAIN, up, 1, new ByteArrayInputStream(new byte[] {1}), 1),
            () -> ObjectStoreCapabilities.completeUpload(PLAIN, up, List.of(new Part(1, "t"))),
            () -> ObjectStoreCapabilities.abortUpload(PLAIN, up),
            () -> ObjectStoreCapabilities.abortUploadsBefore(PLAIN, Instant.EPOCH));
    for (ThrowingCallable c : calls) {
      assertThatThrownBy(c).isInstanceOf(ObjectStoreUnsupportedException.class).hasMessageContaining("object store 'plain' cannot");
    }
  }

  @Test
  void aMemoryStoreNotBuiltByTheModuleCannotSignButDoesTheRest() throws Exception {
    MemoryObjectStore s = new MemoryObjectStore("m", 64);
    assertThatThrownBy(() -> ObjectStoreCapabilities.readUrl(s, "k", ReadUrlOptions.defaults())).isInstanceOf(ObjectStoreUnsupportedException.class);
    ObjectStoreCapabilities.write(s, "k", new ByteArrayInputStream(new byte[] {1, 2}), WriteOptions.of("image/png"));
    try (ObjectStream st = ObjectStoreCapabilities.open(s, "k").orElseThrow()) {
      assertThat(st.body().readAllBytes()).containsExactly(1, 2);
    }
    // its stream limit is its size limit unless it is given one
    assertThatThrownBy(() -> ObjectStoreCapabilities.write(s, "big", new ByteArrayInputStream(new byte[65]), WriteOptions.of(null)))
        .isInstanceOf(IllegalArgumentException.class);
  }

  @Test
  void theOptionsAndPagesAreValues() {
    assertThat(ReadUrlOptions.defaults().expiry()).isEqualTo(ObjectStoreCapabilities.DEFAULT_URL_EXPIRY);
    assertThat(ListOptions.under("a/").withLimit(5)).isEqualTo(new ListOptions("a/", "", 5));
    assertThat(new Page(List.of(), "").complete()).isTrue();
    assertThat(ObjectStoreCapabilities.bareEtag(" \"abc\" ")).isEqualTo("abc");
    assertThat(new UploadResult.Done<>(3L).orElseThrow()).isEqualTo(3L);
    assertThatThrownBy(() -> new UploadResult.NotFound<Long>("s", "k").orElseThrow()).isInstanceOf(IllegalStateException.class);
  }
}
