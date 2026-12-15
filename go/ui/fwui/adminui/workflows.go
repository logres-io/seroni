package adminui

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"

	"seroni.logres.io/go/ui/ds"
	"seroni.logres.io/go/ui/kit"
	"seroni.logres.io/go/ui/look"
	"seroni.logres.io/go/ui/views"
)

const (
	opWorkflowList    = "listAdminWorkflows"
	opWorkflowGet     = "getAdminWorkflow"
	opWorkflowPayload = "getAdminWorkflowPayload"
	opWorkflowRetry   = "retryAdminWorkflow" //nolint:gosec // OpenAPI operation id, not a credential
	opWorkflowWake    = "wakeAdminWorkflow"
	opWorkflowCancel  = "cancelAdminWorkflow"

	wfPayloadDialogID = "admin-wf-payload"
)

type wfWaitView struct {
	Token             string `json:"token"`
	StateName         string `json:"stateName"`
	Waiting           bool   `json:"waiting"`
	TimeoutAt         string `json:"timeoutAt"`
	AssigneeRole      string `json:"assigneeRole"`
	AssigneePrincipal string `json:"assigneePrincipal"`
	Label             string `json:"label"`
	CreatedAt         string `json:"createdAt"`
}

type wfRunView struct {
	ID              string            `json:"id"`
	ClientID        string            `json:"clientId"`
	Workflow        string            `json:"workflow"`
	Version         int32             `json:"version"`
	State           string            `json:"state"`
	CurrentState    string            `json:"currentState"`
	Stage           string            `json:"stage"`
	StartedBy       string            `json:"startedBy"`
	CorrelationID   string            `json:"correlationId"`
	Transitions     int32             `json:"transitions"`
	StateAttempts   int32             `json:"stateAttempts"`
	WakeAt          string            `json:"wakeAt"`
	CreatedAt       string            `json:"createdAt"`
	StartedAt       string            `json:"startedAt"`
	UpdatedAt       string            `json:"updatedAt"`
	FinishedAt      string            `json:"finishedAt"`
	CancelRequested bool              `json:"cancelRequested"`
	CancelReason    string            `json:"cancelReason"`
	Purged          bool              `json:"purged"`
	ErrorCode       string            `json:"errorCode"`
	ErrorStep       string            `json:"errorStep"`
	ErrorMessage    string            `json:"errorMessage"`
	Attributes      map[string]string `json:"attributes"`
	ActiveWaits     []wfWaitView      `json:"activeWaits"`
}

type wfTransitionView struct {
	Seq          int32  `json:"seq"`
	StateName    string `json:"stateName"`
	StateKind    string `json:"stateKind"`
	Outcome      string `json:"outcome"`
	NextState    string `json:"nextState"`
	SignalToken  string `json:"signalToken"`
	Attempts     int32  `json:"attempts"`
	ErrorCode    string `json:"errorCode"`
	ErrorMessage string `json:"errorMessage"`
	ActorID      string `json:"actorId"`
	StartedAt    string `json:"startedAt"`
	FinishedAt   string `json:"finishedAt"`
	DurationMs   int64  `json:"durationMs"`
}

type wfDetailView struct {
	Run         wfRunView          `json:"run"`
	Transitions []wfTransitionView `json:"transitions"`
	Mermaid     string             `json:"mermaid"`
}

type wfPayloadView struct {
	RunID       string `json:"runId"`
	Purged      bool   `json:"purged"`
	Input       any    `json:"input"`
	Data        any    `json:"data"`
	PinnedFlags any    `json:"pinnedFlags"`
	Output      any    `json:"output"`
}

type wfReasonBody struct {
	Reason string `json:"reason"`
}

type wfActions struct {
	CanRetry   bool
	CanCancel  bool
	CanInspect bool
	HasActLink bool
}

func (p *Pages) wfActionsFor(v *viewer) wfActions {
	return wfActions{
		CanRetry:   p.can(v.cx, opWorkflowRetry),
		CanCancel:  p.can(v.cx, opWorkflowCancel),
		CanInspect: p.can(v.cx, opWorkflowPayload),
		HasActLink: p.Serves(Activity),
	}
}

func (p *Pages) workflows(w http.ResponseWriter, r *http.Request, v *viewer) error {
	q := readList(r, v.section.Path, "workflow", "state", "attr", "overdue")
	query := p.operationQuery(q, "workflow", "state", "attr", "overdue")
	res, err := p.call(r, opWorkflowList, nil, query, nil)
	if err != nil {
		return err
	}
	page, f := decode[pageOf[wfRunView]](v.ctx, res)
	var flashes []look.Flash
	if done := r.URL.Query().Get("done"); done != "" {
		if msg := wfDoneMessage(v, done); msg != "" {
			flashes = append(flashes, look.Flash{Kind: kit.FlashSuccess, Summary: msg})
		}
	}
	return p.list(w, r, v, v.t("admin.section.workflows.title"), workflowsPage(q, page, f), views.WithPageFlashes(flashes...))
}

