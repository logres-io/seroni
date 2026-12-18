package io.logres.seroni.errorprone;

import com.google.errorprone.CompilationTestHelper;
import org.junit.jupiter.api.Test;

class GuardrailsTest {

  @Test
  void noSinkFlagsSecretProtectedValueAndDocLinkUrlInLogsAndExceptions() {
    CompilationTestHelper.newInstance(NoSink.class, getClass())
        .addSourceLines(
            "io/logres/seroni/config/Secret.java",
            """
            package io.logres.seroni.config;
            public final class Secret { public String reveal() { return "x"; } }
            """)
        .addSourceLines(
            "io/logres/seroni/protect/ProtectedValue.java",
            """
            package io.logres.seroni.protect;
            public final class ProtectedValue { public String reveal() { return "p"; } }
            """)
        .addSourceLines(
            "io/logres/seroni/doclinks/DocumentLink.java",
            """
            package io.logres.seroni.doclinks;
            public final class DocumentLink {
              public String id() { return "dl_1"; }
              public String url() { return "https://example.com/secret"; }
            }
            """)
        .addSourceLines(
            "Sample.java",
            """
            import io.logres.seroni.config.Secret;
            import io.logres.seroni.doclinks.DocumentLink;
            import io.logres.seroni.protect.ProtectedValue;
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
            "io/logres/seroni/http/Routes.java",
            """
            package io.logres.seroni.http;
            import java.util.function.Consumer;
            public final class Routes {
              public void post(String path, Consumer<String> h) {}
            }
            """)
        .addSourceLines(
            "Sample.java",
            """
            import io.logres.seroni.http.Routes;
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
            "io/logres/seroni/http/Operation.java",
            """
            package io.logres.seroni.http;
            public final class Operation {
              public static Operation get(String id, String path) { return new Operation(); }
              public Operation path(Object p) { return this; }
              public Operation query(Object q) { return this; }
              public Operation build() { return this; }
            }
            """)
        .addSourceLines(
            "io/logres/seroni/http/OperationRequest.java",
            """
            package io.logres.seroni.http;
            public final class OperationRequest {
              public String path(Object p) { return ""; }
              public String query(Object q) { return ""; }
            }
            """)
        .addSourceLines(
            "io/logres/seroni/http/Routes.java",
            """
            package io.logres.seroni.http;
            import java.util.function.Consumer;
            public final class Routes {
              public void bind(Operation op, Consumer<OperationRequest> h) {}
            }
            """)
        .addSourceLines(
            "Api.java",
            """
            import io.logres.seroni.http.Operation;
            class Api {
              static final Object ID = new Object();
              static final Object OTHER = new Object();
              static final Operation GET = Operation.get("get", "/items/{id}").path(ID).build();
            }
            """)
        .addSourceLines(
            "Handlers.java",
            """
            import io.logres.seroni.http.Routes;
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
            "io/logres/seroni/context/ApplicationCode.java",
            """
            package io.logres.seroni.context;
            public record ApplicationCode(String value) {}
            """)
        .addSourceLines(
            "io/logres/seroni/config/Setting.java",
            """
            package io.logres.seroni.config;
            public final class Setting<T> {
              public static Setting<String> string(String key) { return new Setting<>(); }
            }
            """)
        .addSourceLines(
            "Sample.java",
            """
            import io.logres.seroni.config.Setting;
            import io.logres.seroni.context.ApplicationCode;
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

  @Test
  void constantIdentifierFlagsInvalidJobTypeCodes() {
    CompilationTestHelper.newInstance(ConstantIdentifier.class, getClass())
        .addSourceLines(
            "io/logres/seroni/usecase/JobType.java",
            """
            package io.logres.seroni.usecase;
            public record JobType<T>(String code, Class<T> payloadType) {
              public static <T> JobType<T> of(String code, Class<T> payloadType) { return null; }
            }
            """)
        .addSourceLines(
            "Sample.java",
            """
            import io.logres.seroni.usecase.JobType;
            class Sample {
              JobType<String> ok = JobType.of("orders:billing:export", String.class);
              // BUG: Diagnostic contains: JobType code literal
              JobType<String> noApp = JobType.of("export", String.class);
              // BUG: Diagnostic contains: JobType code literal
              JobType<String> pattern = JobType.of("orders:billing:*", String.class);
              // BUG: Diagnostic contains: JobType code literal
              JobType<String> upperApp = JobType.of("Orders:export", String.class);
            }
            """)
        .doTest();
  }

  @Test
  void auditDataCheckEnforcesFieldClassificationNoAuditDataAndSecretOmission() {
    CompilationTestHelper.newInstance(AuditDataCheck.class, getClass())
        .addSourceLines(
            "io/logres/seroni/config/Secret.java",
            """
            package io.logres.seroni.config;
            public final class Secret { public String reveal() { return "x"; } }
            """)
        .addSourceLines(
            "io/logres/seroni/usecase/AuditData.java",
            """
            package io.logres.seroni.usecase;
            import java.util.Map;
            public interface AuditData { Map<String, Object> auditData(); }
            """)
        .addSourceLines(
            "io/logres/seroni/usecase/NoAuditData.java",
            """
            package io.logres.seroni.usecase;
            public interface NoAuditData {}
            """)
        .addSourceLines(
            "io/logres/seroni/usecase/AuditOmit.java",
            """
            package io.logres.seroni.usecase;
            import java.lang.annotation.ElementType;
            import java.lang.annotation.Retention;
            import java.lang.annotation.RetentionPolicy;
            import java.lang.annotation.Target;
            @Retention(RetentionPolicy.CLASS)
            @Target({ElementType.RECORD_COMPONENT, ElementType.FIELD})
            public @interface AuditOmit {}
            """)
        .addSourceLines(
            "io/logres/seroni/usecase/UseCase.java",
            """
            package io.logres.seroni.usecase;
            public interface UseCase<C, E> {}
            """)
        .addSourceLines(
            "Sample.java",
            """
            import io.logres.seroni.config.Secret;
            import io.logres.seroni.usecase.AuditData;
            import io.logres.seroni.usecase.AuditOmit;
            import io.logres.seroni.usecase.NoAuditData;
            import io.logres.seroni.usecase.UseCase;
            import java.util.Map;

            class Sample {
              record GoodCmd(String customer, @AuditOmit String note, @AuditOmit Secret key)
                  implements AuditData {
                @Override
                public Map<String, Object> auditData() {
                  return Map.of("customer", customer);
                }
              }

              record GoodNoAudit(String id) implements NoAuditData {}

              static final class GoodUseCase implements UseCase<GoodCmd, String> {}
              static final class GoodNoAuditUseCase implements UseCase<GoodNoAudit, String> {}

              record MissingFieldCmd(
                  String customer,
                  // BUG: Diagnostic contains: neither referenced in auditData() nor annotated @AuditOmit
                  long discount)
                  implements AuditData {
                @Override
                public Map<String, Object> auditData() {
                  return Map.of("customer", customer);
                }
              }

              record OmittedButUsedCmd(@AuditOmit String customer) implements AuditData {
                @Override
                // BUG: Diagnostic contains: annotated @AuditOmit but referenced in auditData()
                public Map<String, Object> auditData() {
                  return Map.of("customer", customer);
                }
              }

              record LeakedSecretCmd(
                  String customer,
                  // BUG: Diagnostic contains: must be annotated @AuditOmit
                  Secret token)
                  implements AuditData {
                @Override
                // BUG: Diagnostic contains: must not reference sensitive field 'token'
                public Map<String, Object> auditData() {
                  return Map.of("customer", customer, "token", token.reveal());
                }
              }

              record UnannotatedCmd(String id) {}

              // BUG: Diagnostic contains: neither implements AuditData nor NoAuditData
              static final class BadUseCase implements UseCase<UnannotatedCmd, String> {}

              // BUG: Diagnostic contains: implements both AuditData and NoAuditData
              record ConflictCmd(String id) implements AuditData, NoAuditData {
                @Override
                public Map<String, Object> auditData() {
                  return Map.of("id", id);
                }
              }
            }
            """)
        .doTest();
  }
}
