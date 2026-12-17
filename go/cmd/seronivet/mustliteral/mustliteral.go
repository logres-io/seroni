// Package mustliteral is the seronivet analyzer for the framework's Must... functions. Must... is for
// literals in source: its argument must be a constant, and the constant must be accepted by the
// matching Parse... function, which this analyzer runs at lint time. A misspelt literal is then
// reported in the editor and in CI instead of panicking when the package initialises.
package mustliteral

import (
	"go/ast"
	"go/constant"
	"go/types"
	"strings"

	"golang.org/x/tools/go/analysis"
	"golang.org/x/tools/go/analysis/passes/inspect"
	"golang.org/x/tools/go/ast/inspector"
)

// Analyzer reports framework Must... calls whose argument is not a constant, or is a constant the
// matching Parse... function refuses.
var Analyzer = &analysis.Analyzer{
	Name:     "mustliteral",
	Doc:      "check that the arguments of the framework's Must... functions are valid literals",
	Requires: []*analysis.Analyzer{inspect.Analyzer},
	Run:      run,
}

// frameworkPrefix is the module path of the framework; Must... functions elsewhere are ignored.
const frameworkPrefix = "seroni.logres.io/go"

func run(pass *analysis.Pass) (any, error) {
	ins, ok := pass.ResultOf[inspect.Analyzer].(*inspector.Inspector)
	if !ok {
		return nil, nil
	}
	ins.Preorder([]ast.Node{(*ast.CallExpr)(nil)}, func(n ast.Node) {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return
		}
		fn := callee(pass, call)
		if fn == nil || fn.Pkg() == nil || !strings.HasPrefix(fn.Name(), "Must") {
			return
		}
		sig, ok := fn.Type().(*types.Signature)
		if !ok || sig.Recv() != nil {
			return // only package-level Must... string constructors, not methods like MustWithRule
		}
		path := fn.Pkg().Path()
		if path != frameworkPrefix && !strings.HasPrefix(path, frameworkPrefix+"/") {
			return
		}
		if pass.Pkg.Path() == path || pass.Pkg.Path() == path+"_test" {
			return // the declaring package and its own tests (which test Must itself) are exempt
		}
		if strings.HasSuffix(pass.Fset.Position(call.Pos()).Filename, "_test.go") {
			return // tests build fixtures from vectors; a bad value panics in the test at once
		}
		full := path + "." + fn.Name()
		switch len(call.Args) {
		case 1:
			if sig.Params().Len() != 1 || sig.Params().At(0).Type().String() != "string" {
				return
			}
			check, known := checks[full]
			if !known {
				pass.Reportf(call.Pos(), "seronivet does not know how to check %s; add it to cmd/seronivet/mustliteral/checks.go", full)
				return
			}
			tv, ok := pass.TypesInfo.Types[call.Args[0]]
			if !ok || tv.Value == nil || tv.Value.Kind() != constant.String {
				pass.Reportf(call.Args[0].Pos(), "%s takes a string literal; use the Parse function for values known only at run time", fn.Name())
				return
			}
			if err := check(constant.StringVal(tv.Value)); err != nil {
				pass.Reportf(call.Args[0].Pos(), "%s: %v", fn.Name(), err)
			}
		case 2:
			check2, known := checks2[full]
			if !known {
				return
			}
			tv0, ok0 := pass.TypesInfo.Types[call.Args[0]]
			tv1, ok1 := pass.TypesInfo.Types[call.Args[1]]
			if !ok0 || tv0.Value == nil || tv0.Value.Kind() != constant.String {
				pass.Reportf(call.Args[0].Pos(), "%s takes string literals; use the Parse function for values known only at run time", fn.Name())
				return
			}
			if !ok1 || tv1.Value == nil || tv1.Value.Kind() != constant.String {
				pass.Reportf(call.Args[1].Pos(), "%s takes string literals; use the Parse function for values known only at run time", fn.Name())
				return
			}
			if err := check2(constant.StringVal(tv0.Value), constant.StringVal(tv1.Value)); err != nil {
				pass.Reportf(call.Pos(), "%s: %v", fn.Name(), err)
			}
		}
	})
	return nil, nil
}

func callee(pass *analysis.Pass, call *ast.CallExpr) *types.Func {
	var id *ast.Ident
	switch f := ast.Unparen(call.Fun).(type) {
	case *ast.Ident:
		id = f
	case *ast.SelectorExpr:
		id = f.Sel
	case *ast.IndexExpr:
		if sel, ok := f.X.(*ast.SelectorExpr); ok {
			id = sel.Sel
		} else if i, ok := f.X.(*ast.Ident); ok {
			id = i
		}
	default:
		return nil
	}
	if id == nil {
		return nil
	}
	fn, _ := pass.TypesInfo.Uses[id].(*types.Func)
	return fn
}
