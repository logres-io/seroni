package fwui

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"

	"github.com/a-h/templ"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/push"
	"seroni.logres.io/go/ui/kit"
	"seroni.logres.io/go/ui/views"
	"seroni.logres.io/go/workflow"
)

// DefaultWorkflowPrefix is the path prefix for the business workflow progress live route.
const DefaultWorkflowPrefix = "/ui"

// Workflows renders a durable workflow's business-facing milestone stepper ([kit.WorkflowProgress])
// and keeps it live while the run is active, in one of the two ways of [LongRuns]: with
// [WorkflowPush] and a push gateway, a push listener whose event fetches one render from the
// refresh route; otherwise its Datastar SSE stream, refreshed at [Live]'s poll interval.
type Workflows struct {
	mod    *Module
	wf     *workflow.Workflows
	pushes *push.Pushes
	prefix string
	title  func(ctx context.Context, kind string) string
	live   []LiveOption
	push   *PushListeners
	routes *httpfw.Routes
}

// WorkflowOption configures [NewWorkflows].
type WorkflowOption func(*Workflows)

// WorkflowPrefix sets the route prefix (default "/ui"): GET {prefix}/workflows/{id}/live and GET
// {prefix}/workflows/{id}/refresh.
func WorkflowPrefix(prefix string) WorkflowOption { return func(w *Workflows) { w.prefix = prefix } }

// WorkflowTitle names a workflow run for end users by kind.
func WorkflowTitle(fn func(ctx context.Context, kind string) string) WorkflowOption {
	return func(w *Workflows) { w.title = fn }
}

// WorkflowLive passes [LiveOption]s to the SSE bridge.
func WorkflowLive(opts ...LiveOption) WorkflowOption {
	return func(w *Workflows) { w.live = append(w.live, opts...) }
}

// WorkflowPush puts the component in gateway mode when listeners' module has a push gateway and
// the run's view names a topic, as [LongRunPush] does for a long run.
func WorkflowPush(listeners *PushListeners) WorkflowOption {
	return func(w *Workflows) { w.push = listeners }
}

// NewWorkflows builds the business workflow progress component over wf and pushes.
func NewWorkflows(mod *Module, wf *workflow.Workflows, pushes *push.Pushes, opts ...WorkflowOption) (*Workflows, error) {
	if mod == nil || wf == nil {
		return nil, errors.New("fwui: NewWorkflows needs the UI module and the workflow module")
	}
	w := &Workflows{mod: mod, wf: wf, pushes: pushes, prefix: DefaultWorkflowPrefix}
	for _, o := range opts {
		o(w)
	}
	if !longRunPrefix.MatchString(w.prefix) {
		return nil, fmt.Errorf("fwui: workflow prefix %q is not literal path segments", w.prefix)
	}
	rt := httpfw.NewRoutes(ModuleID + "-workflows")
	rt.HandleContext("GET "+w.prefix+"/workflows/{id}/live", w.serveLive)
	rt.HandleContext("GET "+w.prefix+"/workflows/{id}/refresh", w.serveRefresh)
	w.routes = rt
	return w, nil
}

// Routes returns the route table: the live stream and the one render.
func (w *Workflows) Routes() *httpfw.Routes { return w.routes }

// WorkflowElementID returns the DOM id patched by the live stream.
func WorkflowElementID(runID string) string { return "workflow-" + runID }

// Show reads runID as cx and renders its [kit.WorkflowProgress] component.
func (w *Workflows) Show(ctx context.Context, cx fw.Context, runID string) (templ.Component, error) {
	v, ok, err := w.wf.View(ctx, cx, runID)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, httpfw.NotFound("Workflow run not found.")
	}
	return w.Component(v), nil
}

// Component renders a [workflow.RunView] already in hand.
func (w *Workflows) Component(v workflow.RunView) templ.Component {
	return templ.ComponentFunc(func(ctx context.Context, out io.Writer) error {
		return kit.WorkflowProgress(w.Props(ctx, v)).Render(ctx, out)
	})
}

// Props maps a workflow RunView into [kit.WorkflowProgressProps].
func (w *Workflows) Props(ctx context.Context, v workflow.RunView) kit.WorkflowProgressProps {
	p := kit.WorkflowProgressProps{
		ID:           WorkflowElementID(v.ID),
		State:        kit.WorkflowState(v.State),
		ErrorMessage: v.ErrorMessage,
	}
	if gateway, ticket, loopback, ok := w.push.gatewayMode(); ok && v.Topic != "" {
		p.Gateway, p.Topic, p.TicketURL, p.Refresh = gateway, v.Topic, ticket, w.prefix+"/workflows/"+v.ID+"/refresh"
		p.AllowLoopback = loopback
	} else {
		p.Live = w.prefix + "/workflows/" + v.ID + "/live"
	}
	if w.title != nil {
		p.Title = w.title(ctx, v.Workflow)
	}
	for _, aw := range v.ActiveWaits {
		if aw.Waiting && aw.Label != "" {
			p.WaitLabel = aw.Label
			break
		}
	}
	if len(v.Stages) > 0 {
		currentIdx := -1
		for i, st := range v.Stages {
			if st.Key == v.Stage {
				currentIdx = i
				break
			}
		}
		p.Stages = make([]kit.WorkflowStageProps, len(v.Stages))
		for i, st := range v.Stages {
			status := "pending"
			switch {
			case v.State == workflow.StateCompleted:
				status = "done"
			case currentIdx >= 0 && i < currentIdx:
				status = "done"
			case currentIdx >= 0 && i == currentIdx:
				if v.State == workflow.StateFailed {
					status = "failed"
				} else {
					status = "current"
				}
			}
			p.Stages[i] = kit.WorkflowStageProps{Key: st.Key, Label: st.Label, Status: status}
		}
	}
	return p
}

// serveRefresh answers one render of the component and ends: what a push listener's event fetches
// in gateway mode.
func (w *Workflows) serveRefresh(rw http.ResponseWriter, r *http.Request, cx fw.Context) error {
	v, ok, err := w.wf.View(r.Context(), cx, r.PathValue("id"))
	if err != nil {
		return err
	}
	if !ok {
		return httpfw.NotFound("Workflow run not found.")
	}
	return w.mod.Views().Stream(rw, r, func(pt *views.Patches) error { return pt.Outer(w.Component(v)) })
}

var errWorkflowEnded = errors.New("fwui: workflow run has ended")

func (w *Workflows) serveLive(rw http.ResponseWriter, r *http.Request, cx fw.Context) error {
	id := r.PathValue("id")
	v, ok, err := w.wf.View(r.Context(), cx, id)
	if err != nil {
		return err
	}
	if !ok {
		return httpfw.NotFound("Workflow run not found.")
	}
	if v.State.Terminal() {
		rw.WriteHeader(http.StatusNoContent)
		return nil
	}
	pushes := w.pushes
	if v.Topic == "" {
		pushes = nil
	}
	err = Live(rw, r, w.mod.Views(), pushes, cx, []string{v.Topic}, func(ctx context.Context, pt *views.Patches) error {
		cur, found, err := w.wf.View(ctx, cx, id)
		if err != nil || !found {
			return errWorkflowEnded
		}
		if err := pt.Outer(w.Component(cur)); err != nil {
			return err
		}
		if cur.State.Terminal() {
			return errWorkflowEnded
		}
		return nil
	}, w.live...)
	if errors.Is(err, errWorkflowEnded) {
		return nil
	}
	return err
}
