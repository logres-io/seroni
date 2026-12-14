package gorecover_test

import (
	"testing"

	"golang.org/x/tools/go/analysis/analysistest"

	"tarva.logres.io/go/cmd/tarvavet/gorecover"
)

func TestGoRecover(t *testing.T) {
	t.Parallel()
	analysistest.Run(t, analysistest.TestData()+"/src/a", gorecover.Analyzer, "./...")
}
