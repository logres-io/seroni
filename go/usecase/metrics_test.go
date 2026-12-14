package usecase_test

import (
	"io"

	"tarva.logres.io/go/metrics"
)

func writeMetrics(w io.Writer, e *env) error {
	return metrics.WritePrometheus(w, e.boot.Metrics().Snapshot())
}
