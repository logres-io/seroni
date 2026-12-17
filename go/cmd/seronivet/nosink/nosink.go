// Package nosink is the seronivet analyzer that keeps revealed secrets, protected PII values and
// signed URLs out of logs, errors and trace spans.
package nosink

import (
	"go/ast"
	"go/types"
	"strings"

	"golang.org/x/tools/go/analysis"
	"golang.org/x/tools/go/analysis/passes/inspect"
	"golang.org/x/tools/go/ast/inspector"
)

// Analyzer reports passing a config.Secret.Reveal(), protect.Value.Reveal() or
// objectstore.SignedURL.URL value — directly or via a local variable — into slog, fmt error/print
// calls, errors.New, trace spans/attributes, or framework error constructors.
var Analyzer = &analysis.Analyzer{
	Name:     "nosink",
	Doc:      "check that revealed secrets, protected values and signed URLs do not reach logs, errors or traces",
	Requires: []*analysis.Analyzer{inspect.Analyzer},
	Run:      run,
}

const frameworkPrefix = "seroni.logres.io/go"

var exemptPkgs = map[string]bool{
	frameworkPrefix + "/config":      true,
	frameworkPrefix + "/protect":     true,
	frameworkPrefix + "/objectstore": true,
	frameworkPrefix + "/doclinks":    true,
}

var sinkFuncs = map[string]map[string]bool{
	"log/slog": {
		"Debug": true, "Info": true, "Warn": true, "Error": true,
		"DebugContext": true, "InfoContext": true, "WarnContext": true, "ErrorContext": true,
		"Log": true, "LogAttrs": true, "String": true, "Any": true, "With": true,
	},
	"fmt": {
		"Errorf": true, "Print": true, "Printf": true, "Println": true,
		"Fprint": true, "Fprintf": true, "Fprintln": true,
	},
	"errors": {
		"New": true,
	},
	frameworkPrefix + "/trace": {
		"String": true, "FailWith": true, "SetAttr": true, "Event": true, "Start": true, "StartKind": true,
	},
	frameworkPrefix + "/usecase": {
		"Validation": true, "BusinessRule": true, "NotFound": true, "Unauthorized": true,
		"Forbidden": true, "Conflict": true, "Concurrency": true, "Internal": true, "ExternalFailure": true,
	},
	frameworkPrefix + "/httpfw": {
		"NewError": true, "Validation": true, "NotFound": true, "Unauthorized": true,
		"Forbidden": true, "Conflict": true, "Internal": true,
	},
}

func run(pass *analysis.Pass) (any, error) {
	if exemptPkgs[pass.Pkg.Path()] {
		return nil, nil
	}
	ins, ok := pass.ResultOf[inspect.Analyzer].(*inspector.Inspector)
	if !ok {
		return nil, nil
	}
	ins.Preorder([]ast.Node{(*ast.FuncDecl)(nil), (*ast.FuncLit)(nil)}, func(n ast.Node) {
		var body *ast.BlockStmt
		switch f := n.(type) {
		case *ast.FuncDecl:
			body = f.Body
		case *ast.FuncLit:
			body = f.Body
		}
		if body == nil || strings.HasSuffix(pass.Fset.Position(body.Pos()).Filename, "_test.go") {
			return
		}
		checkBody(pass, body)
	})
	return nil, nil
}

func checkBody(pass *analysis.Pass, body *ast.BlockStmt) {
	tainted := collectTainted(pass, body)
	ast.Inspect(body, func(n ast.Node) bool {
		if _, isLit := n.(*ast.FuncLit); isLit && n != body {
			return false // checked on its own visit
		}
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sinkName := unsafeSink(pass, call)
		if sinkName == "" {
			return true
		}
		for _, arg := range call.Args {
			if inner, ok := ast.Unparen(arg).(*ast.CallExpr); ok && unsafeSink(pass, inner) != "" {
				continue // the inner sink call reports the exact argument
			}
			if src := sensitiveSource(pass, arg, tainted); src != "" {
				pass.Reportf(arg.Pos(), "sensitive value (%s) must not be passed to %s", src, sinkName)
			}
		}
		return true
	})
}

func collectTainted(pass *analysis.Pass, body *ast.BlockStmt) map[*types.Var]string {
	tainted := map[*types.Var]string{}
	// Two passes catch chained local assignments (a := sec.Reveal(); b := a).
	for range 3 {
		changed := false
		ast.Inspect(body, func(n ast.Node) bool {
			if _, isLit := n.(*ast.FuncLit); isLit {
				return false
			}
			switch s := n.(type) {
			case *ast.AssignStmt:
				for i, lhs := range s.Lhs {
					if i >= len(s.Rhs) {
						break
					}
					id, ok := lhs.(*ast.Ident)
					if !ok || id.Name == "_" {
						continue
					}
					v, ok := pass.TypesInfo.ObjectOf(id).(*types.Var)
					if !ok || tainted[v] != "" {
						continue
					}
					if src := sensitiveSource(pass, s.Rhs[i], tainted); src != "" {
						tainted[v] = src
						changed = true
					}
				}
			case *ast.ValueSpec:
				for i, name := range s.Names {
					if i >= len(s.Values) || name.Name == "_" {
						continue
					}
					v, ok := pass.TypesInfo.ObjectOf(name).(*types.Var)
					if !ok || tainted[v] != "" {
						continue
					}
					if src := sensitiveSource(pass, s.Values[i], tainted); src != "" {
						tainted[v] = src
						changed = true
					}
				}
			}
			return true
		})
		if !changed {
			break
		}
	}
	return tainted
}

