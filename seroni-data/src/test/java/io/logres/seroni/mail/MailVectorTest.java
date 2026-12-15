package io.logres.seroni.mail;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.conformance.JsonVectors;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.CorrelationId;
import io.logres.seroni.core.App;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/**
 * {@code conformance/mail/messages.json}, written for the Go build from the contract text (mail
 * ruling 10: Go writes the vector files, Java compares): every case builds one message of the type
 * {@code test:billing:invoice:issued} and compares the batch item as exact text, or the reason the
 * builder refuses it with.
 */
class MailVectorTest {

  static final MailType DECLARED = MailType.of("test:billing:invoice:issued", "Invoice issued", "");
  static final MailType UNDECLARED = MailType.of("test:billing:invoice:issued", "Invoice issued", "");

  static {
    Mails.declare(App.create("test"), DECLARED);
  }

  /** A string of the case, or {@code {repeat, times}}. */
  static String text(JsonNode v) {
    if (v.isObject()) {
      return v.get("repeat").asString().repeat(v.get("times").asInt());
    }
    return v.asString();
  }

  static List<Address> addresses(JsonNode list) {
    List<Address> out = new ArrayList<>();
    for (JsonNode a : list) {
      JsonNode name = a.get("name");
      out.add(new Address(text(a.get("address")), name == null ? null : text(name)));
    }
    return out;
  }

  /** The item the case expects, written compactly with its members in order. */
  static String expected(JsonNode item) {
    return JsonVectors.mapper().writeValueAsString(expand(item));
  }

  static JsonNode expand(JsonNode node) {
    if (node.isObject() && node.has("repeat") && node.has("times") && node.size() == 2) {
      return JsonVectors.mapper().getNodeFactory().textNode(text(node));
    }
    if (node.isObject()) {
      var out = JsonVectors.mapper().createObjectNode();
      for (var e : node.properties()) {
        out.set(e.getKey(), expand(e.getValue()));
      }
      return out;
    }
    if (node.isArray()) {
      var out = JsonVectors.mapper().createArrayNode();
      for (JsonNode n : node) {
        out.add(expand(n));
      }
      return out;
    }
    return node;
  }

  static Mail.Builder builder(JsonNode c) {
    JsonNode m = c.get("message");
    boolean declared = !m.has("declared") || m.get("declared").asBoolean();
    Mail.Builder b = Mail.builder(declared ? DECLARED : UNDECLARED);
    if (m.has("to")) {
      b.to(addresses(m.get("to")).toArray(Address[]::new));
    }
    if (m.has("cc")) {
      b.cc(addresses(m.get("cc")).toArray(Address[]::new));
    }
    if (m.has("bcc")) {
      b.bcc(addresses(m.get("bcc")).toArray(Address[]::new));
    }
    if (m.has("sender")) {
      b.sender(text(m.get("sender")));
    }
    if (m.has("replyTo")) {
      b.replyTo(text(m.get("replyTo")));
    }
    if (m.has("subject")) {
      b.subject(text(m.get("subject")));
    }
    if (m.has("text")) {
      b.text(text(m.get("text")));
    }
    if (m.has("html")) {
      b.html(text(m.get("html")));
    }
    if (m.has("reference")) {
      b.reference(text(m.get("reference")));
    }
    if (m.has("idempotencyKey")) {
      b.idempotencyKey(text(m.get("idempotencyKey")));
    }
    if (m.has("expiresAt")) {
      Instant at = OffsetDateTime.parse(text(m.get("expiresAt"))).toInstant();
      // Go's zero time.Time: a builder that takes a nullable instant refuses null instead (the case's note)
      b.expiresAt(at.equals(Instant.parse("0001-01-01T00:00:00Z")) ? null : at);
    }
    return b;
  }

  @Test
  void messagesAreBuiltAndRefusedAsTheVectorsSay() {
    JsonNode cases = JsonVectors.read("mail/messages.json").get("cases");
    int items = 0;
    int refused = 0;
    for (JsonNode c : cases) {
      String name = c.get("name").asString();
      JsonNode expect = c.get("expect");
      if (expect.has("refused")) {
        String reason = expect.get("refused").asString();
        assertThatThrownBy(() -> builder(c).build())
            .as(name)
            .isInstanceOfSatisfying(InvalidMessageException.class, e -> assertThat(e.reason()).as(name).isEqualTo(reason));
        refused++;
        continue;
      }
      JsonNode cx = c.get("context");
      Context context =
          Context.of(new ClientId(cx.get("client").asString())).withCorrelationId(new CorrelationId(cx.get("correlation").asString()));
      Mail mail = builder(c).build();
      assertThat(mail.item(context, c.get("id").asString())).as(name).isEqualTo(expected(expect.get("item")));
      items++;
    }
    assertThat(items).isEqualTo(7);
    assertThat(refused).isEqualTo(cases.size() - 7);
  }
}
