package fwui

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"

	"github.com/a-h/templ"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/longrun"
	"seroni.logres.io/go/push"
	"seroni.logres.io/go/ui/kit"
	"seroni.logres.io/go/ui/views"
)

// DefaultLongRunPrefix is the path the long-run component's routes hang off unless [LongRunPrefix]
// says otherwise.
const DefaultLongRunPrefix = "/ui"

// LongRuns is the progress component of a long-running operation on a server-rendered page
// (long-running-operations contract section 18): it renders a run's view as the kit's
// [kit.LongRun], and serves the stream that patches it while the run is active and the button
// that asks for it to stop. Build it with [NewLongRuns] and pass [LongRuns.Routes] among the
// server's route tables.
//
//	lr, err := fwui.NewLongRuns(ui, runs, pushes, fwui.LongRunTitle(func(ctx context.Context, kind string) string {
//		return i18n.T(ctx, "orders.export.title")
//	}))
//	...
//	panel, err := lr.Show(ctx, cx, id) // in a page handler: the run under the read rule
//
// Every route requires a Context and reads the run as the caller (longrun's read rule, 404 for a
// run the caller may not read); the cancel route applies the cancel rule.
//
// The component stays live in one of two ways (long-run.md, "Two ways to stay live"). With
// [LongRunPush] and a push gateway ([WithPushGateway]) it is gateway mode: the component holds a
// push listener, the browser listens at the gateway, and each push fetches one render from the
// refresh route. Otherwise it is stream mode: the stream renders the run again at [Live]'s poll
// interval ([WithFallbackPoll]). A service does not host push streams (push contract section 18)
// in either.
type LongRuns struct {
	mod    *Module
	runs   *longrun.Runs
	pushes *push.Pushes
	prefix string
	title  func(ctx context.Context, kind string) string
	live   []LiveOption
	push   *PushListeners
	routes *httpfw.Routes
}

// LongRunOption changes how [NewLongRuns] builds the component.
type LongRunOption func(*LongRuns)

// LongRunPrefix sets the path the routes hang off (default "/ui"): GET
// {prefix}/long-runs/{id}/live, GET {prefix}/long-runs/{id}/refresh and POST
// {prefix}/long-runs/{id}/cancel. It is literal segments.
func LongRunPrefix(prefix string) LongRunOption { return func(l *LongRuns) { l.prefix = prefix } }

// LongRunTitle names a run for the reader by its kind ("Orders export"), with the render's context
// (its locale). Without it, or when it answers "", the kit's catalog says "Background work".
func LongRunTitle(fn func(ctx context.Context, kind string) string) LongRunOption {
	return func(l *LongRuns) { l.title = fn }
}

// LongRunLive passes options to [Live] for the stream: the debounce, and the fallback interval used
// when the view names no topic.
func LongRunLive(opts ...LiveOption) LongRunOption {
	return func(l *LongRuns) { l.live = append(l.live, opts...) }
}

// LongRunPush puts the component in gateway mode when listeners' module has a push gateway and
// the run's view names a topic: the page then shows a change the moment its push arrives. Without
// a gateway, and for a run without a topic, the component keeps its stream. The reader's ticket is
// minted under the declared push rules, so declare the runs' topics with the push module
// (longrun.OwnTopicPattern, longrun.AnyTopicPattern): a reader no rule allows gets the element's
// 15 second fallback.
func LongRunPush(listeners *PushListeners) LongRunOption {
	return func(l *LongRuns) { l.push = listeners }
}

var longRunPrefix = regexp.MustCompile(`^(/[A-Za-z0-9_-]+)*$`)

// NewLongRuns builds the component over the long-run module. pushes is the push module that the
// long-run module was built with (longrun.WithPushes), handed to [Live]; the stream is refreshed
// by [Live]'s poll whether it is nil or not.
func NewLongRuns(mod *Module, runs *longrun.Runs, pushes *push.Pushes, opts ...LongRunOption) (*LongRuns, error) {
	if mod == nil || runs == nil {
		return nil, errors.New("fwui: NewLongRuns needs the UI module and the long-run module")
	}
	l := &LongRuns{mod: mod, runs: runs, pushes: pushes, prefix: DefaultLongRunPrefix}
	for _, o := range opts {
		o(l)
	}
	if !longRunPrefix.MatchString(l.prefix) {
		return nil, fmt.Errorf("fwui: long-run prefix %q is not literal path segments", l.prefix)
	}
	rt := httpfw.NewRoutes(ModuleID)
	rt.HandleContext("GET "+l.prefix+"/long-runs/{id}/live", l.serveLive)
	rt.HandleContext("GET "+l.prefix+"/long-runs/{id}/refresh", l.serveRefresh)
	rt.HandleContext("POST "+l.prefix+"/long-runs/{id}/cancel", l.serveCancel)
	l.routes = rt
	return l, nil
}

