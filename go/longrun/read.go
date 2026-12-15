package longrun

import (
	"context"
	"encoding/json/jsontext"
	"errors"
	"fmt"
	"net/http"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/objectstore"
)

// RunView is a run as the routes answer it (contract section 12.1). It never carries the
// parameters or the checkpoint.
type RunView struct {
	ID              string     `json:"id"`
	Kind            string     `json:"kind"`
	State           State      `json:"state"`
	CreatedAt       time.Time  `json:"createdAt"`
	StartedAt       *time.Time `json:"startedAt,omitzero"`
	UpdatedAt       time.Time  `json:"updatedAt"`
	FinishedAt      *time.Time `json:"finishedAt,omitzero"`
	CancelRequested bool       `json:"cancelRequested"`
	// CanCancel says whether the reader may ask for the run to be stopped now: it is QUEUED or
	// RUNNING, carries no cancel mark, and the reader started it or holds the [CancelAll]
	// permission. A view is answered to one reader, so this is that reader's.
	CanCancel bool `json:"canCancel"`
	// Steps is how many steps have committed.
	Steps int32 `json:"steps"`
	// StepFailures and NextAttemptAt are present while a failed step waits to be tried again.
	StepFailures  int32       `json:"stepFailures,omitzero"`
	NextAttemptAt *time.Time  `json:"nextAttemptAt,omitzero"`
	Progress      RunProgress `json:"progress"`
	// Result is the small result of a run that succeeded.
	Result jsontext.Value `json:"result,omitzero"`
	// ResultObject is the large result of a run that succeeded, when it has one.
	ResultObject *RunObject `json:"resultObject,omitzero"`
	// Error says why a run failed.
	Error *RunError `json:"error,omitzero"`
	// Topic is the push topic of the run's changes; absent when no push is written for it.
	Topic string `json:"topic,omitzero"`
}

// RunProgress is how far a run is: Total is 0 when the whole is unknown.
type RunProgress struct {
	Done   int64          `json:"done"`
	Total  int64          `json:"total"`
	Detail jsontext.Value `json:"detail,omitzero"`
}

// RunObject is the large result of a run as a reader sees it: never its store or its key. Href is
// the path of the result route; absent when the module was not given the object stores.
type RunObject struct {
	ContentType string `json:"contentType,omitzero"`
	FileName    string `json:"fileName,omitzero"`
	Bytes       int64  `json:"bytes"`
	Href        string `json:"href,omitzero"`
}

// RunError says why a run failed: a code and a message written for the reader.
type RunError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// RunPage is a page of a list of runs, newest first. NextCursor is the `after` of the next page;
// absent on the last one.
type RunPage struct {
	Items      []RunView `json:"items"`
	NextCursor *string   `json:"nextCursor,omitzero"`
}

func (r *Runs) view(cx fw.Context, rec *record) RunView {
	v := RunView{
		ID: rec.id, Kind: rec.kind, State: rec.state, CreatedAt: rec.createdAt, StartedAt: rec.startedAt,
		UpdatedAt: rec.updatedAt, FinishedAt: rec.finishedAt, CancelRequested: rec.cancelAt != nil,
		CanCancel: !rec.state.Terminal() && rec.cancelAt == nil && r.mayCancel(cx, rec),
		Steps:     int32(min(rec.steps, 1<<31-1)), //nolint:gosec // capped just here
		Progress:  RunProgress{Done: rec.done, Total: rec.total},
		Topic:     r.topic(rec.principal, rec.id),
	}
	if rec.detail != nil {
		v.Progress.Detail = compact(*rec.detail)
	}
	if rec.state == Running && rec.nextAttemptAt != nil {
		v.StepFailures = int32(min(rec.stepFailures, 1<<31-1)) //nolint:gosec // capped just here
		v.NextAttemptAt = rec.nextAttemptAt
	}
	if rec.state == Succeeded {
		if rec.result != nil {
			v.Result = compact(*rec.result)
		}
		if rec.objStore != nil && rec.objKey != nil {
			o := &RunObject{ContentType: text(rec.objType), FileName: text(rec.objName)}
			if rec.objBytes != nil {
				o.Bytes = *rec.objBytes
			}
			if r.stores != nil {
				o.Href = r.Path(rec.id) + "/result"
			}
			v.ResultObject = o
		}
	}
	if rec.state == Failed {
		v.Error = &RunError{Code: text(rec.errCode), Message: text(rec.errMessage)}
	}
	return v
}

