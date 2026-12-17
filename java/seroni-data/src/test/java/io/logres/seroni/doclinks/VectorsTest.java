package io.logres.seroni.doclinks;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.conformance.JsonVectors;
import java.util.Base64;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The shared vectors of {@code conformance/document-links/links.json} (Go writes them, Java
 * compares), and the parts of the module that are pure functions: the Go build's {@code
 * vectors_internal_test.go}.
 */
class VectorsTest {

  static final HexFormat HEX = HexFormat.of();

  @Test
  void everyConformanceVectorHolds() {
    ObjectNode v = JsonVectors.read("document-links/links.json");
    for (String section : List.of("secrets", "urls", "queries", "ids")) {
      assertThat(v.path(section).size()).as("the section " + section).isPositive();
    }
    for (JsonNode c : v.path("secrets")) {
      String name = c.path("name").asString();
      byte[] bytes = HEX.parseHex(c.path("bytesHex").asString());
      assertThat(LinkText.encode(bytes)).as("secret " + name).isEqualTo(c.path("text").asString());
      assertThat(HEX.formatHex(LinkText.sha256(bytes))).as("secret " + name).isEqualTo(c.path("sha256Hex").asString());
      byte[] back = LinkText.parseSecret("k=" + c.path("text").asString());
      assertThat(back).as("secret " + name + " parses back").isEqualTo(bytes);
    }
    for (JsonNode c : v.path("urls")) {
      byte[] secret = Base64.getUrlDecoder().decode(c.path("secretText").asString());
      String got = LinkText.url(LinkText.base(c.path("base").asString(), c.path("path").asString()), c.path("id").asString(), secret);
      assertThat(got).as("url " + c.path("name").asString()).isEqualTo(c.path("url").asString());
    }
    for (JsonNode c : v.path("queries")) {
      String name = c.path("name").asString();
      byte[] got = LinkText.parseSecret(c.path("query").asString());
      if (c.path("refused").asBoolean(false)) {
        assertThat(got).as("query " + name + " is refused").isNull();
      } else {
        assertThat(got).as("query " + name).isNotNull();
        assertThat(HEX.formatHex(got)).as("query " + name).isEqualTo(c.path("secretHex").asString());
      }
    }
    for (JsonNode c : v.path("ids")) {
      assertThat(LinkText.validId(c.path("id").asString())).as("id " + c.path("name").asString()).isEqualTo(c.path("valid").asBoolean());
    }
  }

  @Test
  void anAbsentQueryIsRefused() {
    assertThat(LinkText.parseSecret(null)).isNull();
  }

  @Test
  void theLanguageIsTheFirstTag() {
    Map<String, String> cases = new LinkedHashMap<>();
    cases.put("", "");
    cases.put("*", "");
    cases.put("af-ZA,en;q=0.8", "af-za");
    cases.put("en;q=0.9", "en");
    cases.put("\tde", "de");
    cases.put("x<script>", "");
    cases.put("zu-ZA-x-private-subtag-very-long-tag-here", "");
    cases.forEach((header, want) -> assertThat(LinkText.language(header)).as(header).isEqualTo(want));
    assertThat(LinkText.language(null)).isEmpty();
  }

  @Test
  void aPublicBaseUrlIsChecked() {
    Map<String, Boolean> fine = Map.of("https://a.example", false, "http://localhost:8080", true, "https://a.example/billing", false);
    fine.forEach((raw, local) -> assertThat(DocumentLinks.checkBaseUrl(raw, local)).as(raw).isNull());
    for (String raw :
        List.of("http://a.example", "https://user@a.example", "https://a.example#x", "https://a.example?", "/relative", "ftp://a.example")) {
      assertThat(DocumentLinks.checkBaseUrl(raw, false)).as(raw + " outside local and test").isNotNull();
    }
  }

  @Test
  void theDefaultPageIsGosByteForByte() {
    // the same bytes as Go's DefaultRefusalPage: its length and SHA-256, taken from the Go build
    byte[] page = DocumentLinks.defaultRefusalPage();
    assertThat(page).hasSize(491);
    assertThat(HEX.formatHex(LinkText.sha256(page))).isEqualTo("255b14c6d9febc7630c62477e1547159e8747f4b90b030728073400180493d3e");
    assertThat(new String(page, java.nio.charset.StandardCharsets.UTF_8))
        .startsWith("<!DOCTYPE html>\n<html lang=\"en\">\n")
        .endsWith("</body>\n</html>\n")
        .doesNotContain("<script")
        .doesNotContain("http");
    page[0] = 'x';
    assertThat(DocumentLinks.defaultRefusalPage()[0]).as("the page is a copy").isEqualTo((byte) '<');
  }
}
