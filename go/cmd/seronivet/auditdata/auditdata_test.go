package auditdata_test

import (
	"testing"

	"golang.org/x/tools/go/analysis/analysistest"

	"seroni.logres.io/go/cmd/seronivet/auditdata"
)

func TestAuditData(t *testing.T) {
	t.Parallel()
	analysistest.Run(t, analysistest.TestData()+"/src/a", auditdata.Analyzer, "./...")
}
