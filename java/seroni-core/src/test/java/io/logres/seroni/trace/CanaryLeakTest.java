package io.logres.seroni.trace;

import static org.junit.jupiter.api.Assertions.assertFalse;

import io.logres.seroni.config.Secret;
import io.logres.seroni.protect.ProtectedValue;
import java.io.FileNotFoundException;
import java.net.URISyntaxException;
import java.net.UnknownHostException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.SQLException;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.ObjectMapper;

final class CanaryLeakTest {

  @Test
  void plantedCanariesNeverReachExportedSpansOrOtlp() throws Exception {
    Path file = Path.of("..", "..", "conformance", "trace", "canaries.json");
    Map<String, Object> doc =
        new ObjectMapper().readValue(Files.readString(file), new TypeReference<>() {});
    @SuppressWarnings("unchecked")
    Map<String, String> canaries = (Map<String, String>) doc.get("canaries");

    var rig = TraceRig.keepingAll();
    Secret secret = Secret.of(canaries.get("secretToken"));
    ProtectedValue pii = ProtectedValue.of(canaries.get("identityNumber"));

    Span root = rig.tracer().root(Kind.SERVER, "GET /customers/{id}", Origin.none());
    try {
      root.run(
          () -> {
            Trace.run(
                "format-check",
                span -> {
                  span.set(Attr.string("secret", secret.toString()));
                  span.set(Attr.string("pii", pii.toString()));
                });
            Trace.run(
                "sql-fail",
                span ->
                    span.fail(
                        new SQLException(
                            "duplicate key value violates unique constraint: Key (email)=("
                                + canaries.get("email")
                                + ") already exists")));
            Trace.run(
                "uri-fail",
                span ->
                    span.fail(
                        new URISyntaxException(
                            "https://api.example.test/?api_key=" + canaries.get("queryParamSecret"),
                            "bad uri")));
            Trace.run(
                "dns-fail",
                span -> span.fail(new UnknownHostException(canaries.get("dnsHostSecret"))));
            Trace.run(
                "file-fail",
                span ->
                    span.fail(
                        new FileNotFoundException(
                            canaries.get("filePathSecret") + " (Permission denied)")));
            Trace.run(
                "json-fail",
                span -> {
                  try {
                    new ObjectMapper()
                        .readTree("{\"x\": " + canaries.get("jsonBodyFragment") + "}");
                  } catch (RuntimeException e) {
                    span.fail(e);
                  }
                });
          });
    } finally {
      root.end();
    }

    List<SpanData> spans = rig.kept().stream().flatMap(List::stream).toList();
    assertFalse(spans.isEmpty(), "expected exported spans");
    String otlp = Otlp.encode(List.of(Attr.string("service.name", "canary-test")), spans);
    for (var entry : canaries.entrySet()) {
      assertFalse(
          otlp.contains(entry.getValue()),
          () ->
              "canary "
                  + entry.getKey()
                  + " ("
                  + entry.getValue()
                  + ") leaked into exported OTLP payload:\n"
                  + otlp);
    }
  }
}
