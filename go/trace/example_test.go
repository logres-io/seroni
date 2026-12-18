package trace_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/trace"
)

// newTracer returns a tracer that keeps every trace and collects the kept spans in *kept. In an
// application the Tracer is built by the framework (fw.Boot.Tracer); a test builds its own.
func newTracer(clock *fwtest.Clock, kept *[]trace.SpanData) *trace.Tracer {
	t, err := trace.New(trace.Options{
		Now:   clock.Now,
		IDs:   trace.NewSeededIDs([32]byte{1}),
		Ratio: 1,
		Sink:  func(spans []trace.SpanData) { *kept = append(*kept, spans...) },
	})
	if err != nil {
		panic(err)
	}
	return t
}

// Root starts a local part: a request, a delivery, a firing. Start adds spans inside it, from any
// code that has the context; ending the root decides whether the part is kept and sends its spans
// to the sink. Library code may call Start unconditionally: with no active span it does nothing.
func ExampleTracer_Root() {
	clock := fwtest.NewClock(time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC))
	var kept []trace.SpanData
	tracer := newTracer(clock, &kept)

	ctx, root := tracer.Root(context.Background(), trace.Server, "POST /orders",
		trace.WithAttrs(trace.String("http.request.method", "POST")))
	_, price := trace.Start(ctx, "price order", trace.Int("orders.lines", 3))
	clock.Advance(20 * time.Millisecond)
	price.End()
	root.SetAttr(trace.Int("http.response.status_code", 201))
	root.End()

	for _, s := range kept {
		fmt.Println(s.Name, s.Kind, s.End.Sub(s.Start))
	}
	// Output:
	// price order INTERNAL 20ms
	// POST /orders SERVER 20ms
}

// New builds a Tracer. Ratio is the share of traces kept whatever happens; a part that failed or
// was slow is kept regardless.
func ExampleNew() {
	var kept [][]trace.SpanData
	tracer, err := trace.New(trace.Options{
		Now:           time.Now,
		Ratio:         0.1,
		SlowThreshold: 500 * time.Millisecond,
		Sink:          func(spans []trace.SpanData) { kept = append(kept, spans) },
	})
	fmt.Println(tracer != nil, err)

	_, err = trace.New(trace.Options{Ratio: 2})
	fmt.Println(err)
	// Output:
	// true <nil>
	// trace: Options.Now is required
}

// Fail marks a span as an error and keeps its part; FailWith chooses the message when the error's
// own text could repeat data a span must not carry. Only something unexpected is an error.
func ExampleSpan_Fail() {
	clock := fwtest.NewClock(time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC))
	var kept []trace.SpanData
	tracer := newTracer(clock, &kept)

	ctx, root := tracer.Root(context.Background(), trace.Consumer, "deliver invoice")
	_, send := trace.StartKind(ctx, trace.Client, "POST tax-service")
	send.Fail(errors.New("tax rate unavailable"))
	send.End()
	root.FailWith("delivery failed", errors.New("timeout for customer 42"))
	root.End()

	for _, s := range kept {
		fmt.Println(s.Name, s.Status == trace.Error, s.Message)
	}
	// Output:
	// POST tax-service true tax rate unavailable
	// deliver invoice true delivery failed
}

// SetAttr, SetName and Event describe what happened inside a span. Attributes are typed (String,
// Int, Bool, Float); never put a bound value, a body or a credential in one.
func ExampleSpan_SetAttr() {
	clock := fwtest.NewClock(time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC))
	var kept []trace.SpanData
	tracer := newTracer(clock, &kept)

	_, root := tracer.Root(context.Background(), trace.Server, "GET")
	root.SetName("GET /orders/{id}")
	root.SetAttr(trace.String("orders.status", "PAID"), trace.Int("orders.lines", 3),
		trace.Bool("orders.gift", false), trace.Float("orders.discount", 0.15))
	root.Event("cache miss", trace.String("cache", "orders"))
	root.End()

	if len(kept) == 0 {
		return
	}
	s := kept[0]
	fmt.Println(s.Name, len(s.Attrs), s.Events[0].Name)
	for _, a := range s.Attrs {
		fmt.Println(a.Key, a.Type(), a.Str(), a.Int64(), a.IsTrue(), a.Float64())
	}
	// Output:
	// GET /orders/{id} 4 cache miss
	// orders.status 0 PAID 0 false 0
	// orders.lines 1  3 false 0
	// orders.gift 2  0 false 0
	// orders.discount 3  0 false 0.15
}

