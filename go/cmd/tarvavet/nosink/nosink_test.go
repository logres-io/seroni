package nosink_test

import (
	"testing"

	"golang.org/x/tools/go/analysis/analysistest"

	"tarva.logres.io/go/cmd/tarvavet/nosink"
)

func TestNoSink(t *testing.T) {
	t.Parallel()
	analysistest.Run(t, analysistest.TestData()+"/src/a", nosink.Analyzer, "./...")
}