func sensitiveSource(pass *analysis.Pass, expr ast.Expr, tainted map[*types.Var]string) string {
	if expr == nil {
		return ""
	}
	switch e := ast.Unparen(expr).(type) {
	case *ast.Ident:
		if v, ok := pass.TypesInfo.Uses[e].(*types.Var); ok {
			return tainted[v]
		}
		return ""
	case *ast.SelectorExpr:
		return directSensitiveField(pass, e)
	case *ast.BinaryExpr:
		if src := sensitiveSource(pass, e.X, tainted); src != "" {
			return src
		}
		return sensitiveSource(pass, e.Y, tainted)
	case *ast.SliceExpr:
		return sensitiveSource(pass, e.X, tainted)
	case *ast.IndexExpr:
		return sensitiveSource(pass, e.X, tainted)
	case *ast.UnaryExpr:
		return sensitiveSource(pass, e.X, tainted)
	case *ast.CallExpr:
		if src := directSensitiveCall(pass, e); src != "" {
			return src
		}
		if isValuePreservingCall(pass, e) {
			for _, arg := range e.Args {
				if src := sensitiveSource(pass, arg, tainted); src != "" {
					return src
				}
			}
		}
		return ""
	default:
		return ""
	}
}

// isValuePreservingCall reports whether a call's return value carries its argument text (type
// conversions like string(x)/[]byte(x), fmt.Sprint*, strings.*, bytes.*, slog.String/Any,
// trace.String), as opposed to a call that consumes a secret to produce an unrelated result
// (an HTTP response, a SHA-256 digest, a status code).
func isValuePreservingCall(pass *analysis.Pass, call *ast.CallExpr) bool {
	if tv, ok := pass.TypesInfo.Types[call.Fun]; ok && tv.IsType() {
		return true // type conversion: string(b), []byte(s), MyString(s)
	}
	sel, ok := ast.Unparen(call.Fun).(*ast.SelectorExpr)
	if !ok {
		return false
	}
	fn, ok := pass.TypesInfo.Uses[sel.Sel].(*types.Func)
	if !ok || fn.Pkg() == nil {
		return false
	}
	switch fn.Pkg().Path() {
	case "strings", "bytes":
		return true
	case "fmt":
		return fn.Name() == "Sprint" || fn.Name() == "Sprintf" || fn.Name() == "Sprintln"
	case "net/url":
		return fn.Name() == "QueryEscape" || fn.Name() == "PathEscape"
	case "log/slog":
		return fn.Name() == "String" || fn.Name() == "Any"
	case frameworkPrefix + "/trace":
		return fn.Name() == "String"
	}
	return false
}

func directSensitiveCall(pass *analysis.Pass, call *ast.CallExpr) string {
	sel, ok := ast.Unparen(call.Fun).(*ast.SelectorExpr)
	if !ok {
		return ""
	}
	fn, ok := pass.TypesInfo.Uses[sel.Sel].(*types.Func)
	if !ok || fn.Pkg() == nil {
		return ""
	}
	recv := fn.Type().(*types.Signature).Recv()
	if recv == nil {
		return ""
	}
	switch sel.Sel.Name {
	case "Reveal":
		switch namedTypePath(recv.Type()) {
		case frameworkPrefix + "/config.Secret":
			return "config.Secret.Reveal"
		case frameworkPrefix + "/protect.Value":
			return "protect.Value.Reveal"
		}
	case "URL":
		if namedTypePath(recv.Type()) == frameworkPrefix+"/doclinks.Link" {
			return "doclinks.Link.URL"
		}
	}
	return ""
}

func directSensitiveField(pass *analysis.Pass, sel *ast.SelectorExpr) string {
	if sel.Sel.Name != "URL" {
		return ""
	}
	t := pass.TypesInfo.TypeOf(sel.X)
	if namedTypePath(t) == frameworkPrefix+"/objectstore.SignedURL" {
		return "objectstore.SignedURL.URL"
	}
	return ""
}

func unsafeSink(pass *analysis.Pass, call *ast.CallExpr) string {
	sel, ok := ast.Unparen(call.Fun).(*ast.SelectorExpr)
	if !ok {
		return ""
	}
	fn, ok := pass.TypesInfo.Uses[sel.Sel].(*types.Func)
	if !ok || fn.Pkg() == nil {
		return ""
	}
	pkg := fn.Pkg().Path()
	methods := sinkFuncs[pkg]
	if !methods[fn.Name()] {
		return ""
	}
	return fn.Pkg().Name() + "." + fn.Name()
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