// Keep asks for the part to be kept whatever the share says, for example when an operator is
// looking at a client; Recording says whether the span records anything at all.
func ExampleSpan_Keep() {
	clock := fwtest.NewClock(time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC))
	var kept []trace.SpanData
	tracer, _ := trace.New(trace.Options{
		Now: clock.Now, Ratio: 0,
		Sink: func(s []trace.SpanData) { kept = append(kept, s...) },
	})

	_, root := tracer.Root(context.Background(), trace.Server, "GET /orders")
	fmt.Println(root.Recording())
	root.Keep(trace.KeptCapture)
	root.End()
	fmt.Println(len(kept), trace.KeptCapture, trace.KeptNo)

	_, none := trace.Start(context.Background(), "no active span")
	fmt.Println(none.Recording())
	// Output:
	// true
	// 1 capture no
	// false
}

// Stream says a span's part lasts as long as a client listens (server-sent events), so the slow
// rule does not keep it for being long.
func ExampleSpan_Stream() {
	clock := fwtest.NewClock(time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC))
	var kept []trace.SpanData
	tracer, _ := trace.New(trace.Options{
		Now: clock.Now, SlowThreshold: time.Second,
		Sink: func(s []trace.SpanData) { kept = append(kept, s...) },
	})

	_, root := tracer.Root(context.Background(), trace.Server, "GET /events")
	root.Stream()
	clock.Advance(time.Hour)
	root.End()
	fmt.Println(len(kept))
	// Output: 0
}

// ChildOf continues the caller's trace, read from the incoming request's traceparent header.
// verified says the application authenticated the caller; only then is its keep decision honoured.
func ExampleChildOf() {
	clock := fwtest.NewClock(time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC))
	var kept []trace.SpanData
	tracer, _ := trace.New(trace.Options{
		Now: clock.Now, Ratio: 0,
		Sink: func(s []trace.SpanData) { kept = append(kept, s...) },
	})

	h := http.Header{}
	h.Set(trace.HeaderTraceparent, "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01")
	caller, ok := trace.Extract(h)

	ctx, root := tracer.Root(context.Background(), trace.Server, "POST /orders", trace.ChildOf(caller, true))
	fmt.Println(ok, root.Context().TraceID == caller.TraceID, root.Context().Sampled)

	// An outgoing call passes the active span's context on.
	out := http.Header{}
	if sc, ok := trace.FromContext(ctx); ok {
		trace.Inject(out, sc)
	}
	fmt.Println(out.Get(trace.HeaderTraceparent)[:36])
	root.End()
	fmt.Println(len(kept))
	// Output:
	// true true true
	// 00-0af7651916cd43dd8448eb211c80319c-
	// 1
}

// LinkedTo starts a new trace that links back to the span that produced the work: a delivery that
// arrives long after the outbox row was written.
func ExampleLinkedTo() {
	clock := fwtest.NewClock(time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC))
	var kept []trace.SpanData
	tracer := newTracer(clock, &kept)

	producer, _ := trace.ParseTraceparent("00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00")
	_, root := tracer.Root(context.Background(), trace.Consumer, "deliver shipment", trace.LinkedTo(producer, false))
	root.End()
	if len(kept) == 0 {
		return
	}
	fmt.Println(root.Context().TraceID == producer.TraceID, len(kept[0].Links))
	// Output: false 1
}

// Traceparent and ParseTraceparent are the W3C wire format; Extract and Inject do the same on HTTP
// headers. A malformed value is no context.
func ExampleParseTraceparent() {
	sc, ok := trace.ParseTraceparent("00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01")
	fmt.Println(ok, sc.IsValid(), sc.Sampled, sc.Traceparent())

	_, ok = trace.ParseTraceparent("garbage")
	fmt.Println(ok)
	// Output:
	// true true true 00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01
	// false
}

