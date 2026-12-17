// Package logctx is the seronivet analyzer for log calls that leave out the context. A log line takes
// its trace id, its span id and the Context's fields from the context it is logged with (tracing
// contract section 9), so a function that has a context logs with it: log.InfoContext(ctx, ...),
// not log.Info(...).
package logctx

import (
	"go/ast"
	"go/types"
	"slices"
	"strings"

	"golang.org/x/tools/go/analysis"
	"golang.org/x/tools/go/analysis/passes/inspect"
	"golang.org/x/tools/go/ast/inspector"
)

// Analyzer reports a slog Debug, Info, Warn or Error call, on a logger or the package, made
// directly inside a function that has a named context.Context or *http.Request parameter. A call
// inside a function literal without such a parameter is not reported: the literal may run long
// after the context it could see has ended.
var Analyzer = &analysis.Analyzer{
	Name:     "logctx",
	Doc:      "check that a function with a context logs with it",
	Requires: []*analysis.Analyzer{inspect.Analyzer},
	Run:      run,
}

var plain = map[string]bool{"Debug": true, "Info": true, "Warn": true, "Error": true}

func run(pass *analysis.Pass) (any, error) {
	ins, ok := pass.ResultOf[inspect.Analyzer].(*inspector.Inspector)
	if !ok {
		return nil, nil
	}
	ins.WithStack([]ast.Node{(*ast.CallExpr)(nil)}, func(n ast.Node, push bool, stack []ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok || !push {
			return true
		}
		sel, ok := ast.Unparen(call.Fun).(*ast.SelectorExpr)
		if !ok || !plain[sel.Sel.Name] {
			return true
		}
		fn, _ := pass.TypesInfo.Uses[sel.Sel].(*types.Func)
		if fn == nil || fn.Pkg() == nil || fn.Pkg().Path() != "log/slog" {
			return true
		}
		if strings.HasSuffix(pass.Fset.Position(call.Pos()).Filename, "_test.go") {
			return true
		}
		ctx := contextOf(pass, stack)
		if ctx == "" {
			return true
		}
		pass.Report(analysis.Diagnostic{
			Pos:     sel.Sel.Pos(),
			End:     call.Lparen + 1,
			Message: "log call without the context: use " + sel.Sel.Name + "Context(" + ctx + ", ...) so the line carries its trace and Context fields",
			SuggestedFixes: []analysis.SuggestedFix{{
				Message:   "log with " + ctx,
				TextEdits: []analysis.TextEdit{{Pos: sel.Sel.Pos(), End: call.Lparen + 1, NewText: []byte(sel.Sel.Name + "Context(" + ctx + ", ")}},
			}},
		})
		return true
	})
	return nil, nil
}

// contextOf names the context expression of the innermost function around the call: a named
// context.Context parameter if present, else a named *net/http.Request parameter as
// "<name>.Context()", or "" when that function has neither (or only blank ones).
func contextOf(pass *analysis.Pass, stack []ast.Node) string {
	for _, node := range slices.Backward(stack) {
		var ft *ast.FuncType
		switch f := node.(type) {
		case *ast.FuncDecl:
			ft = f.Type
		case *ast.FuncLit:
			ft = f.Type
		default:
			continue
		}
		if ft.Params == nil {
			return ""
		}
		reqCtx := ""
		for _, field := range ft.Params.List {
			t := pass.TypesInfo.TypeOf(field.Type)
			if t == nil {
				continue
			}
			if t.String() == "context.Context" {
				for _, name := range field.Names {
					if name.Name != "_" {
						return name.Name
					}
				}
			}
			if reqCtx == "" && isHTTPRequest(t) {
				for _, name := range field.Names {
					if name.Name != "_" {
						reqCtx = name.Name + ".Context()"
						break
					}
				}
			}
		}
		return reqCtx
	}
	return ""
}

func isHTTPRequest(t types.Type) bool {
	ptr, ok := t.(*types.Pointer)
	if !ok {
		return false
	}
	named, ok := ptr.Elem().(*types.Named)
	return ok && named.Obj() != nil && named.Obj().Pkg() != nil &&
		named.Obj().Pkg().Path() == "net/http" && named.Obj().Name() == "Request"
}
