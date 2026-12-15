// Package workflowadmin registers the standard "workflows" admin section (/admin/workflows) and its
// typed OpenAPI operations under /api/admin/workflows (docs/contracts/workflows.md section 10).
//
// Permissions:
//   - {app}:admin:workflows:view            list & inspect runs, transitions, waits, and Mermaid diagrams
//   - {app}:admin:workflows:inspect-payload reveal input, durable state data, pinned flags, and output (audited, Cache-Control: no-store)
//   - {app}:admin:workflows:retry           retry failed runs and wake stranded runs
//   - {app}:admin:workflows:cancel          cancel active runs with a reason
//   - {app}:admin:workflows:signal          deliver manual signal payloads to waiting runs (only on kinds with AllowOperatorSignal)
package workflowadmin

import (
	"context"
	"encoding/json/jsontext"
	"strings"
	"time"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/validate"
	"seroni.logres.io/go/usecase"
	"seroni.logres.io/go/workflow"
)

// SectionID is the standard admin section id; its UI path is /admin/workflows.
const SectionID = "workflows"

// View returns {app}:admin:workflows:view.
func View(app fw.ApplicationCode) string { return app.String() + ":admin:workflows:view" }

// InspectPayload returns {app}:admin:workflows:inspect-payload.
func InspectPayload(app fw.ApplicationCode) string {
	return app.String() + ":admin:workflows:inspect-payload"
}

// Retry returns {app}:admin:workflows:retry.
func Retry(app fw.ApplicationCode) string { return app.String() + ":admin:workflows:retry" }

// Cancel returns {app}:admin:workflows:cancel.
func Cancel(app fw.ApplicationCode) string { return app.String() + ":admin:workflows:cancel" }

// Signal returns {app}:admin:workflows:signal.
func Signal(app fw.ApplicationCode) string { return app.String() + ":admin:workflows:signal" }

// ReasonBody is the request body for retry and cancel actions.
type ReasonBody struct {
	Reason string `json:"reason"`
}

// SignalBody is the request body for manual operator signal delivery.
type SignalBody struct {
	Token   string         `json:"token"`
	Payload jsontext.Value `json:"payload"`
	Reason  string         `json:"reason"`
}

// DefinitionsResponse wraps registered workflow definitions for listAdminWorkflowDefinitions.
type DefinitionsResponse struct {
	Items []workflow.DefinitionSummary `json:"items"`
}

var (
	qWorkflow = httpfw.Query[string]("workflow").Optional()
	qState    = httpfw.Query[string]("state").Optional()
	qAttr     = httpfw.Query[string]("attr").Optional()
	qOverdue  = httpfw.Query[string]("overdue").Optional()
	qSince    = httpfw.Query[string]("since").Optional()
	qClientID = httpfw.Query[string]("clientId").Optional()
	qAfter    = httpfw.Query[string]("after").Optional()
	qLimit    = httpfw.Query[int32]("limit").Default(25)
	pID       = httpfw.Path[string]("id")

	reasonRules = validate.Of(
		validate.FieldOf(func(b *ReasonBody) *string { return &b.Reason }, validate.MaxLength(500)),
	)
	signalRules = validate.Of(
		validate.FieldOf(func(b *SignalBody) *string { return &b.Token }, validate.NotBlank(), validate.MaxLength(255)),
		validate.FieldOf(func(b *SignalBody) *string { return &b.Reason }, validate.NotBlank(), validate.MaxLength(500)),
	)
)

// Declared holds the declared typed operations of the workflows admin section.
type Declared struct {
	listOp    httpfw.Operation[httpfw.NoBody, workflow.ListPage]
	defsOp    httpfw.Operation[httpfw.NoBody, DefinitionsResponse]
	getOp     httpfw.Operation[httpfw.NoBody, workflow.RunDetail]
	payloadOp httpfw.Operation[httpfw.NoBody, workflow.PayloadView]
	retryOp   httpfw.Operation[ReasonBody, workflow.RunView]
	cancelOp  httpfw.Operation[ReasonBody, workflow.RunView]
	wakeOp    httpfw.Operation[httpfw.NoBody, workflow.RunView]
	signalOp  httpfw.Operation[SignalBody, workflow.RunView]
}