// StateWrittenAt puts when an outbox row was written into the tracestate; WrittenAt reads it
// back, and a delivery later than LateAfter starts a new trace that links to the producer.
func ExampleStateWrittenAt() {
	written := time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC)
	state := trace.StateWrittenAt("vendor=x", written)
	fmt.Println(state)

	at, ok := trace.WrittenAt(state)
	fmt.Println(at.Equal(written), ok, trace.LateAfter)
	fmt.Println(trace.StateWithoutWrittenAt(state), trace.ValidState(state))
	// Output:
	// fw=t1797498000,vendor=x
	// true true 1h0m0s
	// vendor=x true
}

// ContextWithLogAttrs places fields on a context; LogAttrs returns them with trace_id and span_id
// of the active span, which is what fw.ContextFields adds to each log line.
func ExampleLogAttrs() {
	clock := fwtest.NewClock(time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC))
	var kept []trace.SpanData
	tracer := newTracer(clock, &kept)

	ctx, root := tracer.Root(context.Background(), trace.Server, "GET /orders")
	ctx = trace.ContextWithLogAttrs(ctx, slog.String("client", "acme"))
	attrs := trace.LogAttrs(ctx)
	if len(attrs) < 3 {
		return
	}
	fmt.Println(len(attrs), attrs[0].Key, attrs[1].Key, attrs[2])
	root.End()
	// Output: 3 trace_id span_id client=acme
}

// An exporter sends kept spans somewhere. The framework's own is OTLP over HTTP with JSON; a Queue
// stands between the tracer and the exporter so that keeping spans never blocks. The framework
// builds these from tracing.* settings; this is how one is wired by hand.
func ExampleNewOTLP() {
	exporter, err := trace.NewOTLP(trace.OTLPOptions{
		Endpoint: "http://collector.internal:4318",
		Resource: []trace.Attr{trace.String("service.name", "orders"), trace.String("service.version", "2026.12.1")},
	})
	if err != nil {
		panic(err)
	}
	queue, err := trace.NewQueue(trace.QueueOptions{Exporter: exporter, Now: time.Now})
	if err != nil {
		panic(err)
	}
	tracer, _ := trace.New(trace.Options{Now: time.Now, Ratio: 0.05, Sink: queue.Keep})

	ctx, stop := context.WithCancel(context.Background())
	go queue.Run(ctx) // sends batches until ctx is done
	_ = tracer

	stop()
	_ = queue.Close(context.Background()) // sends what is left, then shuts the exporter down
	fmt.Println(queue.Failing())
}

// logExporter implements trace.Exporter: what an application writes to send spans somewhere other than OTLP.
type logExporter struct{}

func (logExporter) Export(_ context.Context, spans []trace.SpanData) error {
	for _, s := range spans {
		fmt.Println("exported", s.Name)
	}
	return nil
}
func (logExporter) Shutdown(context.Context) error { return nil }

// A Queue batches spans for any Exporter. Keep is the tracer's sink; Flush sends what waits, and
// Close sends it, refuses what comes later, and shuts the exporter down.
func ExampleQueue() {
	clock := fwtest.NewClock(time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC))
	queue, err := trace.NewQueue(trace.QueueOptions{
		Exporter: logExporter{}, Now: clock.Now,
		Counted: func(result string, n int) {
			if n > 0 {
				fmt.Println(result, n)
			}
		},
	})
	if err != nil {
		fmt.Println(err)
		return
	}
	tracer, _ := trace.New(trace.Options{Now: clock.Now, Ratio: 1, Sink: queue.Keep})

	_, root := tracer.Root(context.Background(), trace.Server, "GET /orders")
	root.End()
	queue.Flush(context.Background())
	_ = queue.Close(context.Background())
	// Output:
	// exported GET /orders
	// exported 1
}

// EncodeOTLP is the JSON body an OTLP exporter posts, for a test of what would be sent.
func ExampleEncodeOTLP() {
	body := trace.EncodeOTLP([]trace.Attr{trace.String("service.name", "orders")}, nil)
	fmt.Println(len(body) > 0)
	// Output: true
}
