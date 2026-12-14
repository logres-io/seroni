// Command fwvet runs the framework's analyzers: checks Go's compiler cannot make, run at lint
// time (docs/go/design.md section 1.7). Use it with go vet:
//
//	go build -o bin/fwvet ./cmd/fwvet && go vet -vettool=$(pwd)/bin/fwvet ./...
//
// Analyzers:
//
//   - mustliteral: the argument of a framework Must... function (fw.MustClientID,
//     fw.MustPermission, ...) is a constant that its Parse... function accepts.
//   - logctx: a function that has a context or *http.Request logs with it (log.InfoContext(ctx, ...)),
//     so the line carries its trace id and the Context's fields.
//   - nosink: revealed secrets, protected PII values and signed URLs do not reach logs, errors or
//     trace spans.
//   - writeboundary: HTTP handlers and usecase Execute methods do not write directly to PostgreSQL.
//   - opparams: typed HTTP parameters read with Value(in.Params) are declared on the bound Operation.
//   - gorecover: application goroutines (go / errgroup.Group.Go) install defer recover().
//   - workflowdet: workflow state handlers use s.Now() instead of time.Now() and avoid global math/rand.
//   - versioncheck: Repository Update and Delete methods honor their usecase.VersionCheck parameter.
package main

import (
	"golang.org/x/tools/go/analysis/unitchecker"

	"tarva.logres.io/go/cmd/tarvavet/gorecover"
	"tarva.logres.io/go/cmd/tarvavet/logctx"
	"tarva.logres.io/go/cmd/tarvavet/mustliteral"
	"tarva.logres.io/go/cmd/tarvavet/nosink"
	"tarva.logres.io/go/cmd/tarvavet/opparams"
	"tarva.logres.io/go/cmd/tarvavet/versioncheck"
	"tarva.logres.io/go/cmd/tarvavet/workflowdet"
	"tarva.logres.io/go/cmd/tarvavet/writeboundary"
)

func main() {
	unitchecker.Main(
		mustliteral.Analyzer,
		logctx.Analyzer,
		nosink.Analyzer,
		writeboundary.Analyzer,
		opparams.Analyzer,
		gorecover.Analyzer,
		workflowdet.Analyzer,
		versioncheck.Analyzer,
	)
}