func permOf(text string) fw.Permission {
	p, err := fw.ParsePermission(text)
	if err != nil {
		panic("workflowadmin: " + err.Error())
	}
	return p
}

// Declare declares the "workflows" admin section and its typed operations on web and adm.
func Declare(_ *httpfw.Declared, adm *admin.Declared, app fw.ApplicationCode) *Declared {
	viewPerm := permOf(View(app))
	inspectPerm := permOf(InspectPayload(app))
	retryPerm := permOf(Retry(app))
	cancelPerm := permOf(Cancel(app))
	signalPerm := permOf(Signal(app))

	d := &Declared{
		listOp: httpfw.Get[workflow.ListPage]("/api/admin/workflows").
			ID("listAdminWorkflows").Tag("admin").Permission(viewPerm).
			Query(qWorkflow, qState, qAttr, qOverdue, qSince, qClientID, qAfter, qLimit).Build(),
		defsOp: httpfw.Get[DefinitionsResponse]("/api/admin/workflows/definitions").
			ID("listAdminWorkflowDefinitions").Tag("admin").Permission(viewPerm).Build(),
		getOp: httpfw.Get[workflow.RunDetail]("/api/admin/workflows/{id}").
			ID("getAdminWorkflow").Tag("admin").Permission(viewPerm).Path(pID).
			Error(404, "WORKFLOW_NOT_FOUND", "workflow run not found").Build(),
		payloadOp: httpfw.Get[workflow.PayloadView]("/api/admin/workflows/{id}/payload").
			ID("getAdminWorkflowPayload").Tag("admin").Permission(inspectPerm).Path(pID).
			Error(404, "WORKFLOW_NOT_FOUND", "workflow run not found").Build(),
		retryOp: httpfw.Post[ReasonBody, workflow.RunView]("/api/admin/workflows/{id}/retry", reasonRules).
			ID("retryAdminWorkflow").Tag("admin").Permission(retryPerm).Path(pID).
			Error(404, "WORKFLOW_NOT_FOUND", "workflow run not found").
			Error(409, "WORKFLOW_BUSY", "workflow run is advancing").
			Error(422, "WORKFLOW_NOT_FAILED", "only failed non-purged runs can be retried").Build(),
		cancelOp: httpfw.Post[ReasonBody, workflow.RunView]("/api/admin/workflows/{id}/cancel", reasonRules).
			ID("cancelAdminWorkflow").Tag("admin").Permission(cancelPerm).Path(pID).
			Error(404, "WORKFLOW_NOT_FOUND", "workflow run not found").Build(),
		wakeOp: httpfw.PostNoBody[workflow.RunView]("/api/admin/workflows/{id}/wake").
			ID("wakeAdminWorkflow").Tag("admin").Permission(retryPerm).Path(pID).
			Error(404, "WORKFLOW_NOT_FOUND", "workflow run not found").Build(),
		signalOp: httpfw.Post[SignalBody, workflow.RunView]("/api/admin/workflows/{id}/signal", signalRules).
			ID("signalAdminWorkflow").Tag("admin").Permission(signalPerm).Path(pID).
			Error(404, "WORKFLOW_NOT_FOUND", "workflow run or wait not found").
			Error(422, "WORKFLOW_SIGNAL_NOT_ALLOWED", "manual signal not enabled for this workflow").Build(),
	}

	ops := []httpfw.Described{d.listOp, d.defsOp, d.getOp, d.payloadOp, d.retryOp, d.cancelOp, d.wakeOp, d.signalOp}
	adm.Section(admin.NewSection(SectionID, "Workflows", "/admin/workflows", View(app)).
		WithIcon("i-lucide-git-branch").
		WithDescription("Durable workflow runs, state diagrams, transitions, and operator recovery.").
		Serving(ops...))
	return d
}

func isOperator(cx fw.Context) bool {
	t, ok := cx.Tier()
	return ok && t == fw.TierAnchor
}

func optQuery(p httpfw.Params, q interface {
	Value(httpfw.Params) (string, bool)
},
) string {
	v, ok := q.Value(p)
	if !ok {
		return ""
	}
	return strings.TrimSpace(v)
}

