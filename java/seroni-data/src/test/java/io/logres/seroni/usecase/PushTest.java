package io.logres.seroni.usecase;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** The value a push is built as (push contract section 1); the vectors a service runs are in {@code PushVectorsTest}. */
class PushTest {

  record Order(String orderId, int version) {}

  static String reason(Throwable t) {
    assertThat(t).isInstanceOf(InvalidPushException.class);
    return ((InvalidPushException) t).reason();
  }

  @Test
  void dataFromAMapIsCompactWithSortedKeys() {
    Push p = Push.of("fulfil:order:1", "order.updated", Map.of("z", 1, "a", List.of(1, 2), "m", Map.of("y", true, "b", "x")));
    assertThat(p.data()).isEqualTo("{\"a\":[1,2],\"m\":{\"b\":\"x\",\"y\":true},\"z\":1}");
  }

  @Test
  void dataFromARecordKeepsTheDeclarationOrder() {
    assertThat(Push.of("fulfil:order:1", "order.updated", new Order("ord_1", 7)).data()).isEqualTo("{\"orderId\":\"ord_1\",\"version\":7}");
  }

  @Test
  void jsonTextIsKeptAsWrittenApartFromWhitespaceOutsideStrings() {
    Push p = Push.ofJson("fulfil:order:1", "order.updated", "{ \"b\" : \"a  b\\\" c\" ,\n \"a\" : 1.50e2 }");
    assertThat(p.data()).isEqualTo("{\"b\":\"a  b\\\" c\",\"a\":1.50e2}");
  }

  @Test
  void dataThatIsNotAnObjectOrNotJsonIsRefused() {
    assertThat(reason(catchThrowable(() -> Push.of("fulfil:order:1", "order.updated", List.of(1, 2))))).isEqualTo("DATA_NOT_OBJECT");
    assertThat(reason(catchThrowable(() -> Push.ofJson("fulfil:order:1", "order.updated", "\"text\"")))).isEqualTo("DATA_NOT_OBJECT");
    assertThat(reason(catchThrowable(() -> Push.ofJson("fulfil:order:1", "order.updated", "{\"a\":")))).isEqualTo("DATA_INVALID");
    assertThat(reason(catchThrowable(() -> Push.ofJson("fulfil:order:1", "order.updated", "{} {}")))).isEqualTo("DATA_INVALID");
    assertThat(reason(catchThrowable(() -> Push.ofJson("fulfil:order:1", "order.updated", "{\"a\":1,\"a\":2}")))).as("duplicate names").isEqualTo("DATA_INVALID");
  }

  @Test
  void theSizeLimitCountsUtf8BytesOfTheCompactText() {
    Map<String, String> big = new LinkedHashMap<>();
    big.put("s", "é".repeat(32_764)); // {"s":""} is 8 bytes; 2 bytes per é
    assertThat(Push.of("fulfil:order:1", "order.updated", big).data().getBytes(java.nio.charset.StandardCharsets.UTF_8)).hasSize(8 + 65_528);
    big.put("s", "é".repeat(32_765));
    assertThat(reason(catchThrowable(() -> Push.of("fulfil:order:1", "order.updated", big)))).isEqualTo("DATA_TOO_LARGE");
  }

  @Test
  void topicAndTypeAreCheckedByTheConstructor() {
    assertThat(reason(catchThrowable(() -> new Push("Fulfil:order", "order.updated", "{}")))).isEqualTo("TOPIC_INVALID");
    assertThat(reason(catchThrowable(() -> new Push("fulfil:order", "reset", "{}")))).isEqualTo("TYPE_RESERVED");
    assertThat(reason(catchThrowable(() -> new Push("fulfil:order", "fw.anything", "{}")))).isEqualTo("TYPE_RESERVED");
    assertThat(new Push("fulfil:order", "reset.done", "{ }").data()).isEqualTo("{}");
  }

  @Test
  void anInvalidPushIsAnIllegalArgumentException() {
    assertThat(catchThrowable(() -> Push.of("fulfil", "x", Map.of()))).isInstanceOf(IllegalArgumentException.class);
  }

  Push base() {
    return Push.of("fulfil:order:1", "order.updated", Map.of());
  }

  @Test
  void aPushIsInItsTopicsMessageGroupUnlessTheOptionsSayOtherwise() {
    assertThat(base().group()).isEqualTo("fulfil:order:1");
    assertThat(base().withMessageGroup("fulfil:board").group()).isEqualTo("fulfil:board");
    assertThat(base().withoutMessageGroup().group()).isNull();
    assertThat(base().withMessageGroup("fulfil:board").withoutMessageGroup().group()).as("no group wins").isNull();
    assertThat(base().withoutMessageGroup().withMessageGroup("fulfil:board").group()).as("in either order").isNull();
  }

  @Test
  void theOptionsKeepTheOtherFields() {
    Push p = base().withId("PUSH_1").withClientCode("acme").withMessageGroup("g");
    assertThat(p.id()).isEqualTo("PUSH_1");
    assertThat(p.clientCode()).isEqualTo("acme");
    assertThat(p.messageGroup()).isEqualTo("g");
    assertThat(p.topic()).isEqualTo("fulfil:order:1");
    assertThat(p.data()).isEqualTo("{}");
    assertThat(base().id()).isNull();
    assertThat(base().clientCode()).isNull();
  }

  @Test
  void anEmptyOptionIsNotSet() {
    assertThat(base().withId("").id()).isNull();
    assertThat(base().withClientCode("").clientCode()).isNull();
    assertThat(base().withMessageGroup("").group()).isEqualTo("fulfil:order:1");
  }

  @Test
  void aPushIdIsOneToTwentySixOfTheIdAlphabet() {
    assertThat(base().withId("a").id()).isEqualTo("a");
    assertThat(base().withId("Z9_-".repeat(6) + "ab").id()).hasSize(26);
    assertThat(reason(catchThrowable(() -> base().withId("a".repeat(27))))).isEqualTo("PUSH_ID_INVALID");
    assertThat(reason(catchThrowable(() -> base().withId("bad id")))).isEqualTo("PUSH_ID_INVALID");
    assertThat(reason(catchThrowable(() -> base().withId("a:b")))).isEqualTo("PUSH_ID_INVALID");
    assertThat(reason(catchThrowable(() -> Push.checkId("")))).isEqualTo("PUSH_ID_INVALID");
  }

  @Test
  void aClientCodeIsOneToOneHundredCharactersAndNotBlank() {
    assertThat(base().withClientCode("a".repeat(100)).clientCode()).hasSize(100);
    assertThat(reason(catchThrowable(() -> base().withClientCode("a".repeat(101))))).isEqualTo("CLIENT_INVALID");
    assertThat(reason(catchThrowable(() -> base().withClientCode("   ")))).isEqualTo("CLIENT_INVALID");
  }

  @Test
  void aMessageGroupOfMoreThan255CharactersIsRefused() {
    assertThat(base().withMessageGroup("g".repeat(255)).group()).hasSize(255);
    assertThat(reason(catchThrowable(() -> base().withMessageGroup("g".repeat(256))))).isEqualTo("TOPIC_INVALID");
  }

  @Test
  void checkFitsCountsBytesAndAcceptsTheLimitItself() {
    Push p = Push.of("fulfil:order:1", "x", Map.of("s", "é")); // {"s":"é"} is 10 bytes
    p.checkFits(10);
    assertThat(reason(catchThrowable(() -> p.checkFits(9)))).isEqualTo("DATA_TOO_LARGE");
  }
}
