package io.logres.tarva.errorprone;

import com.google.errorprone.CompilationTestHelper;
import org.junit.jupiter.api.Test;

class GuardrailsTest {

  @Test
  void noSinkFlagsSecretProtectedValueAndDocLinkUrlInLogsAndExceptions() {
    CompilationTestHelper.newInstance(NoSink.class, getClass())
        .addSourceLines(
            "io/logres/tarva/config/Secret.java",
            """
            package io.logres.tarva.config;
            public final class Secret { public String reveal() { return "x"; } }
            """)
        .addSourceLines(
            "io/logres/tarva/protect/ProtectedValue.java",
            """
            package io.logres.tarva.protect;
            public final class ProtectedValue { public String reveal() { return "p"; } }
            """)
        .addSourceLines(
            "io/logres/tarva/doclinks/DocumentLink.java",
            """
            package io.logres.tarva.doclinks;
            public final class DocumentLink {
              public String id() { return "dl_1"; }
              public String url() { return "https://example.com/secret"; }
            }
            """)
        .addSourceLines(
            "Sample.java",
            """
            import io.logres.tarva.config.Secret;
            import io.logres.tarva.doclinks.DocumentLink;
            import io.logres.tarva.protect.ProtectedValue;
            import org.slf4j.Logger;
            import org.slf4j.LoggerFactory;
            class Sample {
              private static final Logger LOG = LoggerFactory.getLogger(Sample.class);
              void test(Secret s, ProtectedValue pv, DocumentLink link) {
                LOG.info("ok {}", s);
                LOG.info("ok {}", link.id());
                // BUG: Diagnostic contains: must not be passed to a log
                LOG.info("bad {}", s.reveal());
                String raw = pv.reveal();
                // BUG: Diagnostic contains: must not be passed to a log
                System.out.println("pii=" + raw);
                // BUG: Diagnostic contains: must not be included in an exception message
                throw new IllegalStateException("url=" + link.url());
              }
            }
            """)
        .doTest();
  }

  @Test
  void writeBoundaryFlagsDirectSqlWritesInsideRouteHandlers() {
    CompilationTestHelper.newInstance(WriteBoundary.class, getClass())
        .addSourceLines(
            "io/logres/tarva/http/Routes.java",
            """
            package io.logres.tarva.http;
            import java.util.function.Consumer;
            public final class Routes {
              public void post(String path, Consumer<String> h) {}
            }
            """)
        .addSourceLines(
            "Sample.java",
            """
            import io.logres.tarva.http.Routes;
            import java.sql.Connection;
            import java.sql.PreparedStatement;
            class Sample {
              void mount(Routes routes, Connection c) {
                routes.post("/orders", r -> {
                  try {
                    // BUG: Diagnostic contains: Direct SQL write inside HTTP route handler
                    PreparedStatement ps = c.prepareStatement("INSERT INTO orders VALUES (1)");
                    // BUG: Diagnostic contains: Direct SQL write inside HTTP route handler
                    ps.executeUpdate();
                  } catch (Exception ignored) {}
                });
              }
              void repositoryWrite(Connection c) throws Exception {
                PreparedStatement ps = c.prepareStatement("INSERT INTO orders VALUES (1)");
                ps.executeUpdate();
              }
            }
            """)
        .doTest();
  }

  @Test
  void operationParamDeclaredFlagsUndeclaredPathAndQueryParamsAcrossFiles() {
    CompilationTestHelper.newInstance(OperationParamDeclared.class, getClass())
        .addSourceLines(
            "io/logres/tarva/http/Operation.java",
            """
            package io.logres.tarva.http;
            public final class Operation {
              public static Operation get(String id, String path) { return new Operation(); }
              public Operation path(Object p) { return this; }
              public Operation query(Object q) { return this; }
              public Operation build() { return this; }
            }
            """)
        .addSourceLines(
            "io/logres/tarva/http/OperationRequest.java",
            """
            package io.logres.tarva.http;
            public final class OperationRequest {
              public String path(Object p) { return ""; }
              public String query(Object q) { return ""; }
            }
            """)
        .addSourceLines(
            "io/logres/tarva/http/Routes.java",
            """
            package io.logres.tarva.http;
            import java.util.function.Consumer;
            public final class Routes {
              public void bind(Operation op, Consumer<OperationRequest> h) {}
            }
            """)
        .addSourceLines(
            "Api.java",
            """
            import io.logres.tarva.http.Operation;
            class Api {
              static final Object ID = new Object();
              static final Object OTHER = new Object();
              static final Operation GET = Operation.get("get", "/items/{id}").path(ID).build();
            }
            """)
        .addSourceLines(
            "Handlers.java",
            """
            import io.logres.tarva.http.Routes;
            class Handlers {
              void mount(Routes routes) {
                routes.bind(Api.GET, r -> {
                  r.path(Api.ID);
                  // BUG: Diagnostic contains: not declared on the bound Operation
                  r.path(Api.OTHER);
                });
              }
            }
            """)
        .doTest();
  }

  @Test
  void constantIdentifierFlagsInvalidLiterals() {
    CompilationTestHelper.newInstance(ConstantIdentifier.class, getClass())
        .addSourceLines(
            "io/logres/tarva/context/ApplicationCode.java",
            """
            package io.logres.tarva.context;
            public record ApplicationCode(String value) {}
            """)
        .addSourceLines(
            "io/logres/tarva/config/Setting.java",
            """
            package io.logres.tarva.config;
            public final class Setting<T> {
              public static Setting<String> string(String key) { return new Setting<>(); }
            }
            """)
        .addSourceLines(
            "Sample.java",
            """
            import io.logres.tarva.config.Setting;
            import io.logres.tarva.context.ApplicationCode;
            class Sample {
              ApplicationCode ok = new ApplicationCode("orders-demo");
              // BUG: Diagnostic contains: must match [a-z][a-z0-9-]*
              ApplicationCode bad = new ApplicationCode("Orders_Demo");
              Setting<String> sOk = Setting.string("http.max-body-bytes");
              // BUG: Diagnostic contains: Setting key literal
              Setting<String> sBad = Setting.string("HTTP.Port");
            }
            """)
        .doTest();
  }
}
