package io.logres.seroni.flowcatalyst;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.App;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.partitions.Partitions;
import io.logres.seroni.partitions.Retention;
import io.logres.seroni.workflow.RunState;
import io.logres.seroni.workflow.StateOptions;
import io.logres.seroni.workflow.Transition;
import io.logres.seroni.workflow.WorkflowKind;
import io.logres.seroni.workflow.WorkflowOptions;
import io.logres.seroni.workflow.WorkflowSink;
import io.logres.seroni.workflow.WorkflowSpec;
import io.logres.seroni.workflow.Workflows;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class WorkflowReceiverTest {

  @Test
  void processDefinitionsContainDeterministicMermaidDiagrams(@TempDir Path dir) throws Exception {
    PostgresFixture pg = PostgresFixture.start();
    pg.createDatabase("wf_recv_1");
    InstantSource clock = InstantSource.fixed(Instant.parse("2026-12-11T10:00:00Z"));
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          default: main
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(pg.jdbcUrl("wf_recv_1"), pg.username(), pg.password()));

    App app =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .instantSource(clock)
                .environment(java.util.Map.of("APP_ENV", "test", "WORKFLOW_REPAIR_INTERVAL", "0s"))
                .shutdownHook(false)
                .build());
    Databases.declare(app);
    Partitions.declare(app);
    Workflows.Declared wfDecl = Workflows.declare(app);
    WorkflowReceiver.declare(app);

    WorkflowKind<String, String, String> kind =
        WorkflowKind.builder("quote-approval", String.class, String.class, String.class)
            .initialState("review")
            .description("Customer quote sign-off")
            .build();
    WorkflowSpec<String, String, String> spec =
        WorkflowSpec.define(kind, s -> s)
            .txState(
                "review",
                ctx -> Transition.complete("approved:" + ctx.data(), ctx.data()),
                StateOptions.builder().label("Review quote").terminal().build());

    try (Running<Workflows> running =
        app.start(
            boot -> {
              Databases dbs = Databases.build(boot);
              Database db = dbs.defaultInstance();
              Partitions.Builder pb = Partitions.builder(boot, dbs);
              for (var tbl : Workflows.tables(Retention.dropAfter(Duration.ofDays(90)))) {
                pb.table(tbl);
              }
              Partitions parts = pb.build();
              Workflows wf = Workflows.builder(boot, wfDecl, db, parts).build();
              wf.register(spec);
              wf.deliverTo("orders", URI.create("https://orders.example.com/fc/dispatch/workflows"));
              return wf;
            })) {
      List<Definition.Process> procs =
          WorkflowReceiver.processDefinitions("orders", running.services());
      assertThat(procs).hasSize(1);
      Definition.Process p = procs.getFirst();
      assertThat(p.code()).isEqualTo("orders:workflow:quote-approval");
      assertThat(p.diagramType()).isEqualTo("mermaid");
      assertThat(p.body())
          .contains("stateDiagram-v2")
          .contains("[*] --> review")
          .contains("state \"Review quote\" as review")
          .contains("review --> [*]");
      assertThat(running.services().view(Context.ofService(new ClientId("acme"), new PrincipalId("svc")), "wfr_missing"))
          .isEmpty();
      assertThat(RunState.COMPLETED.isTerminal()).isTrue();
      assertThat(WorkflowOptions.StartOptions.create()).isNotNull();
      assertThat(WorkflowSink.direct((c, j) -> {}, (c, e) -> {})).isNotNull();
    }
  }
}
