package sse_test

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/sse"
)

// Serve writes a server-sent event stream: first the events a reconnecting client missed (read
// through Replay from its Last-Event-ID), then the live ones, each once and in id order. It ends
// when the client goes, the live channel closes or the server drains.
func ExampleServe() {
	log := []sse.Event{
		{ID: 1, Type: "shipped", Data: `{"order":"o-1"}`},
		{ID: 2, Type: "shipped", Data: `{"order":"o-2"}`},
	}
	replay := func(_ context.Context, after int64, limit int) ([]sse.Event, error) {
		var out []sse.Event
		for _, e := range log {
			if e.ID > after && len(out) < limit {
				out = append(out, e)
			}
		}
		return out, nil
	}
	live := make(chan sse.Event, 2)
	live <- sse.Event{ID: 2, Type: "shipped", Data: `{"order":"o-2"}`} // already replayed: skipped
	live <- sse.Event{ID: 3, Data: "line one\nline two"}
	close(live)

	r := httptest.NewRequest("GET", "/api/events", nil)
	r.Header.Set("Last-Event-ID", "0")
	w := httptest.NewRecorder()
	if err := sse.Serve(w, r, live, sse.Options{Replay: replay}); err != nil {
		panic(err)
	}
	fmt.Println(w.Header().Get("Content-Type"))
	fmt.Print(strings.TrimPrefix(w.Body.String(), "retry: 3000\n\n"))
	// Output:
	// text/event-stream
	// id: 1
	// event: shipped
	// data: {"order":"o-1"}
	//
	// id: 2
	// event: shipped
	// data: {"order":"o-2"}
	//
	// id: 3
	// data: line one
	// data: line two
	//
}

// In an application the handler subscribes to its live source first and then calls Serve; the
// options set the heartbeat and the page size of a replay.
func ExampleOptions() {
	type hub interface {
		Subscribe(store string) (<-chan sse.Event, func())
	}
	var events hub
	var replay sse.Replay
	rt := httpfw.NewRoutes("stores")
	rt.HandleContext("GET /api/stores/{store}/events", func(w http.ResponseWriter, r *http.Request, _ fw.Context) error {
		live, cancel := events.Subscribe(r.PathValue("store"))
		defer cancel()
		return sse.Serve(w, r, live, sse.Options{Replay: replay, ReplayLimit: 500, Heartbeat: sse.DefaultHeartbeat})
	})
}
