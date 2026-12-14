package versioncheck_test

import (
	"testing"

	"golang.org/x/tools/go/analysis/analysistest"

	"tarva.logres.io/go/cmd/tarvavet/versioncheck"
)

func TestVersionCheck(t *testing.T) {
	t.Parallel()
	analysistest.Run(t, analysistest.TestData()+"/src/a", versioncheck.Analyzer, "./...")
}