// startedBy reports whether cx's principal started the run.
func startedBy(cx fw.Context, rec *record) bool {
	p, ok := cx.Principal()
	return ok && rec.principal != "" && p.String() == rec.principal
}

// mayRead is the read rule (contract section 12.2): the starter, or a holder of the read-all
// permission.
func (r *Runs) mayRead(cx fw.Context, rec *record) bool {
	return startedBy(cx, rec) || (!r.readAll.IsZero() && cx.HasPermission(r.readAll))
}

// mayCancel is the cancel rule (contract section 12.2): the starter, or a holder of the cancel-all
// permission.
func (r *Runs) mayCancel(cx fw.Context, rec *record) bool {
	return startedBy(cx, rec) || (!r.cancelAll.IsZero() && cx.HasPermission(r.cancelAll))
}

func noSuchRun() error { return httpfw.NotFound("There is no such run.") }

// readable reads a run of cx's client that cx may read; 404 for any other, as for none.
func (r *Runs) readable(ctx context.Context, cx fw.Context, id string) (*record, error) {
	if cx.IsZero() {
		return nil, fw.ErrZeroContext
	}
	rec, err := readRecord(ctx, r.db.Pool(), id, cx.Client())
	if err != nil {
		return nil, err
	}
	if rec == nil || !r.mayRead(cx, rec) {
		return nil, noSuchRun()
	}
	return rec, nil
}

// Read reads a run of cx's client as it is stored; false when the client has no such run. It
// applies the client and no other rule: it is for the application's own code (a step, a scheduled
// job, a use case). To answer a caller, use [Runs.View], which applies the read rule.
func (r *Runs) Read(ctx context.Context, cx fw.Context, id string) (Run, bool, error) {
	if cx.IsZero() {
		return Run{}, false, fw.ErrZeroContext
	}
	rec, err := readRecord(ctx, r.db.Pool(), id, cx.Client())
	if err != nil || rec == nil {
		return Run{}, false, err
	}
	return rec.run(), true, nil
}

// View answers a run to cx: the run of cx's client that cx's principal started, or any run of the
// client for a holder of the [ReadAll] permission. Every other run is a 404 (an *httpfw.Error),
// the same answer as for a run that does not exist.
func (r *Runs) View(ctx context.Context, cx fw.Context, id string) (RunView, error) {
	rec, err := r.readable(ctx, cx, id)
	if err != nil {
		return RunView{}, err
	}
	return r.view(cx, rec), nil
}

// Accepted answers the run a request has just started, for the application's own route with the
// success status 202: it sets Location to the run's read route on header (a typed operation's
// in.ResponseHeader) and returns the view. id comes from the use case the handler has just run, so
// no read rule is applied beyond the client.
//
//	committed, err := start.Run(ctx, cx, cmd)
//	if err != nil {
//		return longrun.RunView{}, err
//	}
//	ev, _ := committed.Event()
//	return runs.Accepted(ctx, cx, in.ResponseHeader, ev.Run)
func (r *Runs) Accepted(ctx context.Context, cx fw.Context, header http.Header, id string) (RunView, error) {
	if cx.IsZero() {
		return RunView{}, fw.ErrZeroContext
	}
	rec, err := readRecord(ctx, r.db.Pool(), id, cx.Client())
	if err != nil {
		return RunView{}, err
	}
	if rec == nil {
		return RunView{}, noSuchRun()
	}
	header.Set("Location", r.Path(id))
	return r.view(cx, rec), nil
}

// Cancel asks for a run to be stopped and answers the run as it now is (contract section 8). It
// marks the record; the worker sees the mark at its next step and makes the run CANCELLED. On a run
// that has ended, or that is already marked, it changes nothing, so it is safe to repeat.
//
// cx must be allowed to read the run (404 otherwise) and be its starter or hold the [CancelAll]
// permission (403 otherwise).
func (r *Runs) Cancel(ctx context.Context, cx fw.Context, id string) (RunView, error) {
	rec, err := r.readable(ctx, cx, id)
	if err != nil {
		return RunView{}, err
	}
	if !r.mayCancel(cx, rec) {
		return RunView{}, httpfw.Forbidden("FORBIDDEN", "You may not cancel this run.")
	}
	var by *string
	if p, ok := cx.Principal(); ok {
		s := p.String()
		by = &s
	}
	tag, err := r.db.Pool().Exec(ctx, requestCancel, rec.id, rec.client, r.clock.Now(), by)
	if err != nil {
		return RunView{}, err
	}
	if tag.RowsAffected() == 1 {
		r.log.InfoContext(ctx, "long run: cancel requested", "run", rec.id, "kind", rec.kind)
	}
	if rec, err = readRecord(ctx, r.db.Pool(), id, cx.Client()); err != nil {
		return RunView{}, err
	}
	if rec == nil {
		return RunView{}, noSuchRun()
	}
	return r.view(cx, rec), nil
}

