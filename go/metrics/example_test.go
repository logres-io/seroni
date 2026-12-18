package metrics_test

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"time"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/metrics"
)

// A module gets the application's Registry from fw.Boot.Metrics and asks it for its instruments
// once, at build. Names and labels are checked: a counter ends in _total, a timer in _seconds.
// Asking again with the same help and labels returns the same family.
func ExampleNewRegistry() {
	reg, err := metrics.NewRegistry(metrics.WithMaxSeries(500))
	if err != nil {
		panic(err)
	}
	placed, err := reg.Counter("orders_placed_total", "Orders placed.", "channel")
	if err != nil {
		fmt.Println(err)
		return
	}
	placed.With("web").Inc()
	placed.With("web").Inc()
	placed.With("shop").Add(3)

	fmt.Println(reg.Readable())
	_, err = reg.Counter("orders_placed", "Orders placed.")
	fmt.Println(err)
	// Output:
	// true
	// counter name must end in _total: orders_placed
}

// Counter counts events and only goes up. With picks the series for one combination of label
// values; Inc and Add on the family itself are for a counter without labels.
func ExampleRegistry_Counter() {
	reg, err := metrics.NewRegistry()
	if err != nil {
		fmt.Println(err)
		return
	}
	shipped, err := reg.Counter("shipments_dispatched_total", "Shipments handed to a carrier.", "carrier")
	if err != nil {
		fmt.Println(err)
		return
	}
	shipped.With("acme-freight").Inc()
	shipped.With("acme-freight").Add(4)

	failed, err := reg.Counter("shipment_failures_total", "Shipments the carrier refused.")
	if err != nil {
		fmt.Println(err)
		return
	}
	failed.Inc()

	for _, f := range reg.Snapshot().Families {
		for _, s := range f.Samples {
			fmt.Println(f.Name, s.LabelValues, s.Value)
		}
	}
	// Output:
	// shipment_failures_total [] 1
	// shipments_dispatched_total [acme-freight] 5
}

// Gauge is a value that goes up and down, such as work waiting. GaugeFunc reads a value at
// scrape time instead, for something the application already knows.
func ExampleRegistry_Gauge() {
	reg, err := metrics.NewRegistry()
	if err != nil {
		fmt.Println(err)
		return
	}
	queued, err := reg.Gauge("invoices_queued", "Invoices waiting to be sent.", "region")
	if err != nil {
		fmt.Println(err)
		return
	}
	queued.With("emea").Set(12)
	queued.With("emea").Add(-2)

	open := 3
	_ = reg.GaugeFunc("basket_open", "Baskets open now.", func() float64 { return float64(open) })

	for _, f := range reg.Snapshot().Families {
		for _, s := range f.Samples {
			fmt.Println(f.Name, s.Value)
		}
	}
	// Output:
	// basket_open 3
	// invoices_queued 10
}

// Timer records durations into a histogram, in seconds. The default buckets run from 5ms to 10s;
// TimerWithBuckets sets your own.
func ExampleRegistry_Timer() {
	reg, err := metrics.NewRegistry()
	if err != nil {
		fmt.Println(err)
		return
	}
	t, err := reg.Timer("price_quote_seconds", "Time to price a quote.", "outcome")
	if err != nil {
		fmt.Println(err)
		return
	}
	t.With("ok").Record(40 * time.Millisecond)
	t.With("ok").Record(300 * time.Millisecond)

	slow, err := reg.TimerWithBuckets("report_seconds", "Time to build a report.", []float64{1, 10, 60})
	if err != nil {
		fmt.Println(err)
		return
	}
	slow.Record(4 * time.Second)

	var s metrics.Sample
	for _, f := range reg.Snapshot().Families {
		if f.Name == "price_quote_seconds" {
			s = f.Samples[0]
		}
	}
	fmt.Printf("%d %.2f %d\n", s.Count, s.Value, len(metrics.DefaultBuckets))
	// Output: 2 0.34 11
}

// Snapshot is every family and series at one moment; WritePrometheus renders it in the text
// exposition format. In an application the Handler does this for a scraper.
func ExampleWritePrometheus() {
	reg, err := metrics.NewRegistry()
	if err != nil {
		fmt.Println(err)
		return
	}
	placed, err := reg.Counter("orders_placed_total", "Orders placed.", "channel")
	if err != nil {
		fmt.Println(err)
		return
	}
	placed.With("web").Add(2)

	_ = metrics.WritePrometheus(os.Stdout, reg.Snapshot())
	// Output:
	// # HELP fw_metrics_dropped_series_total Recordings dropped because a metric reached app.metrics.max-series.
	// # TYPE fw_metrics_dropped_series_total counter
	// # HELP orders_placed_total Orders placed.
	// # TYPE orders_placed_total counter
	// orders_placed_total{channel="web"} 2
}

// Handler serves the registry for a Prometheus scraper. With a bearer token a request without it
// is refused with 401; nil serves everyone.
func ExampleHandler() {
	reg, err := metrics.NewRegistry()
	if err != nil {
		fmt.Println(err)
		return
	}
	token := config.NewSecret("scrape-me")
	h := metrics.Handler(reg, &token)

	for _, auth := range []string{"", "Bearer scrape-me"} {
		req := httptest.NewRequest(http.MethodGet, "/metrics", nil)
		if auth != "" {
			req.Header.Set("Authorization", auth)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		fmt.Println(rec.Code, rec.Header().Get("Content-Type") == metrics.ContentType)
	}
	// Output:
	// 401 false
	// 200 true
}

// Noop gives a registry that records nothing (names and labels are still checked), WithLogger
// receives the one warning per family when label combinations are dropped at the series limit.
func ExampleNoop() {
	reg, err := metrics.NewRegistry(metrics.Noop())
	if err != nil {
		fmt.Println(err)
		return
	}
	c, err := reg.Counter("orders_placed_total", "Orders placed.")
	if err != nil {
		fmt.Println(err)
		return
	}
	c.Inc()
	fmt.Println(reg.Readable(), len(reg.Snapshot().Families)) // nothing recorded
	// Output: false 0
}
