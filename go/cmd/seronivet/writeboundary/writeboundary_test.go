package writeboundary_test

import (
	"testing"

	"golang.org/x/tools/go/analysis/analysistest"

	"seroni.logres.io/go/cmd/seronivet/writeboundary"
)

func TestWriteBoundary(t *testing.T) {
	t.Parallel()
	analysistest.Run(t, analysistest.TestData()+"/src/a", writeboundary.Analyzer, "./...")
}
