package logctx_test

import (
	"testing"

	"golang.org/x/tools/go/analysis/analysistest"

	"tarva.logres.io/go/cmd/tarvavet/logctx"
)

func TestLogCtx(t *testing.T) {
	t.Parallel()
	analysistest.Run(t, analysistest.TestData()+"/src/a", logctx.Analyzer, "./...")
}