// Routes is the component's route table: the stream, the one render and the cancel. Pass it among the tables of
// httpfw.NewServer.
func (l *LongRuns) Routes() *httpfw.Routes { return l.routes }

// Show reads run id as cx and renders it: the component a page puts where the run is shown. A run
// cx may not read is a 404 (an *httpfw.Error), as from the read route.
func (l *LongRuns) Show(ctx context.Context, cx fw.Context, id string) (templ.Component, error) {
	v, err := l.runs.View(ctx, cx, id)
	if err != nil {
		return nil, err
	}
	return l.Component(v), nil
}

// Component renders a view in hand (the one a start answered, or one just read). The view must
// have been answered to the reader of the page: its canCancel decides the button.
func (l *LongRuns) Component(v longrun.RunView) templ.Component {
	return templ.ComponentFunc(func(ctx context.Context, w io.Writer) error {
		return kit.LongRun(l.Props(ctx, v)).Render(ctx, w)
	})
}

// Props maps a view to the kit's props (long-run.md): the view's fields, the title from
// [LongRunTitle], and the paths of the routes. The cancel path is given only when the view's
// CanCancel is true; the result link is the view's, the result route, never a signed URL. In
// gateway mode ([LongRunPush]) the props name the gateway, the run's topic, the ticket route and
// the refresh route in place of the stream.
func (l *LongRuns) Props(ctx context.Context, v longrun.RunView) kit.LongRunProps {
	p := kit.LongRunProps{
		ID:              ElementID(v.ID),
		State:           kit.LongRunState(v.State),
		Done:            v.Progress.Done,
		Total:           v.Progress.Total,
		Retrying:        v.NextAttemptAt != nil,
		CancelRequested: v.CancelRequested,
	}
	if gateway, ticket, loopback, ok := l.push.gatewayMode(); ok && v.Topic != "" {
		p.Gateway, p.Topic, p.TicketURL, p.Refresh = gateway, v.Topic, ticket, l.path(v.ID, "refresh")
		p.AllowLoopback = loopback
	} else {
		p.Live = l.path(v.ID, "live")
	}
	if l.title != nil {
		p.Title = l.title(ctx, v.Kind)
	}
	if v.CanCancel {
		p.CancelAction = l.path(v.ID, "cancel")
	}
	if v.Error != nil {
		p.ErrorMessage = v.Error.Message
	}
	if v.ResultObject != nil {
		p.ResultHref, p.ResultName = v.ResultObject.Href, v.ResultObject.FileName
	}
	return p
}

// ElementID is the id of the element the component of run id renders, which its patches replace.
func ElementID(run string) string { return "long-run-" + run }

func (l *LongRuns) path(run, action string) string {
	return l.prefix + "/long-runs/" + run + "/" + action
}

// errRunEnded ends the stream after a final state was rendered.
var errRunEnded = errors.New("fwui: the run has ended")

func (l *LongRuns) serveLive(w http.ResponseWriter, r *http.Request, cx fw.Context) error {
	id := r.PathValue("id")
	v, err := l.runs.View(r.Context(), cx, id)
	if err != nil {
		return err
	}
	if v.State.Terminal() {
		// nothing will change: 204 also ends the browser's retries (retry: 'always')
		w.WriteHeader(http.StatusNoContent)
		return nil
	}
	pushes := l.pushes
	if v.Topic == "" {
		pushes = nil
	}
	err = Live(w, r, l.mod.Views(), pushes, cx, []string{v.Topic}, func(ctx context.Context, p *views.Patches) error {
		now, err := l.runs.View(ctx, cx, id)
		if err != nil {
			return err
		}
		if err := p.Outer(l.Component(now)); err != nil {
			return err
		}
		if now.State.Terminal() {
			return errRunEnded
		}
		return nil
	}, l.live...)
	if errors.Is(err, errRunEnded) {
		return nil
	}
	return err
}

// serveRefresh answers one render of the component and ends: what a push listener's event fetches
// in gateway mode. A final state is rendered like any other; its render holds no listener, so the
// browser stops listening.
func (l *LongRuns) serveRefresh(w http.ResponseWriter, r *http.Request, cx fw.Context) error {
	v, err := l.runs.View(r.Context(), cx, r.PathValue("id"))
	if err != nil {
		return err
	}
	return l.mod.Views().Stream(w, r, func(p *views.Patches) error { return p.Outer(l.Component(v)) })
}

func (l *LongRuns) serveCancel(w http.ResponseWriter, r *http.Request, cx fw.Context) error {
	v, err := l.runs.Cancel(r.Context(), cx, r.PathValue("id"))
	if err != nil {
		if _, answered := l.mod.Fail(w, r, err); answered {
			return nil
		}
		return err
	}
	return l.mod.Views().Stream(w, r, func(p *views.Patches) error { return p.Outer(l.Component(v)) })
}