func (p *Pages) workflow(w http.ResponseWriter, r *http.Request, v *viewer) error {
	id := r.PathValue("id")
	res, err := p.call(r, opWorkflowGet, map[string]string{"id": id}, nil, nil)
	if err != nil {
		return err
	}
	d, f := decode[wfDetailView](v.ctx, res)
	act := p.wfActionsFor(v)
	bundle := p.ui.Assets().URL("mermaid.min.js")
	title := id
	if d.Run.Workflow != "" {
		title = d.Run.Workflow + " (" + d.Run.ID + ")"
	}
	return p.record(w, r, v, id, title, f,
		workflowDrawer(d, act, bundle),
		workflowDetailPage(d, act, bundle, nil),
		views.WithScripts("fc-diagram.js"),
	)
}

func (p *Pages) workflowRetry(w http.ResponseWriter, r *http.Request, v *viewer) error {
	if !p.can(v.cx, opWorkflowRetry) {
		return p.refuse(w, r, v.cx)
	}
	id := r.PathValue("id")
	_ = r.ParseForm()
	reason := strings.TrimSpace(r.PostForm.Get("reason"))
	res, err := p.call(r, opWorkflowRetry, map[string]string{"id": id}, nil, wfReasonBody{Reason: reason})
	if err != nil {
		return err
	}
	_, f := decode[wfRunView](v.ctx, res)
	return p.workflowActionDone(w, r, v, id, "retried", f)
}

func (p *Pages) workflowWake(w http.ResponseWriter, r *http.Request, v *viewer) error {
	if !p.can(v.cx, opWorkflowRetry) {
		return p.refuse(w, r, v.cx)
	}
	id := r.PathValue("id")
	res, err := p.call(r, opWorkflowWake, map[string]string{"id": id}, nil, nil)
	if err != nil {
		return err
	}
	_, f := decode[wfRunView](v.ctx, res)
	return p.workflowActionDone(w, r, v, id, "woken", f)
}

func (p *Pages) workflowCancel(w http.ResponseWriter, r *http.Request, v *viewer) error {
	if !p.can(v.cx, opWorkflowCancel) {
		return p.refuse(w, r, v.cx)
	}
	id := r.PathValue("id")
	_ = r.ParseForm()
	reason := strings.TrimSpace(r.PostForm.Get("reason"))
	res, err := p.call(r, opWorkflowCancel, map[string]string{"id": id}, nil, wfReasonBody{Reason: reason})
	if err != nil {
		return err
	}
	_, f := decode[wfRunView](v.ctx, res)
	return p.workflowActionDone(w, r, v, id, "cancelled", f)
}

func (p *Pages) workflowPayload(w http.ResponseWriter, r *http.Request, v *viewer) error {
	if !p.can(v.cx, opWorkflowPayload) {
		return p.refuse(w, r, v.cx)
	}
	id := r.PathValue("id")
	res, err := p.call(r, opWorkflowPayload, map[string]string{"id": id}, nil, nil)
	if err != nil {
		return err
	}
	payload, f := decode[wfPayloadView](v.ctx, res)
	w.Header().Set("Cache-Control", "no-store")
	if ds.IsDatastar(r) {
		return p.ui.Views().Stream(w, r, func(pt *views.Patches) error {
			if f != nil {
				return failurePatch(v, pt, f)
			}
			return pt.Inner("#"+dialogsID, workflowPayloadDialog(payload))
		})
	}
	detRes, err := p.call(r, opWorkflowGet, map[string]string{"id": id}, nil, nil)
	if err != nil {
		return err
	}
	d, df := decode[wfDetailView](v.ctx, detRes)
	if df != nil {
		return p.render(w, r, v, id, nil, failureAlert(df), views.WithStatus(df.Status))
	}
	if f != nil {
		return p.render(w, r, v, id, nil, failureAlert(f), views.WithStatus(f.Status))
	}
	return p.render(w, r, v, id, nil, workflowDetailPage(d, p.wfActionsFor(v), p.ui.Assets().URL("mermaid.min.js"), &payload),
		views.WithScripts("fc-diagram.js"))
}

func (p *Pages) workflowActionDone(w http.ResponseWriter, r *http.Request, v *viewer, id, doneKey string, f *failure) error {
	if ds.IsDatastar(r) {
		return p.ui.Views().Stream(w, r, func(pt *views.Patches) error {
			if f != nil {
				return failurePatch(v, pt, f)
			}
			detRes, err := p.call(r, opWorkflowGet, map[string]string{"id": id}, nil, nil)
			if err == nil {
				if d, df := decode[wfDetailView](v.ctx, detRes); df == nil {
					_ = pt.Inner("#"+drawerID, workflowDrawer(d, p.wfActionsFor(v), p.ui.Assets().URL("mermaid.min.js")))
				}
			}
			return pt.Flash(kit.FlashSuccess, wfDoneMessage(v, doneKey), "")
		})
	}
	if f != nil {
		return p.render(w, r, v, id, nil, failureAlert(f), views.WithStatus(f.Status))
	}
	http.Redirect(w, r, sectionPath(Workflows)+"?done="+url.QueryEscape(doneKey), http.StatusSeeOther)
	return nil
}

func wfDoneMessage(v *viewer, key string) string {
	switch key {
	case "retried":
		return v.t("admin.workflows.done.retried")
	case "woken":
		return v.t("admin.workflows.done.woken")
	case "cancelled":
		return v.t("admin.workflows.done.cancelled")
	}
	return ""
}

func prettyAny(v any) string {
	if v == nil {
		return ""
	}
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return ""
	}
	return string(b)
}
