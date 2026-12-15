package io.logres.seroni.protect;

import static io.logres.seroni.protect.Fleet.ACME;
import static io.logres.seroni.protect.Fleet.TEST_KEY_0;
import static io.logres.seroni.protect.Fleet.TEST_KEY_1;
import static io.logres.seroni.protect.Fleet.TEST_KEY_2;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowableOfType;

import io.logres.seroni.conformance.JsonVectors;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.LogCapture;
import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;

/**
 * The runner of {@code conformance/protect} (data-protection contract section 4): the bytes a Go
 * replica produces and reads. The files were written by a stand-alone program, not by either
 * framework, so they are only compared here. Every case goes through the built module; only the
 * nonce is pinned, by the hook of the module's tests.
 */
class ProtectVectorsTest {

  @TempDir Path dir;

  /** A field per label a vector names, without normalising: the vectors give the text as it is sealed and hashed. */
  private static Map<String, ProtectedField> fields(List<String> labels) {
    Map<String, ProtectedField> out = new LinkedHashMap<>();
    labels.forEach(l -> out.computeIfAbsent(l, ProtectedField::of));
    return out;
  }

  private static List<JsonNode> list(JsonNode n) {
    List<JsonNode> out = new ArrayList<>();
    n.forEach(out::add);
    return out;
  }

  private Fleet.Replica replica(Fleet f, Map<String, ProtectedField> fields) {
    Fleet.Setup s = new Fleet.Setup();
    s.fields = List.copyOf(fields.values());
    return f.replica(s);
  }

  @Test
  void sealAndOpen() {
    JsonNode v = JsonVectors.read("protect/seal.json");
    List<JsonNode> seal = list(v.get("seal"));
    List<JsonNode> open = list(v.get("open"));
    assertThat(seal.size()).as("seal cases").isGreaterThanOrEqualTo(8);
    assertThat(open.size()).as("open cases").isGreaterThanOrEqualTo(25);
    List<String> labels = new ArrayList<>();
    seal.forEach(c -> labels.add(c.get("field").asString()));
    open.forEach(c -> labels.add(c.get("field").asString()));
    Map<String, ProtectedField> fields = fields(labels);

    try (Fleet f = new Fleet(dir);
        LogCapture logs = LogCapture.start()) {
      Fleet.Replica r = replica(f, fields);
      for (JsonNode c : seal) {
        String name = c.get("name").asString();
        ClientId client = new ClientId(c.get("client").asString());
        byte[] nonce = HexFormat.of().parseHex(c.get("nonce").asString());
        assertThat(nonce).as(name).hasSize(12);
        f.keys.set(client, c.get("ring").asString());
        r.p.random(
            b -> {
              if (b.length != nonce.length) {
                throw new IllegalStateException("only a nonce is drawn when the client has a key");
              }
              System.arraycopy(nonce, 0, b, 0, nonce.length);
            });
        ProtectedField field = fields.get(c.get("field").asString());
        String plaintext = c.get("plaintext").asString();
        String sealed = r.p.seal(Context.of(client), field, ProtectedValue.of(plaintext));
        assertThat(sealed).as(name).isEqualTo(c.get("sealed").asString());
        r.mustOpen(client, field, sealed, "opened:" + plaintext);
        f.keys.memory.delete(client, Fleet.KEY_NAME);
      }

      for (JsonNode c : open) {
        String name = c.get("name").asString();
        ClientId client = new ClientId(c.get("client").asString());
        JsonNode ring = c.get("ring");
        if (ring != null && !ring.isNull()) {
          f.keys.set(client, ring.asString());
        }
        ProtectedField field = fields.get(c.get("field").asString());
        String sealed = c.get("sealed").asString();
        JsonNode expect = c.get("expect");
        switch (expect.get("outcome").asString()) {
          case "opened" -> r.mustOpen(client, field, sealed, "opened:" + expect.get("plaintext").asString());
          case "erased" -> r.mustOpen(client, field, sealed, "erased");
          case "malformed" -> {
            ProtectException e = catchThrowableOfType(ProtectException.class, () -> r.open(client, field, sealed));
            assertThat(e).as(name).isNotNull();
            assertThat(e.kind()).as(name).isEqualTo(ProtectException.Kind.MALFORMED);
          }
          default -> throw new AssertionError(name + ": unknown outcome");
        }
        f.keys.memory.delete(client, Fleet.KEY_NAME);
      }
      // nothing of a key, and no stored text, reached the log, whatever the outcome
      assertThat(logs.text())
          .doesNotContain(TEST_KEY_0)
          .doesNotContain(TEST_KEY_1)
          .doesNotContain(TEST_KEY_2)
          .doesNotContain(seal.getFirst().get("sealed").asString())
          .doesNotContain(seal.getFirst().get("plaintext").asString());
    }
  }

