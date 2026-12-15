package workflowdet_test

import (
	"testing"

	"golang.org/x/tools/go/analysis/analysistest"

	"seroni.logres.io/go/cmd/seronivet/workflowdet"
)

func TestWorkflowDeterminismAnalyzer(t *testing.T) {
	t.Parallel()
	analysistest.Run(t, analysistest.TestData(), workflowdet.Analyzer, "a")
}
