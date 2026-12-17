// Package workflowdet is the seronivet analyzer checking durable workflow state handlers for direct
// wall-clock (time.Now) or global random (math/rand, math/rand/v2) calls. Workflow handlers must
// read time from s.Now() (the application's injected clock) so tests can time-travel sleeps and
// timeouts deterministically (docs/contracts/workflows.md section 12).
package workflowdet

import (
	"go/ast"
	"go/types"
	"strings"

	"golang.org/x/tools/go/analysis"
	"golang.org/x/tools/go/analysis/passes/inspect"
	"golang.org/x/tools/go/ast/inspector"
)

// Analyzer reports time.Now and global math/rand calls inside workflow state handlers.
var Analyzer = &analysis.Analyzer{
	Name:     "workflowdet",
	Doc:      "check that workflow state handlers use s.Now() instead of time.Now() and avoid global math/rand",
	Requires: []*analysis.Analyzer{inspect.Analyzer},
	Run:      run,
}

const workflowPkg = "seroni.logres.io/go/workflow"

func run(pass *analysis.Pass) (any, error) {
	ins, ok := pass.ResultOf[inspect.Analyzer].(*inspector.Inspector)
	if !ok {
		return nil, nil
	}
	ins.Preorder([]ast.Node{(*ast.FuncDecl)(nil), (*ast.FuncLit)(nil)}, func(n ast.Node) {
		var body *ast.BlockStmt
		var sig *types.Signature
		switch f := n.(type) {
		case *ast.FuncDecl:
			if f.Body == nil {
				return
			}
			obj, ok := pass.TypesInfo.Defs[f.Name].(*types.Func)
			if !ok {
				return
			}
			sig, _ = obj.Type().(*types.Signature)
			body = f.Body
		case *ast.FuncLit:
			if f.Body == nil {
				return
			}
			sig, _ = pass.TypesInfo.TypeOf(f).(*types.Signature)
			body = f.Body
		}
		if sig == nil || body == nil || !isWorkflowHandler(sig) {
			return
		}
		if strings.HasSuffix(pass.Fset.Position(body.Pos()).Filename, "_test.go") {
			return
		}
		ast.Inspect(body, func(node ast.Node) bool {
			if _, isLit := node.(*ast.FuncLit); isLit && node != body {
				return false
			}
			call, ok := node.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			fn, ok := pass.TypesInfo.Uses[sel.Sel].(*types.Func)
			if !ok || fn.Pkg() == nil {
				return true
			}
			pkgPath := fn.Pkg().Path()
			switch {
			case pkgPath == "time" && fn.Name() == "Now":
				pass.Reportf(call.Pos(), "workflow state handler must not call time.Now(); use s.Now() from the injected clock")
			case (pkgPath == "math/rand" || pkgPath == "math/rand/v2") && fn.Signature().Recv() == nil:
				pass.Reportf(call.Pos(), "workflow state handler must not call %s.%s(); inject a seeded random source instead", pkgPath, fn.Name())
			}
			return true
		})
	})
	return nil, nil
}

func isWorkflowHandler(sig *types.Signature) bool {
	for v := range sig.Params().Variables() {
		t := v.Type()
		if ptr, ok := t.(*types.Pointer); ok {
			t = ptr.Elem()
		}
		named, ok := t.(*types.Named)
		if !ok || named.Obj() == nil || named.Obj().Pkg() == nil {
			continue
		}
		if named.Obj().Pkg().Path() != workflowPkg {
			continue
		}
		switch named.Obj().Name() {
		case "TxContext", "ExternalContext", "SignalContext", "RunMeta":
			return true
		}
	}
	return false
}