  @Test
  void index() {
    List<JsonNode> cases = list(JsonVectors.read("protect/index.json").get("cases"));
    assertThat(cases.size()).isGreaterThanOrEqualTo(6);
    Map<String, ProtectedField> fields = fields(cases.stream().map(c -> c.get("field").asString()).toList());
    try (Fleet f = new Fleet(dir)) {
      Fleet.Replica r = replica(f, fields);
      Context cx = Context.of(ACME);
      for (JsonNode c : cases) {
        String name = c.get("name").asString();
        f.keys.set(ACME, c.get("ring").asString());
        ProtectedField field = fields.get(c.get("field").asString());
        ProtectedValue value = ProtectedValue.of(c.get("normalised").asString());
        List<String> want = list(c.get("values")).stream().map(JsonNode::asString).toList();
        assertThat(r.p.searchValues(cx, field, value)).as(name).isEqualTo(want);
        // the value to store is the one under the current key
        assertThat(r.p.index(cx, field, value)).as(name).isEqualTo(want.getFirst());
      }
    }
  }

  @Test
  void keyRings() {
    List<JsonNode> cases = list(JsonVectors.read("protect/keyrings.json").get("cases"));
    assertThat(cases.size()).isGreaterThanOrEqualTo(25);
    try (Fleet f = new Fleet(dir);
        LogCapture logs = LogCapture.start()) {
      Fleet.Replica r = f.replica();
      Context cx = Context.of(ACME);
      for (JsonNode c : cases) {
        String name = c.get("name").asString();
        String secret = c.get("secret").asString();
        JsonNode expect = c.get("expect");
        String outcome = expect.get("outcome").asString();
        // what the module reads the secret as
        Optional<KeyRing.Marker> marker = KeyRing.parseMarker(secret);
        String read;
        List<String> kids = List.of();
        if (marker.isPresent()) {
          read = "erased";
        } else {
          try {
            kids = KeyRing.parse(secret).stream().map(RingKey::kid).toList();
            read = "ring";
          } catch (IllegalArgumentException e) {
            read = "refused";
          }
        }
        assertThat(read).as(name).isEqualTo(outcome);
        List<String> wantKids =
            expect.has("kids") ? list(expect.get("kids")).stream().map(JsonNode::asString).toList() : List.of();
        assertThat(kids).as(name).isEqualTo(wantKids);
        Instant wantAt = expect.has("erasedAt") ? Instant.parse(expect.get("erasedAt").asString()) : null;
        assertThat(marker.map(KeyRing.Marker::at).orElse(null)).as(name).isEqualTo(wantAt);

        // and what the module does with such a secret
        if (secret.isEmpty()) {
          continue; // the stores read an empty secret as "no such secret"
        }
        f.keys.set(ACME, secret);
        long before = f.keys.puts.get();
        switch (outcome) {
          case "ring" -> assertThat(r.p.provision(cx)).as(name).isEqualTo(new Provisioned(wantKids.getFirst(), false));
          case "erased" ->
              assertThat(catchThrowableOfType(ProtectException.class, () -> r.p.provision(cx)).kind())
                  .as(name)
                  .isEqualTo(ProtectException.Kind.ERASED);
          case "refused" ->
              assertThat(catchThrowableOfType(ProtectException.class, () -> r.p.provision(cx)).kind())
                  .as(name)
                  .isEqualTo(ProtectException.Kind.UNAVAILABLE);
          default -> throw new AssertionError(name + ": unknown outcome");
        }
        assertThat(f.keys.puts.get()).as(name + ": the secret was written to").isEqualTo(before);
        assertThat(f.keys.ring(ACME)).as(name).isEqualTo(secret);
      }
      assertThat(logs.text()).doesNotContain(TEST_KEY_0).doesNotContain(TEST_KEY_1).doesNotContain(TEST_KEY_2);
    }
  }
}