// ListOptions narrows a list of runs.
type ListOptions struct {
	// Kind keeps the runs of one kind; "" for every kind.
	Kind string
	// State keeps the runs in one state; "" for every state.
	State State
	// All lists every run of the client, for a holder of the [ReadAll] permission (403 otherwise);
	// false lists the runs cx's principal started.
	All bool
	// Limit is the page size, 1 to 100; 0 means 20.
	Limit int
	// After is the id the page before ended with; "" for the first page.
	After string
}

// List answers a page of the runs of cx's client, newest first: the caller's own, or every run
// with [ListOptions.All] for a holder of the [ReadAll] permission.
func (r *Runs) List(ctx context.Context, cx fw.Context, o ListOptions) (RunPage, error) {
	if cx.IsZero() {
		return RunPage{}, fw.ErrZeroContext
	}
	var f database.Filter
	f.Eq("client_id", cx.Client().String())
	if o.All {
		if r.readAll.IsZero() || !cx.HasPermission(r.readAll) {
			return RunPage{}, httpfw.Forbidden("FORBIDDEN", "You may not list the runs of others.")
		}
	} else {
		p, ok := cx.Principal()
		if !ok {
			return RunPage{Items: []RunView{}}, nil
		}
		f.Eq("principal_id", p.String())
	}
	if o.Kind != "" {
		f.Eq("kind", o.Kind)
	}
	if o.State != "" {
		f.Eq("state", string(o.State))
	}
	if o.After != "" {
		f.Clause("id < $%d", o.After)
	}
	size := o.Limit
	if size == 0 {
		size = 20
	}
	size = min(max(size, 1), 100)
	limit := f.Arg(size + 1)
	sql := "SELECT " + columns + " FROM fw_long_runs" + f.Where() + fmt.Sprintf(" ORDER BY id DESC LIMIT $%d", limit)
	rows, err := r.db.Pool().Query(ctx, sql, f.Args()...)
	if err != nil {
		return RunPage{}, err
	}
	defer rows.Close()
	page := RunPage{Items: []RunView{}}
	for rows.Next() {
		rec, err := scanRecord(rows)
		if err != nil {
			return RunPage{}, err
		}
		if len(page.Items) == size {
			next := page.Items[size-1].ID
			page.NextCursor = &next
			break
		}
		page.Items = append(page.Items, r.view(cx, rec))
	}
	return page, rows.Err()
}

// ---- the routes --------------------------------------------------------------------------------

var (
	runID      = httpfw.Path[string]("id")
	kindQuery  = httpfw.Query[string]("kind").Optional()
	stateQuery = httpfw.Query[State]("state").Optional()
	allQuery   = httpfw.Query[bool]("all").Default(false)
	limitQuery = httpfw.Query[int32]("limit").Default(20)
	afterQuery = httpfw.Query[string]("after").Optional()
)

// operations are the module's typed operations, made at declaration with the base path.
type operations struct {
	get    httpfw.Operation[httpfw.NoBody, RunView]
	list   httpfw.Operation[httpfw.NoBody, RunPage]
	cancel httpfw.Operation[httpfw.NoBody, RunView]
}

func newOperations(base string) *operations {
	return &operations{
		get: httpfw.Get[RunView](base+"/long-runs/{id}").
			ID("getLongRun").Summary("Read a long-running operation").Tag("long-runs").
			Path(runID).RequiresContext().
			Error(404, "NOT_FOUND", "there is no such run, or it is not the caller's to read").Build(),
		list: httpfw.Get[RunPage](base+"/long-runs").
			ID("listLongRuns").Summary("List long-running operations, newest first").Tag("long-runs").
			Query(kindQuery, stateQuery, allQuery, limitQuery, afterQuery).RequiresContext().
			Error(403, "FORBIDDEN", "all=true needs the permission to read the runs of others").Build(),
		cancel: httpfw.PostNoBody[RunView](base+"/long-runs/{id}/cancel").
			ID("cancelLongRun").Summary("Ask for a long-running operation to be stopped").Tag("long-runs").
			Path(runID).RequiresContext().
			Error(403, "FORBIDDEN", "the caller may read the run but not cancel it").
			Error(404, "NOT_FOUND", "there is no such run, or it is not the caller's to read").Build(),
	}
}

