package usecase_test

import (
	"io"

	"seroni.logres.io/go/metrics"
)

func writeMetrics(w io.Writer, e *env) error {
	return metrics.WritePrometheus(w, e.boot.Metrics().Snapshot())
}
