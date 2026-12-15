package httpfw_test

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"sync/atomic"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/validate"
)

// CallOperation: a typed operation's route run in process, for an adapter over typed operations
// (MCP contract section 6).

type noteBody struct {
	Text string `json:"text"`
}

type noteView struct {
	ID    string `json:"id"`
	Text  string `json:"text"`
	Label string `json:"label"`
	By    string `json:"by"`
	Cid   string `json:"cid"`
}

var (
	noteID    = httpfw.Path[string]("noteId")
	noteLabel = httpfw.Query[string]("label").Default("none")
	noteRules = validate.Of(validate.Field("text", func(b noteBody) string { return b.Text }, validate.NotBlank()))
	writeNote = httpfw.Put[noteBody, noteView]("/notes/{noteId}", noteRules).ID("writeNote").
			Path(noteID).Query(noteLabel).Permission(fw.MustPermission("demo:note:write")).Build()
	unboundNote = httpfw.Get[noteView]("/unbound/{noteId}").ID("unboundNote").Path(noteID).Build()
)

func TestCallOperationRunsTheRouteInProcess(t *testing.T) {
	t.Parallel()
	var global, routeMW atomic.Int32
	rt := httpfw.NewRoutes("notes")
	rt.Use(func(next httpfw.HandlerFunc) httpfw.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) error {
			global.Add(1)
			return next(w, r)
		}
	})
	counted := httpfw.With(func(next httpfw.HandlerFunc) httpfw.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) error {
			routeMW.Add(1)
			return next(w, r)
		}
	})
	rt.Bind(httpfw.Handle(writeNote, func(_ context.Context, cx fw.Context, in httpfw.In[noteBody]) (noteView, error) {
		id := noteID.Value(in.Params)
		switch id {
		case "locked":
			return noteView{}, httpfw.NewError(http.StatusConflict, "NOTE_LOCKED", "the note is locked")
		case "broken":
			return noteView{}, errors.New("the disk is full")
		}
		by, _ := cx.Principal()
		return noteView{ID: id, Text: in.Body.Text, Label: noteLabel.Value(in.Params), By: by.String(), Cid: cx.Correlation().String()}, nil
	}, counted))
	var last httpfw.OperationResult
	var lastErr error
	rt.HandleContext("POST /adapter/{what}", func(w http.ResponseWriter, r *http.Request, _ fw.Context) error {
		call := httpfw.OperationCall{
			Path: map[string]string{"noteId": r.PathValue("what")}, Query: url.Values{"label": {"a b"}},
			Body: []byte(`{"text":"hello"}`), MaxResponse: 1 << 10,
		}
		op := httpfw.Described(writeNote)
		switch r.Header.Get("X-Case") {
		case "blank":
			call.Body = []byte(`{"text":" "}`)
		case "small":
			call.MaxResponse = 10
		case "unbound":
			op = unboundNote
		}
		last, lastErr = httpfw.CallOperation(r, op, call)
		return jsonBody(w, strconv.Itoa(last.Status))
	})
	d := compile(t, []httpfw.Option{httpfw.WithResolver(fixedContext("demo:note:write")), httpfw.WithDeclared(writeNote)}, rt)

	res := do(d, "POST", "/adapter/n%201", "", "X-Correlation-Id", "corr-9")
	want := `{"id":"n 1","text":"hello","label":"a b","by":"usr_1","cid":"corr-9"}`
	if res.status != 200 || lastErr != nil || last.Status != 200 || string(last.Body) != want || last.Header.Get("Content-Type") != "application/json" {
		t.Fatalf("the call: %v %d %s", lastErr, last.Status, last.Body)
	}
	if global.Load() != 1 || routeMW.Load() != 1 {
		t.Errorf("global middleware ran %d times and the route's %d; want once each", global.Load(), routeMW.Load())
	}

	do(d, "POST", "/adapter/locked", "")
	if last.Status != 409 || string(last.Body) != `{"error":"NOTE_LOCKED","message":"the note is locked"}` {
		t.Errorf("a refusal: %d %s", last.Status, last.Body)
	}
	do(d, "POST", "/adapter/broken", "")
	if last.Status != 500 || string(last.Body) != `{"error":"INTERNAL","message":"internal error"}` {
		t.Errorf("a failure: %d %s", last.Status, last.Body)
	}
	do(d, "POST", "/adapter/n1", "", "X-Case", "blank")
	if last.Status != 400 || string(last.Body) != `{"error":"VALIDATION","message":"request is invalid","details":{"text":"NOT_BLANK: must not be blank"}}` {
		t.Errorf("an invalid body: %d %s", last.Status, last.Body)
	}
	do(d, "POST", "/adapter/n1", "", "X-Case", "small")
	if last.Status != 200 || !last.TooLarge || len(last.Body) != 0 {
		t.Errorf("a response over the limit: %+v", last)
	}
	do(d, "POST", "/adapter/n1", "", "X-Case", "unbound")
	if !errors.Is(lastErr, httpfw.ErrNotBound) {
		t.Errorf("an operation with no route: %v", lastErr)
	}
}

func TestCallOperationChecksThePermissionOfTheCaller(t *testing.T) {
	t.Parallel()
	rt := httpfw.NewRoutes("notes")
	rt.Bind(httpfw.Handle(writeNote, func(context.Context, fw.Context, httpfw.In[noteBody]) (noteView, error) {
		return noteView{}, nil
	}))
	var last httpfw.OperationResult
	rt.HandleContext("POST /adapter", func(w http.ResponseWriter, r *http.Request, _ fw.Context) error {
		last, _ = httpfw.CallOperation(r, writeNote, httpfw.OperationCall{
			Path: map[string]string{"noteId": "n1"}, Body: []byte(`{"text":"x"}`), MaxResponse: 1 << 10,
		})
		return jsonBody(w, `{}`)
	})
	d := compile(t, []httpfw.Option{httpfw.WithResolver(fixedContext("demo:note:read")), httpfw.WithDeclared(writeNote)}, rt)
	do(d, "POST", "/adapter", "")
	if last.Status != 403 || string(last.Body) != `{"error":"FORBIDDEN","message":"this needs the permission demo:note:write"}` {
		t.Errorf("without the permission: %d %s", last.Status, last.Body)
	}
}
