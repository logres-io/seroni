package io.logres.seroni.workflow;

import io.logres.seroni.admin.Admin;
import io.logres.seroni.admin.AdminSection;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.core.App;
import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.NoBody;
import io.logres.seroni.http.Operation;
import io.logres.seroni.http.Outcome;
import io.logres.seroni.http.PathParam;
import io.logres.seroni.http.QueryParam;
import io.logres.seroni.http.Routes;
import io.logres.seroni.validate.Rules;
import io.logres.seroni.validate.Validator;
import java.sql.SQLException;
import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * Standard admin section {@code workflows} under {@code /api/admin/workflows} with granular RBAC
 * ({@code view}, {@code inspect-payload}, {@code retry}, {@code cancel}, {@code signal}) and {@code
 * Cache-Control: no-store} on payload reveal.
 */
public final class WorkflowAdmin {

  public static final String ID = "admin-workflows";
  public static final String SECTION_ID = "workflows";

  private WorkflowAdmin() {}

  public static String view(ApplicationCode app) {
    return app.value() + ":admin:workflows:view";
  }

  public static String inspectPayload(ApplicationCode app) {
    return app.value() + ":admin:workflows:inspect-payload";
  }

  public static String retry(ApplicationCode app) {
    return app.value() + ":admin:workflows:retry";
  }

  public static String cancel(ApplicationCode app) {
    return app.value() + ":admin:workflows:cancel";
  }

  public static String signal(ApplicationCode app) {
    return app.value() + ":admin:workflows:signal";
  }

  /** Request body for audited operator actions (retry, wake, cancel). */
  public record ReasonBody(String reason) {}

  /** Response wrapper for workflow definitions list. */
  public record DefinitionsResponse(List<WorkflowViews.DefinitionSummary> definitions) {}

  private static final PathParam<String> RUN_ID = PathParam.string("id");
  private static final QueryParam<@Nullable String> Q_WORKFLOW =
      QueryParam.string("workflow").optional();
  private static final QueryParam<@Nullable RunState> Q_STATE =
      QueryParam.enumOf("state", RunState.class).optional();
  private static final QueryParam<@Nullable String> Q_ATTR = QueryParam.string("attr").optional();
  private static final QueryParam<Boolean> Q_OVERDUE =
      QueryParam.bool("overdue").defaultValue(false);
  private static final QueryParam<Integer> Q_LIMIT = QueryParam.integer("limit").defaultValue(20);
  private static final QueryParam<@Nullable String> Q_AFTER =
      QueryParam.string("after").optional();

  private static final Validator<ReasonBody> REASON_VALIDATOR =
      Validator.of(ReasonBody.class)
          .field("reason", ReasonBody::reason, Rules.notBlank(), Rules.maxLength(500));

  /** Declared admin operations returned by {@link #declare}. */
  public static final class Declared {
    private final Operation<NoBody, WorkflowViews.RunPage> listOp;
    private final Operation<NoBody, DefinitionsResponse> defsOp;
    private final Operation<NoBody, WorkflowViews.RunDetail> getOp;
    private final Operation<NoBody, WorkflowViews.PayloadView> payloadOp;
    private final Operation<ReasonBody, WorkflowViews.RunView> retryOp;
    private final Operation<ReasonBody, WorkflowViews.RunView> wakeOp;
    private final Operation<ReasonBody, WorkflowViews.RunView> cancelOp;

    private Declared(ApplicationCode app) {
      String v = view(app);
      this.listOp =
          Operation.get("/api/admin/workflows", WorkflowViews.RunPage.class)
              .id("listAdminWorkflows")
              .summary("List workflow runs")
              .tag("admin-workflows")
              .permission(v)
              .query(Q_WORKFLOW, Q_STATE, Q_ATTR, Q_OVERDUE, Q_LIMIT, Q_AFTER)
              .build();
      this.defsOp =
          Operation.get("/api/admin/workflows/definitions", DefinitionsResponse.class)
              .id("listAdminWorkflowDefinitions")
              .summary("List registered workflow definitions and Mermaid diagrams")
              .tag("admin-workflows")
              .permission(v)
              .build();
      this.getOp =
          Operation.get("/api/admin/workflows/{id}", WorkflowViews.RunDetail.class)
              .id("getAdminWorkflow")
              .summary("Inspect a workflow run, its transitions, and Mermaid state")
              .tag("admin-workflows")
              .permission(v)
              .path(RUN_ID)
              .error(404, "NOT_FOUND", "Workflow run not found")
              .build();
      this.payloadOp =
          Operation.post("/api/admin/workflows/{id}/payload", WorkflowViews.PayloadView.class)
              .id("getAdminWorkflowPayload")
              .summary("Reveal raw input, data, output, and pinned flags for a workflow run")
              .tag("admin-workflows")
              .permission(inspectPayload(app))
              .path(RUN_ID)
              .error(404, "NOT_FOUND", "Workflow run not found")
              .build();
      this.retryOp =
          Operation.post("/api/admin/workflows/{id}/retry", REASON_VALIDATOR, WorkflowViews.RunView.class)
              .id("retryAdminWorkflow")
              .summary("Retry a failed workflow run from its failed state")
              .tag("admin-workflows")
              .permission(retry(app))
              .path(RUN_ID)
              .error(404, "NOT_FOUND", "Workflow run not found")
              .error(409, "CONFLICT", "Run is not in FAILED state")
              .build();
      this.wakeOp =
          Operation.post("/api/admin/workflows/{id}/wake", REASON_VALIDATOR, WorkflowViews.RunView.class)
              .id("wakeAdminWorkflow")
              .summary("Wake a sleeping or retrying workflow run immediately")
              .tag("admin-workflows")
              .permission(retry(app))
              .path(RUN_ID)
              .error(404, "NOT_FOUND", "Workflow run not found")
              .error(409, "CONFLICT", "Run is not sleeping or retrying")
              .build();
      this.cancelOp =
          Operation.post("/api/admin/workflows/{id}/cancel", REASON_VALIDATOR, WorkflowViews.RunView.class)
              .id("cancelAdminWorkflow")
              .summary("Cancel an active workflow run")
              .tag("admin-workflows")
              .permission(cancel(app))
              .path(RUN_ID)
              .error(404, "NOT_FOUND", "Workflow run not found")
              .build();
    }

