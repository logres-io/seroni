package httpfw_test

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"seroni.logres.io/go/httpfw"
)

// cutOffServer serves the routes whose response fails once it has begun, over HTTP/1.1 or HTTP/2.
func cutOffServer(t *testing.T, sink *logSink, http2 bool, wrap func(http.Handler) http.Handler) *httptest.Server {
	t.Helper()
	rt := httpfw.NewRoutes("t")
	begin := func(w http.ResponseWriter) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = io.WriteString(w, "row1\n")
		_ = http.NewResponseController(w).Flush()
	}
	rt.Handle("GET /error", func(w http.ResponseWriter, _ *http.Request) error {
		begin(w)
		return errors.New("the database went away")
	})
	rt.Handle("GET /refusal", func(w http.ResponseWriter, _ *http.Request) error {
		begin(w)
		return httpfw.NewError(http.StatusConflict, "TOO_LATE", "too late")
	})
	rt.Handle("GET /panic", func(w http.ResponseWriter, _ *http.Request) error {
		begin(w)
		panic("a nil map")
	})
	rt.Handle("GET /flushed", func(w http.ResponseWriter, _ *http.Request) error {
		_ = http.NewResponseController(w).Flush() // the header is sent, with no byte of the body
		return errors.New("the database went away")
	})
	rt.Handle("GET /abort", func(http.ResponseWriter, *http.Request) error { panic(http.ErrAbortHandler) })
	var h http.Handler = compile(t, []httpfw.Option{httpfw.WithLogger(sink.logger())}, rt)
	if wrap != nil {
		h = wrap(h)
	}
	srv := httptest.NewUnstartedServer(h)
	if http2 {
		srv.EnableHTTP2 = true
		srv.StartTLS()
	} else {
		srv.Start()
	}
	t.Cleanup(srv.Close)
	return srv
}

func TestAResponseThatFailsAfterItBeganIsCutOff(t *testing.T) {
	t.Parallel()
	for name, http2 := range map[string]bool{"HTTP/1.1": false, "HTTP/2": true} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			sink := &logSink{}
			srv := cutOffServer(t, sink, http2, nil)
			for _, path := range []string{"/error", "/refusal", "/panic", "/flushed"} {
				res, err := srv.Client().Get(srv.URL + path)
				if err != nil {
					t.Fatalf("%s: %v", path, err)
				}
				body, err := io.ReadAll(res.Body)
				_ = res.Body.Close()
				if err == nil {
					t.Errorf("%s: the body %q ended normally; the client cannot tell that it is short", path, body)
				}
				if strings.Contains(string(body), "INTERNAL") {
					t.Errorf("%s: an error envelope was appended to the body: %q", path, body)
				}
			}
			srv.Close() // waits for the handlers, so every line is written
			logs := sink.String()
			for _, path := range []string{"/error", "/refusal", "/flushed"} {
				if got := lines(logs, "level=ERROR", "route="+path); len(got) != 1 {
					t.Errorf("%s: %d ERROR lines, want one: %v", path, len(got), got)
				}
			}
			if got := lines(logs, "level=ERROR", "unhandled panic"); len(got) != 1 {
				t.Errorf("%d panic lines, want one: %v", len(got), got)
			}
		})
	}
}

func TestAnAbortOfTheApplicationIsNotAPanicToReport(t *testing.T) {
	t.Parallel()
	sink := &logSink{}
	srv := cutOffServer(t, sink, false, nil)
	res, err := srv.Client().Get(srv.URL + "/abort")
	if err == nil {
		_ = res.Body.Close()
		t.Fatalf("status %d, want an aborted connection", res.StatusCode)
	}
	srv.Close()
	if got := lines(sink.String(), "level=ERROR"); len(got) != 0 {
		t.Errorf("http.ErrAbortHandler is how a handler asks for this: %v", got)
	}
}

func TestAClientThatLeftIsNoError(t *testing.T) {
	t.Parallel()
	sink := &logSink{}
	left := errors.New("write tcp 127.0.0.1:8080: broken pipe") // what a write says then
	rt := httpfw.NewRoutes("t")
	ctx, leave := context.WithCancel(t.Context())
	rt.Handle("GET /export", func(w http.ResponseWriter, _ *http.Request) error {
		_, _ = io.WriteString(w, "row1\n")
		leave()
		return left
	})
	d := compile(t, []httpfw.Option{httpfw.WithLogger(sink.logger())}, rt)
	d.ServeHTTP(httptest.NewRecorder(), request("GET", "/export", "").WithContext(ctx))
	if got := lines(sink.String(), "level=ERROR"); len(got) != 0 {
		t.Errorf("a client that went away is no error: %v", got)
	}
}
