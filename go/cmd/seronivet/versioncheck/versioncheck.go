// Package versioncheck is the seronivet analyzer checking that usecase.Repository Update and Delete
// methods honor their usecase.VersionCheck parameter instead of discarding it.
package versioncheck

import (
	"go/ast"
	"go/types"
	"strings"

	"golang.org/x/tools/go/analysis"
	"golang.org/x/tools/go/analysis/passes/inspect"
	"golang.org/x/tools/go/ast/inspector"
)

// Analyzer reports Repository.Update and Repository.Delete methods that touch pgx.Tx while
// ignoring their usecase.VersionCheck parameter (or using Next without Expected).
var Analyzer = &analysis.Analyzer{
	Name:     "versioncheck",
	Doc:      "check that Repository Update and Delete methods honor usecase.VersionCheck",
	Requires: []*analysis.Analyzer{inspect.Analyzer},
	Run:      run,
}

const frameworkPrefix = "seroni.logres.io/go"

func run(pass *analysis.Pass) (any, error) {
	ins, ok := pass.ResultOf[inspect.Analyzer].(*inspector.Inspector)
	if !ok {
		return nil, nil
	}
	ins.Preorder([]ast.Node{(*ast.FuncDecl)(nil)}, func(n ast.Node) {
		f, ok := n.(*ast.FuncDecl)
		if !ok || f.Recv == nil || f.Body == nil {
			return
		}
		method := f.Name.Name
		if method != "Update" && method != "Delete" {
			return
		}
		if strings.HasSuffix(pass.Fset.Position(f.Body.Pos()).Filename, "_test.go") {
			return
		}
		obj, ok := pass.TypesInfo.Defs[f.Name].(*types.Func)
		if !ok {
			return
		}
		sig, ok := obj.Type().(*types.Signature)
		if !ok || !isRepoWriteSig(sig) {
			return
		}

		// Skip refusal stubs (for example Delete methods that reject deletion with an error)
		// that never touch the pgx.Tx parameter.
		txVar := sig.Params().At(1)
		if !paramUsed(pass, f.Body, txVar) {
			return
		}

		vVar := sig.Params().At(4)
		if vVar.Name() == "" || vVar.Name() == "_" {
			pass.Reportf(f.Name.Pos(), "Repository.%s ignores usecase.VersionCheck; guard the SQL write with WHERE ... AND version = v.Expected", method)
			return
		}

		usedWhole, usedExpected, usedNext := inspectVersionUse(pass, f.Body, vVar)
		if usedWhole || usedExpected {
			return
		}
		if usedNext {
			pass.Reportf(f.Name.Pos(), "Repository.%s uses VersionCheck.Next without VersionCheck.Expected; guard the SQL write with WHERE ... AND version = v.Expected", method)
			return
		}
		pass.Reportf(f.Name.Pos(), "Repository.%s ignores usecase.VersionCheck; guard the SQL write with WHERE ... AND version = v.Expected", method)
	})
	return nil, nil
}

// isRepoWriteSig matches (context.Context, pgx.Tx, fw.ClientID, A, usecase.VersionCheck) (int64, error).
func isRepoWriteSig(sig *types.Signature) bool {
	params := sig.Params()
	results := sig.Results()
	if params.Len() != 5 || results.Len() != 2 {
		return false
	}
	return params.At(0).Type().String() == "context.Context" &&
		namedTypePath(params.At(1).Type()) == "github.com/jackc/pgx/v5.Tx" &&
		namedTypePath(params.At(2).Type()) == frameworkPrefix+"/fw.ClientID" &&
		namedTypePath(params.At(4).Type()) == frameworkPrefix+"/usecase.VersionCheck" &&
		results.At(0).Type().String() == "int64" &&
		results.At(1).Type().String() == "error"
}

func paramUsed(pass *analysis.Pass, body *ast.BlockStmt, target *types.Var) bool {
	if target.Name() == "" || target.Name() == "_" {
		return false
	}
	found := false
	ast.Inspect(body, func(node ast.Node) bool {
		if found {
			return false
		}
		if assign, ok := node.(*ast.AssignStmt); ok && isBlankDiscard(assign) {
			return false
		}
		if id, ok := node.(*ast.Ident); ok && pass.TypesInfo.Uses[id] == target {
			found = true
			return false
		}
		return true
	})
	return found
}

func inspectVersionUse(pass *analysis.Pass, body *ast.BlockStmt, target *types.Var) (usedWhole, usedExpected, usedNext bool) {
	var walk func(node ast.Node)
	walk = func(node ast.Node) {
		if node == nil {
			return
		}
		if assign, ok := node.(*ast.AssignStmt); ok && isBlankDiscard(assign) {
			return
		}
		if sel, ok := node.(*ast.SelectorExpr); ok {
			if id, ok := ast.Unparen(sel.X).(*ast.Ident); ok && pass.TypesInfo.Uses[id] == target {
				switch sel.Sel.Name {
				case "Expected":
					usedExpected = true
				case "Next":
					usedNext = true
				default:
					usedWhole = true
				}
				return
			}
		}
		if id, ok := node.(*ast.Ident); ok && pass.TypesInfo.Uses[id] == target {
			usedWhole = true
			return
		}
		ast.Inspect(node, func(child ast.Node) bool {
			if child == node || child == nil {
				return true
			}
			walk(child)
			return false
		})
	}
	walk(body)
	return usedWhole, usedExpected, usedNext
}

func isBlankDiscard(assign *ast.AssignStmt) bool {
	if len(assign.Lhs) == 0 {
		return false
	}
	for _, lhs := range assign.Lhs {
		id, ok := lhs.(*ast.Ident)
		if !ok || id.Name != "_" {
			return false
		}
	}
	return true
}

func namedTypePath(t types.Type) string {
	if t == nil {
		return ""
	}
	if ptr, ok := t.(*types.Pointer); ok {
		t = ptr.Elem()
	}
	named, ok := t.(*types.Named)
	if !ok || named.Obj() == nil || named.Obj().Pkg() == nil {
		return ""
	}
	return named.Obj().Pkg().Path() + "." + named.Obj().Name()
}