    /** Binds all workflow admin handlers onto {@code routes}. */
    public void mount(Routes routes, Workflows wf) {
      routes.bind(
          listOp,
          req -> {
            String attr = req.query(Q_ATTR);
            String attrKey = null;
            String attrVal = null;
            if (attr != null && !attr.isBlank()) {
              int eq = attr.indexOf('=');
              if (eq > 0) {
                attrKey = attr.substring(0, eq);
                attrVal = attr.substring(eq + 1);
              } else {
                attrKey = attr;
              }
            }
            WorkflowViews.ListFilter f =
                new WorkflowViews.ListFilter(
                    req.query(Q_WORKFLOW),
                    req.query(Q_STATE),
                    attrKey,
                    attrVal,
                    req.query(Q_OVERDUE),
                    req.query(Q_LIMIT),
                    req.query(Q_AFTER));
            try {
              return Outcome.ok(wf.list(req.context(), f, req.context().isPlatformOperator()));
            } catch (SQLException e) {
              throw new RuntimeException(e);
            }
          });
      routes.bind(defsOp, req -> Outcome.ok(new DefinitionsResponse(wf.definitions())));
      routes.bind(
          getOp,
          req -> {
            try {
              return wf.detail(req.context(), req.path(RUN_ID), req.context().isPlatformOperator())
                  .<Outcome<WorkflowViews.RunDetail>>map(Outcome::ok)
                  .orElseThrow(() -> new HttpException(404, "NOT_FOUND", "Workflow run not found."));
            } catch (SQLException e) {
              throw new RuntimeException(e);
            }
          });
      routes.bind(
          payloadOp,
          req -> {
            try {
              WorkflowViews.PayloadView pv =
                  wf.payload(req.context(), req.path(RUN_ID), req.context().isPlatformOperator())
                      .orElseThrow(
                          () -> new HttpException(404, "NOT_FOUND", "Workflow run not found."));
              return Outcome.ok(pv).header("Cache-Control", "no-store");
            } catch (SQLException e) {
              throw new RuntimeException(e);
            }
          });
      routes.bind(
          retryOp,
          req -> {
            try {
              return wf.operatorRetry(
                      req.context(),
                      req.path(RUN_ID),
                      req.body().reason(),
                      req.context().isPlatformOperator())
                  .<Outcome<WorkflowViews.RunView>>map(Outcome::ok)
                  .orElseThrow(() -> new HttpException(404, "NOT_FOUND", "Workflow run not found."));
            } catch (IllegalStateException e) {
              throw new HttpException(409, "CONFLICT", String.valueOf(e.getMessage()));
            } catch (SQLException e) {
              throw new RuntimeException(e);
            }
          });
      routes.bind(
          wakeOp,
          req -> {
            try {
              return wf.operatorWake(
                      req.context(),
                      req.path(RUN_ID),
                      req.body().reason(),
                      req.context().isPlatformOperator())
                  .<Outcome<WorkflowViews.RunView>>map(Outcome::ok)
                  .orElseThrow(() -> new HttpException(404, "NOT_FOUND", "Workflow run not found."));
            } catch (IllegalStateException e) {
              throw new HttpException(409, "CONFLICT", String.valueOf(e.getMessage()));
            } catch (SQLException e) {
              throw new RuntimeException(e);
            }
          });
      routes.bind(
          cancelOp,
          req -> {
            try {
              return wf.operatorCancel(
                      req.context(),
                      req.path(RUN_ID),
                      req.body().reason(),
                      req.context().isPlatformOperator())
                  .<Outcome<WorkflowViews.RunView>>map(Outcome::ok)
                  .orElseThrow(() -> new HttpException(404, "NOT_FOUND", "Workflow run not found."));
            } catch (SQLException e) {
              throw new RuntimeException(e);
            }
          });
    }
  }

  /** Declares the {@code workflows} admin section and its OpenAPI operations on {@code app}. */
  public static Declared declare(App app, ApplicationCode appCode) {
    Declared d = new Declared(appCode);
    AdminSection section =
        AdminSection.of(SECTION_ID, "Workflows", "/admin/workflows", view(appCode))
            .icon("i-lucide-git-branch")
            .description(
                "Durable state-machine workflow runs, diagrams, transitions, and operator controls.")
            .serving(d.listOp, d.defsOp, d.getOp, d.payloadOp, d.retryOp, d.wakeOp, d.cancelOp);
    Admin.section(app.module(ID), section);
    return d;
  }
}
