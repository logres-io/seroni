package io.logres.seroni.core;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.config.Setting;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Origin;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.SpanData;
import io.logres.seroni.trace.Tracer;
import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

class ErgonomicsTest {

  @Test
  void requirePrincipalReturnsPrincipalOrThrows() {
    Context noPrincipal = Context.of(new ClientId("acme"));
    assertThatThrownBy(noPrincipal::requirePrincipal).isInstanceOf(IllegalStateException.class);
    Context withPrincipal = noPrincipal.withPrincipal(new PrincipalId("prn_ann"));
    assertThat(withPrincipal.requirePrincipal()).isEqualTo(new PrincipalId("prn_ann"));
  }

  @Test
  void spanFailScrubsSensitiveNetworkExceptionMessages() {
    List<SpanData> exported = new ArrayList<>();
    Tracer tracer =
        Tracer.builder(InstantSource.system())
            .ratio(1.0)
            .sink(exported::addAll)
            .build();
    Span root = tracer.root(Kind.SERVER, "POST /sync", Origin.none());
    root.fail(new RuntimeException("calling upstream", new UnknownHostException("secret-internal.corp")));
    root.end();

    assertThat(exported).hasSize(1);
    SpanData data = exported.getFirst();
    assertThat(data.message()).isEqualTo("DNS lookup failed");
    assertThat(data.attrs()).contains(Attr.string(Attr.ERROR_TYPE, UnknownHostException.class.getName()));
  }

  @Test
  void builtInListAndConfigSchemaCommandsRunAtDeclarationPhase() {
    ByteArrayOutputStream listOut = new ByteArrayOutputStream();
    App listApp =
        App.create(
            "orders",
            AppOptions.builder()
                .environment(java.util.Map.of())
                .output(new PrintStream(listOut, true, StandardCharsets.UTF_8))
                .build());
    listApp.module("orders").declare(Setting.secret("orders.api-key").asRequired().describedAs("API key"));
    App.LaunchResult<?> listResult = listApp.launchAction(new String[] {"list"}, b -> {});
    assertThat(listResult).isEqualTo(new App.LaunchResult.Ran<>(0));
    assertThat(listOut.toString(StandardCharsets.UTF_8))
        .contains("serve")
        .contains("list")
        .contains("config-schema");

    ByteArrayOutputStream schemaOut = new ByteArrayOutputStream();
    App schemaApp =
        App.create(
            "orders",
            AppOptions.builder()
                .environment(java.util.Map.of())
                .output(new PrintStream(schemaOut, true, StandardCharsets.UTF_8))
                .build());
    schemaApp.module("orders").declare(Setting.secret("orders.api-key").asRequired().describedAs("API key"));
    App.LaunchResult<?> schemaResult = schemaApp.launchAction(new String[] {"config-schema"}, b -> {});
    assertThat(schemaResult).isEqualTo(new App.LaunchResult.Ran<>(0));
    assertThat(schemaOut.toString(StandardCharsets.UTF_8))
        .contains("orders.api-key")
        .contains("ORDERS_API_KEY")
        .contains("required,secret");
  }
}
