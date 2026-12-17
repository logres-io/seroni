// Package gorecover is the seronivet analyzer that ensures goroutines launched in application code
// (via go statements or errgroup.Group.Go) install a defer with recover(), so a panic inside a
// spawned goroutine cannot crash the whole multi-tenant process.
package gorecover

import (
	"go/ast"
	"go/types"
	"strings"

	"golang.org/x/tools/go/analysis"
	"golang.org/x/tools/go/analysis/passes/inspect"
	"golang.org/x/tools/go/ast/inspector"
)

// Analyzer reports go statements and (*errgroup.Group).Go calls in application packages whose
// goroutine body does not defer a recover() call. Framework packages and tests are exempt.
var Analyzer = &analysis.Analyzer{
	Name:     "gorecover",
	Doc:      "check that application goroutines defer recover()",
	Requires: []*analysis.Analyzer{inspect.Analyzer},
	Run:      run,
}

const frameworkPrefix = "seroni.logres.io/go"

func run(pass *analysis.Pass) (any, error) {
	if pass.Pkg.Path() == frameworkPrefix || strings.HasPrefix(pass.Pkg.Path(), frameworkPrefix+"/") {
		return nil, nil // framework runtime internals manage their own lifecycle and recovery
	}
	ins, ok := pass.ResultOf[inspect.Analyzer].(*inspector.Inspector)
	if !ok {
		return nil, nil
	}
	funcs := collectFuncs(pass, ins)
	ins.Preorder([]ast.Node{(*ast.GoStmt)(nil), (*ast.CallExpr)(nil)}, func(n ast.Node) {
		if strings.HasSuffix(pass.Fset.Position(n.Pos()).Filename, "_test.go") {
			return
		}
		switch node := n.(type) {
		case *ast.GoStmt:
			if !callHasRecover(pass, node.Call.Fun, funcs) {
				pass.Reportf(node.Pos(), "goroutine lacks defer recover(): an unrecovered panic crashes the whole process")
			}
		case *ast.CallExpr:
			if len(node.Args) == 1 && isErrgroupGo(pass, node) {
				if !callHasRecover(pass, node.Args[0], funcs) {
					pass.Reportf(node.Pos(), "errgroup.Group.Go callback lacks defer recover(): an unrecovered panic crashes the whole process")
				}
			}
		}
	})
	return nil, nil
}

func collectFuncs(pass *analysis.Pass, ins *inspector.Inspector) map[*types.Func]*ast.FuncDecl {
	out := map[*types.Func]*ast.FuncDecl{}
	ins.Preorder([]ast.Node{(*ast.FuncDecl)(nil)}, func(n ast.Node) {
		fd, ok := n.(*ast.FuncDecl)
		if !ok || fd.Body == nil {
			return
		}
		if fn, ok := pass.TypesInfo.Defs[fd.Name].(*types.Func); ok {
			out[fn] = fd
		}
	})
	return out
}

func isErrgroupGo(pass *analysis.Pass, call *ast.CallExpr) bool {
	sel, ok := ast.Unparen(call.Fun).(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != "Go" {
		return false
	}
	fn, ok := pass.TypesInfo.Uses[sel.Sel].(*types.Func)
	if !ok || fn.Pkg() == nil || fn.Pkg().Path() != "golang.org/x/sync/errgroup" {
		return false
	}
	recv := fn.Type().(*types.Signature).Recv()
	if recv == nil {
		return false
	}
	t := recv.Type()
	if ptr, ok := t.(*types.Pointer); ok {
		t = ptr.Elem()
	}
	named, ok := t.(*types.Named)
	return ok && named.Obj() != nil && named.Obj().Name() == "Group"
}

func callHasRecover(pass *analysis.Pass, target ast.Expr, funcs map[*types.Func]*ast.FuncDecl) bool {
	switch e := ast.Unparen(target).(type) {
	case *ast.FuncLit:
		return bodyDefersRecover(pass, e.Body, funcs)
	case *ast.Ident:
		if fn, ok := pass.TypesInfo.Uses[e].(*types.Func); ok {
			if fd := funcs[fn]; fd != nil {
				return bodyDefersRecover(pass, fd.Body, funcs)
			}
		}
	case *ast.SelectorExpr:
		if fn, ok := pass.TypesInfo.Uses[e.Sel].(*types.Func); ok {
			if fd := funcs[fn]; fd != nil {
				return bodyDefersRecover(pass, fd.Body, funcs)
			}
		}
	}
	return false
}

func bodyDefersRecover(pass *analysis.Pass, body *ast.BlockStmt, funcs map[*types.Func]*ast.FuncDecl) bool {
	if body == nil {
		return false
	}
	found := false
	ast.Inspect(body, func(n ast.Node) bool {
		if found {
			return false
		}
		if _, isLit := n.(*ast.FuncLit); isLit && n != body {
			return false
		}
		ds, ok := n.(*ast.DeferStmt)
		if !ok {
			return true
		}
		if exprCallsRecover(pass, ds.Call.Fun, funcs) {
			found = true
			return false
		}
		return true
	})
	return found
}

func exprCallsRecover(pass *analysis.Pass, fun ast.Expr, funcs map[*types.Func]*ast.FuncDecl) bool {
	switch e := ast.Unparen(fun).(type) {
	case *ast.Ident:
		if b, ok := pass.TypesInfo.Uses[e].(*types.Builtin); ok && b.Name() == "recover" {
			return true
		}
		if fn, ok := pass.TypesInfo.Uses[e].(*types.Func); ok {
			if fd := funcs[fn]; fd != nil {
				return blockCallsBuiltinRecover(pass, fd.Body)
			}
		}
	case *ast.SelectorExpr:
		if fn, ok := pass.TypesInfo.Uses[e.Sel].(*types.Func); ok {
			if fd := funcs[fn]; fd != nil {
				return blockCallsBuiltinRecover(pass, fd.Body)
			}
		}
	case *ast.FuncLit:
		return blockCallsBuiltinRecover(pass, e.Body)
	}
	return false
}

func blockCallsBuiltinRecover(pass *analysis.Pass, body *ast.BlockStmt) bool {
	if body == nil {
		return false
	}
	found := false
	ast.Inspect(body, func(n ast.Node) bool {
		if found {
			return false
		}
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		id, ok := ast.Unparen(call.Fun).(*ast.Ident)
		if !ok {
			return true
		}
		if b, ok := pass.TypesInfo.Uses[id].(*types.Builtin); ok && b.Name() == "recover" {
			found = true
			return false
		}
		return true
	})
	return found
}
