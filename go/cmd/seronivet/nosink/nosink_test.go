package nosink_test

import (
	"testing"

	"golang.org/x/tools/go/analysis/analysistest"

	"seroni.logres.io/go/cmd/seronivet/nosink"
)

func TestNoSink(t *testing.T) {
	t.Parallel()
	analysistest.Run(t, analysistest.TestData()+"/src/a", nosink.Analyzer, "./...")
}
