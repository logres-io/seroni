package versioncheck_test

import (
	"testing"

	"golang.org/x/tools/go/analysis/analysistest"

	"seroni.logres.io/go/cmd/seronivet/versioncheck"
)

func TestVersionCheck(t *testing.T) {
	t.Parallel()
	analysistest.Run(t, analysistest.TestData()+"/src/a", versioncheck.Analyzer, "./...")
}
