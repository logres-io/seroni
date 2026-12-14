package writeboundary_test

import (
	"testing"

	"golang.org/x/tools/go/analysis/analysistest"

	"tarva.logres.io/go/cmd/tarvavet/writeboundary"
)

func TestWriteBoundary(t *testing.T) {
	t.Parallel()
	analysistest.Run(t, analysistest.TestData()+"/src/a", writeboundary.Analyzer, "./...")
}