// Build binds the operations of the workflows admin section to wf. Pass the returned *httpfw.Routes
// to httpfw.NewServer.
func (d *Declared) Build(wf *workflow.Workflows) *httpfw.Routes {
	rt := httpfw.NewRoutes("workflow-admin")

	rt.Bind(httpfw.Handle(d.listOp, func(ctx context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (workflow.ListPage, error) {
		ov := optQuery(in.Params, qOverdue)
		f := workflow.ListFilter{
			AllClients: isOperator(cx),
			ClientID:   optQuery(in.Params, qClientID),
			Workflow:   optQuery(in.Params, qWorkflow),
			State:      workflow.RunState(optQuery(in.Params, qState)),
			Overdue:    strings.EqualFold(ov, "true") || ov == "1",
			After:      optQuery(in.Params, qAfter),
			Limit:      int(qLimit.Value(in.Params)),
		}
		if rawAttr := optQuery(in.Params, qAttr); rawAttr != "" {
			if k, v, ok := strings.Cut(rawAttr, "="); ok {
				f.AttrName, f.AttrValue = strings.TrimSpace(k), strings.TrimSpace(v)
			} else {
				f.AttrName = rawAttr
			}
		}
		if rawSince := optQuery(in.Params, qSince); rawSince != "" {
			if t, err := time.Parse(time.RFC3339, rawSince); err == nil {
				f.Since = &t
			}
		}
		return wf.List(ctx, cx, f)
	}))

	rt.Bind(httpfw.Handle(d.defsOp, func(_ context.Context, _ fw.Context, _ httpfw.In[httpfw.NoBody]) (DefinitionsResponse, error) {
		return DefinitionsResponse{Items: wf.Definitions()}, nil
	}))

	rt.Bind(httpfw.Handle(d.getOp, func(ctx context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (workflow.RunDetail, error) {
		detail, ok, err := wf.Detail(ctx, cx, pID.Value(in.Params), isOperator(cx))
		if err != nil {
			return workflow.RunDetail{}, err
		}
		if !ok {
			return workflow.RunDetail{}, httpfw.NotFound("Workflow run not found.")
		}
		return detail, nil
	}))

	rt.Bind(httpfw.Handle(d.payloadOp, func(ctx context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (workflow.PayloadView, error) {
		payload, ok, err := wf.Payload(ctx, cx, pID.Value(in.Params), isOperator(cx))
		if err != nil {
			return workflow.PayloadView{}, err
		}
		if !ok {
			return workflow.PayloadView{}, httpfw.NotFound("Workflow run not found.")
		}
		in.ResponseHeader.Set("Cache-Control", "no-store")
		return payload, nil
	}))

	rt.Bind(httpfw.Handle(d.retryOp, func(ctx context.Context, cx fw.Context, in httpfw.In[ReasonBody]) (workflow.RunView, error) {
		return wf.OperatorRetry(ctx, cx, pID.Value(in.Params), in.Body.Reason, isOperator(cx))
	}))

	rt.Bind(httpfw.Handle(d.cancelOp, func(ctx context.Context, cx fw.Context, in httpfw.In[ReasonBody]) (workflow.RunView, error) {
		return wf.OperatorCancel(ctx, cx, pID.Value(in.Params), in.Body.Reason, isOperator(cx))
	}))

	rt.Bind(httpfw.Handle(d.wakeOp, func(ctx context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (workflow.RunView, error) {
		return wf.OperatorWake(ctx, cx, pID.Value(in.Params), isOperator(cx))
	}))

	rt.Bind(httpfw.Handle(d.signalOp, func(ctx context.Context, cx fw.Context, in httpfw.In[SignalBody]) (workflow.RunView, error) {
		payload := in.Body.Payload
		if len(payload) == 0 {
			payload = jsontext.Value(`{}`)
		}
		if !payload.IsValid() {
			return workflow.RunView{}, usecase.Validation(usecase.MustErrorCode("INVALID_PAYLOAD"), "Signal payload must be valid JSON.")
		}
		return wf.OperatorSignal(ctx, cx, pID.Value(in.Params), in.Body.Token, payload, in.Body.Reason, isOperator(cx))
	}))

	return rt
}
