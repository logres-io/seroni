package opparams_test

import (
	"testing"

	"golang.org/x/tools/go/analysis/analysistest"

	"seroni.logres.io/go/cmd/seronivet/opparams"
)

func TestOpParams(t *testing.T) {
	t.Parallel()
	analysistest.Run(t, analysistest.TestData()+"/src/a", opparams.Analyzer, "./...")
}