func (r *Runs) buildRoutes(ops *operations) *httpfw.Routes {
	rt := httpfw.NewRoutes(ModuleID)
	rt.Bind(httpfw.Handle(ops.get, func(ctx context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (RunView, error) {
		return r.View(ctx, cx, runID.Value(in.Params))
	}))
	rt.Bind(httpfw.Handle(ops.list, func(ctx context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (RunPage, error) {
		o := ListOptions{All: allQuery.Value(in.Params), Limit: int(limitQuery.Value(in.Params))}
		if o.Limit < 1 || o.Limit > 100 {
			return RunPage{}, httpfw.Validation("limit must be 1 to 100")
		}
		o.Kind, _ = kindQuery.Value(in.Params)
		o.State, _ = stateQuery.Value(in.Params)
		o.After, _ = afterQuery.Value(in.Params)
		return r.List(ctx, cx, o)
	}))
	rt.Bind(httpfw.Handle(ops.cancel, func(ctx context.Context, cx fw.Context, in httpfw.In[httpfw.NoBody]) (RunView, error) {
		return r.Cancel(ctx, cx, runID.Value(in.Params))
	}))
	if r.stores != nil {
		rt.HandleContext("GET "+r.base+"/long-runs/{id}/result", r.result)
	}
	return rt
}

// resultGone is the answer for a result object that is no longer in its store.
const resultGone = "The result of this run is no longer kept."

// redirectToResult answers 303 with a signed read URL of the run's result object, and reports false
// (having written nothing) when the store cannot do it, so that the caller serves the bytes itself.
// It looks the key up first: a signed URL of a value that is gone would send the reader to the
// store's own error page. The URL is a credential: it goes into the Location header and nowhere
// else.
func (r *Runs) redirectToResult(ctx context.Context, w http.ResponseWriter, store objectstore.Store, rec *record) (bool, error) {
	key := text(rec.objKey)
	page, err := objectstore.List(ctx, store, objectstore.ListOptions{Prefix: key, Limit: 1})
	if errors.Is(err, objectstore.ErrUnsupported) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if len(page.Entries) == 0 || page.Entries[0].Key != key {
		return true, httpfw.NotFound(resultGone)
	}
	name := text(rec.objName)
	if !fileName.MatchString(name) || objectstore.CheckDownloadName(name) != nil {
		name = "result"
	}
	signed, err := objectstore.ReadURL(ctx, store, key, objectstore.ReadURLOptions{Expires: ResultLinkExpiry, DownloadAs: name})
	if errors.Is(err, objectstore.ErrUnsupported) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	h := w.Header()
	h.Set("Location", signed.URL)
	h.Set("Cache-Control", "private, no-store")
	h.Set("Referrer-Policy", "no-referrer")
	w.WriteHeader(http.StatusSeeOther)
	return true, nil
}

// result answers a run's result object (contract section 11), under the read rule: a redirect to a
// signed read URL when the module was built [WithSignedResults] and the store can sign one,
// otherwise the bytes, which then pass through this process whole.
func (r *Runs) result(w http.ResponseWriter, req *http.Request, cx fw.Context) error {
	ctx := req.Context()
	rec, err := r.readable(ctx, cx, req.PathValue("id"))
	if err != nil {
		return err
	}
	if rec.state != Succeeded || rec.objStore == nil || rec.objKey == nil {
		return httpfw.NotFound("This run has no result to download.")
	}
	store, err := r.stores.Get(*rec.objStore)
	if err != nil {
		return fmt.Errorf("longrun: the result of run %s is in a store this application does not have: %w", rec.id, err)
	}
	if r.signResults {
		answered, err := r.redirectToResult(ctx, w, store, rec)
		if err != nil || answered {
			return err
		}
	}
	obj, found, err := store.GetObject(ctx, *rec.objKey)
	if err != nil {
		return err
	}
	if !found {
		return httpfw.NotFound(resultGone)
	}
	contentType := text(rec.objType)
	if contentType == "" {
		contentType = objectstore.ContentTypeOrDefault(obj.ContentType)
	}
	disposition := "attachment"
	if name := text(rec.objName); name != "" && fileName.MatchString(name) {
		disposition += `; filename="` + name + `"`
	}
	h := w.Header()
	h.Set("Content-Type", contentType)
	h.Set("Content-Disposition", disposition)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "private, no-store")
	w.WriteHeader(http.StatusOK)
	_, err = w.Write(obj.Content)
	return err
}
