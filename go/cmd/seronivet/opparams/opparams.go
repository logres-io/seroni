// Package opparams is the seronivet analyzer that checks typed HTTP parameters: every PathParam,
// QueryParam, OptionalQuery or ListQuery whose Value(in.Params) is called inside a handler bound
// with httpfw.Handle must be declared on that operation via .Path(...) or .Query(...), catching
// request-time panics at lint time.
package opparams

import (
	"go/ast"
	"go/constant"
	"go/types"
	"strings"

	"golang.org/x/tools/go/analysis"
	"golang.org/x/tools/go/analysis/passes/inspect"
	"golang.org/x/tools/go/ast/inspector"
)

// Analyzer reports param.Value(in.Params) calls inside handlers bound via httpfw.Handle when the
// operation did not declare that parameter.
var Analyzer = &analysis.Analyzer{
	Name:     "opparams",
	Doc:      "check that typed HTTP parameters read with Value(in.Params) are declared on the bound operation",
	Requires: []*analysis.Analyzer{inspect.Analyzer},
	Run:      run,
}

const httpfwPkg = "seroni.logres.io/go/httpfw"

type paramKey struct {
	kind string // "path" or "query"
	name string
}

type opDecl struct {
	vars      map[*types.Var]bool
	keys      map[paramKey]bool
	ambiguous bool
}

func run(pass *analysis.Pass) (any, error) {
	ins, ok := pass.ResultOf[inspect.Analyzer].(*inspector.Inspector)
	if !ok {
		return nil, nil
	}
	paramInits := collectParamInits(pass, ins)
	groupInits := collectGroupInits(pass, ins)
	ops := collectOps(pass, ins, paramInits, groupInits)
	funcs := collectFuncs(pass, ins)

	ins.Preorder([]ast.Node{(*ast.CallExpr)(nil)}, func(n ast.Node) {
		call, ok := n.(*ast.CallExpr)
		if !ok || len(call.Args) < 2 {
			return
		}
		if strings.HasSuffix(pass.Fset.Position(call.Pos()).Filename, "_test.go") {
			return
		}
		if !isHTTPFWHandle(pass, call) {
			return
		}
		opV, opName := varOf(pass, call.Args[0])
		if opV == nil {
			return
		}
		decl, found := ops[opV]
		if !found || decl.ambiguous {
			return
		}
		body := handlerBody(pass, call.Args[1], funcs)
		if body == nil {
			return
		}
		checkHandler(pass, body, opName, decl, paramInits)
	})
	return nil, nil
}

// collectParamInits maps package/local param vars to their (kind, literal name) when initialized
// directly from httpfw.Path / httpfw.Query (with optional .Default / .Optional / .List).
func collectParamInits(pass *analysis.Pass, ins *inspector.Inspector) map[*types.Var]paramKey {
	out := map[*types.Var]paramKey{}
	ins.Preorder([]ast.Node{(*ast.ValueSpec)(nil), (*ast.AssignStmt)(nil)}, func(n ast.Node) {
		switch s := n.(type) {
		case *ast.ValueSpec:
			for i, name := range s.Names {
				if i >= len(s.Values) {
					break
				}
				if v, ok := pass.TypesInfo.Defs[name].(*types.Var); ok {
					if k, ok := extractParamKey(pass, s.Values[i], nil); ok {
						out[v] = k
					}
				}
			}
		case *ast.AssignStmt:
			for i, lhs := range s.Lhs {
				if i >= len(s.Rhs) {
					break
				}
				if v, _ := varOf(pass, lhs); v != nil {
					if k, ok := extractParamKey(pass, s.Rhs[i], nil); ok {
						out[v] = k
					}
				}
			}
		}
	})
	return out
}

// collectOps records every variable or struct field assigned from an httpfw operation builder
// ending in .Build().
func collectOps(pass *analysis.Pass, ins *inspector.Inspector, paramInits map[*types.Var]paramKey, groupInits map[*types.Var]ast.Expr) map[*types.Var]*opDecl {
	ops := map[*types.Var]*opDecl{}
	record := func(v *types.Var, rhs ast.Expr) {
		if v == nil || !isOperationType(v.Type()) {
			return
		}
		d, ok := parseOpBuilder(pass, rhs, paramInits, groupInits)
		if !ok {
			if existing, exists := ops[v]; exists {
				existing.ambiguous = true
			}
			return
		}
		if existing, exists := ops[v]; exists {
			existing.ambiguous = true
			return
		}
		ops[v] = d
	}

	ins.Preorder([]ast.Node{(*ast.ValueSpec)(nil), (*ast.AssignStmt)(nil), (*ast.KeyValueExpr)(nil)}, func(n ast.Node) {
		switch s := n.(type) {
		case *ast.ValueSpec:
			for i, name := range s.Names {
				if i >= len(s.Values) {
					break
				}
				if v, ok := pass.TypesInfo.Defs[name].(*types.Var); ok {
					record(v, s.Values[i])
				}
			}
		case *ast.AssignStmt:
			for i, lhs := range s.Lhs {
				if i >= len(s.Rhs) {
					break
				}
				if v, _ := varOf(pass, lhs); v != nil {
					record(v, s.Rhs[i])
				}
			}
		case *ast.KeyValueExpr:
			if id, ok := s.Key.(*ast.Ident); ok {
				if v, ok := pass.TypesInfo.Uses[id].(*types.Var); ok && v.IsField() {
					record(v, s.Value)
				}
			}
		}
	})
	return ops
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

func parseOpBuilder(pass *analysis.Pass, expr ast.Expr, paramInits map[*types.Var]paramKey, groupInits map[*types.Var]ast.Expr) (*opDecl, bool) {
	expr = ast.Unparen(expr)
	call, ok := expr.(*ast.CallExpr)
	if !ok {
		return nil, false
	}
	sel, ok := ast.Unparen(call.Fun).(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != "Build" {
		return nil, false
	}
	d := &opDecl{vars: map[*types.Var]bool{}, keys: map[paramKey]bool{}}
	cur := ast.Unparen(sel.X)
	for {
		c, ok := cur.(*ast.CallExpr)
		if !ok {
			return nil, false
		}
		switch fun := ast.Unparen(c.Fun).(type) {
		case *ast.SelectorExpr:
			fn, _ := pass.TypesInfo.Uses[fun.Sel].(*types.Func)
			if fn != nil && fn.Pkg() != nil && fn.Pkg().Path() == httpfwPkg && fn.Type().(*types.Signature).Recv() == nil {
				// Reached root constructor: httpfw.Get / Post / Put / Patch / Delete / PostNoBody / ...
				return d, true
			}
			if fun.Sel.Name == "Path" || fun.Sel.Name == "Query" {
				for _, arg := range c.Args {
					if v, _ := varOf(pass, arg); v != nil {
						d.vars[v] = true
						if k, ok := paramInits[v]; ok {
							d.keys[k] = true
						}
					}
					if k, ok := extractParamKey(pass, arg, paramInits); ok {
						d.keys[k] = true
					}
				}
			}
			cur = ast.Unparen(fun.X)
		case *ast.IndexExpr:
			if isHTTPFWRoot(pass, fun.X) {
				return d, addGroupParams(pass, c, d, paramInits, groupInits)
			}
			return nil, false
		case *ast.IndexListExpr:
			if isHTTPFWRoot(pass, fun.X) {
				return d, addGroupParams(pass, c, d, paramInits, groupInits)
			}
			return nil, false
		default:
			return nil, false
		}
	}
}

// collectGroupInits maps package and local httpfw.Group variables to the expression they are
// initialised from, so an operation declared at group.At(...) can see the group's .Path(...).
func collectGroupInits(pass *analysis.Pass, ins *inspector.Inspector) map[*types.Var]ast.Expr {
	out := map[*types.Var]ast.Expr{}
	ins.Preorder([]ast.Node{(*ast.ValueSpec)(nil), (*ast.AssignStmt)(nil)}, func(n ast.Node) {
		switch s := n.(type) {
		case *ast.ValueSpec:
			for i, name := range s.Names {
				if i < len(s.Values) {
					if v, ok := pass.TypesInfo.Defs[name].(*types.Var); ok && isHTTPFWType(v.Type(), "Group") {
						out[v] = s.Values[i]
					}
				}
			}
		case *ast.AssignStmt:
			for i, lhs := range s.Lhs {
				if i < len(s.Rhs) {
					if v, _ := varOf(pass, lhs); v != nil && isHTTPFWType(v.Type(), "Group") {
						out[v] = s.Rhs[i]
					}
				}
			}
		}
	})
	return out
}

// addGroupParams adds the path parameters of the group an operation is declared in (its first
// argument is group.At(...)). It returns false, making the operation ambiguous, when the group
// cannot be followed to httpfw.NewGroup in this package: no report is better than a false one.
func addGroupParams(pass *analysis.Pass, root *ast.CallExpr, d *opDecl, paramInits map[*types.Var]paramKey, groupInits map[*types.Var]ast.Expr) bool {
	if len(root.Args) == 0 {
		return true
	}
	at, ok := ast.Unparen(root.Args[0]).(*ast.CallExpr)
	if !ok {
		return true // a pattern string
	}
	sel, ok := ast.Unparen(at.Fun).(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != "At" || !isHTTPFWType(pass.TypesInfo.TypeOf(sel.X), "Group") {
		return true
	}
	return walkGroup(pass, sel.X, d, paramInits, groupInits, map[*types.Var]bool{})
}

func walkGroup(pass *analysis.Pass, expr ast.Expr, d *opDecl, paramInits map[*types.Var]paramKey, groupInits map[*types.Var]ast.Expr, seen map[*types.Var]bool) bool {
	for {
		expr = ast.Unparen(expr)
		if v, _ := varOf(pass, expr); v != nil {
			init, ok := groupInits[v]
			if !ok || seen[v] {
				return false
			}
			seen[v] = true
			expr = init
			continue
		}
		c, ok := expr.(*ast.CallExpr)
		if !ok {
			return false
		}
		sel, ok := ast.Unparen(c.Fun).(*ast.SelectorExpr)
		if !ok {
			return false
		}
		if fn, _ := pass.TypesInfo.Uses[sel.Sel].(*types.Func); fn != nil && fn.Pkg() != nil &&
			fn.Pkg().Path() == httpfwPkg && fn.Name() == "NewGroup" {
			return true
		}
		if sel.Sel.Name == "Path" {
			for _, arg := range c.Args {
				if v, _ := varOf(pass, arg); v != nil {
					d.vars[v] = true
					if k, ok := paramInits[v]; ok {
						d.keys[k] = true
					}
				}
				if k, ok := extractParamKey(pass, arg, paramInits); ok {
					d.keys[k] = true
				}
			}
		}
		expr = sel.X
	}
}

func isHTTPFWType(t types.Type, name string) bool {
	if t == nil {
		return false
	}
	named, ok := t.(*types.Named)
	return ok && named.Obj() != nil && named.Obj().Pkg() != nil &&
		named.Obj().Pkg().Path() == httpfwPkg && named.Obj().Name() == name
}

func isHTTPFWRoot(pass *analysis.Pass, expr ast.Expr) bool {
	sel, ok := ast.Unparen(expr).(*ast.SelectorExpr)
	if !ok {
		return false
	}
	fn, ok := pass.TypesInfo.Uses[sel.Sel].(*types.Func)
	return ok && fn.Pkg() != nil && fn.Pkg().Path() == httpfwPkg
}

func checkHandler(pass *analysis.Pass, body *ast.BlockStmt, opName string, decl *opDecl, paramInits map[*types.Var]paramKey) {
	ast.Inspect(body, func(n ast.Node) bool {
		if _, isLit := n.(*ast.FuncLit); isLit && n != body {
			return false
		}
		call, ok := n.(*ast.CallExpr)
		if !ok || len(call.Args) != 1 {
			return true
		}
		sel, ok := ast.Unparen(call.Fun).(*ast.SelectorExpr)
		if !ok || sel.Sel.Name != "Value" {
			return true
		}
		kind := paramKindOfType(pass.TypesInfo.TypeOf(sel.X))
		if kind == "" {
			return true
		}
		if v, name := varOf(pass, sel.X); v != nil {
			if decl.vars[v] {
				return true
			}
			if k, ok := paramInits[v]; ok && decl.keys[k] {
				return true
			}
			pass.Reportf(call.Pos(), "parameter %s is read via Value(in.Params) but not declared on operation %s", name, opName)
			return true
		}
		if k, ok := extractParamKey(pass, sel.X, paramInits); ok {
			if decl.keys[k] {
				return true
			}
			pass.Reportf(call.Pos(), "%s parameter %q is read via Value(in.Params) but not declared on operation %s", k.kind, k.name, opName)
		}
		return true
	})
}

func extractParamKey(pass *analysis.Pass, expr ast.Expr, paramInits map[*types.Var]paramKey) (paramKey, bool) {
	expr = ast.Unparen(expr)
	if v, _ := varOf(pass, expr); v != nil && paramInits != nil {
		if k, ok := paramInits[v]; ok {
			return k, true
		}
	}
	call, ok := expr.(*ast.CallExpr)
	if !ok {
		return paramKey{}, false
	}
	switch fun := ast.Unparen(call.Fun).(type) {
	case *ast.SelectorExpr:
		switch fun.Sel.Name {
		case "Default", "Optional", "List":
			return extractParamKey(pass, fun.X, paramInits)
		case "Path":
			return literalParamKey(pass, "path", call)
		case "Query":
			return literalParamKey(pass, "query", call)
		}
	case *ast.IndexExpr:
		if sel, ok := ast.Unparen(fun.X).(*ast.SelectorExpr); ok {
			if sel.Sel.Name == "Path" {
				return literalParamKey(pass, "path", call)
			}
			if sel.Sel.Name == "Query" {
				return literalParamKey(pass, "query", call)
			}
		}
	}
	return paramKey{}, false
}

func literalParamKey(pass *analysis.Pass, kind string, call *ast.CallExpr) (paramKey, bool) {
	if len(call.Args) != 1 {
		return paramKey{}, false
	}
	tv, ok := pass.TypesInfo.Types[call.Args[0]]
	if !ok || tv.Value == nil || tv.Value.Kind() != constant.String {
		return paramKey{}, false
	}
	return paramKey{kind: kind, name: constant.StringVal(tv.Value)}, true
}

func isHTTPFWHandle(pass *analysis.Pass, call *ast.CallExpr) bool {
	var id *ast.Ident
	switch fun := ast.Unparen(call.Fun).(type) {
	case *ast.SelectorExpr:
		id = fun.Sel
	case *ast.IndexExpr:
		if sel, ok := ast.Unparen(fun.X).(*ast.SelectorExpr); ok {
			id = sel.Sel
		}
	case *ast.IndexListExpr:
		if sel, ok := ast.Unparen(fun.X).(*ast.SelectorExpr); ok {
			id = sel.Sel
		}
	}
	if id == nil {
		return false
	}
	fn, ok := pass.TypesInfo.Uses[id].(*types.Func)
	return ok && fn.Pkg() != nil && fn.Pkg().Path() == httpfwPkg && fn.Name() == "Handle"
}

func handlerBody(pass *analysis.Pass, expr ast.Expr, funcs map[*types.Func]*ast.FuncDecl) *ast.BlockStmt {
	switch e := ast.Unparen(expr).(type) {
	case *ast.FuncLit:
		return e.Body
	case *ast.Ident:
		if fn, ok := pass.TypesInfo.Uses[e].(*types.Func); ok {
			if fd := funcs[fn]; fd != nil {
				return fd.Body
			}
		}
	case *ast.SelectorExpr:
		if fn, ok := pass.TypesInfo.Uses[e.Sel].(*types.Func); ok {
			if fd := funcs[fn]; fd != nil {
				return fd.Body
			}
		}
	}
	return nil
}

func varOf(pass *analysis.Pass, expr ast.Expr) (*types.Var, string) {
	switch e := ast.Unparen(expr).(type) {
	case *ast.Ident:
		if v, ok := pass.TypesInfo.ObjectOf(e).(*types.Var); ok {
			return v, e.Name
		}
	case *ast.SelectorExpr:
		if v, ok := pass.TypesInfo.Uses[e.Sel].(*types.Var); ok {
			return v, e.Sel.Name
		}
	}
	return nil, ""
}

func isOperationType(t types.Type) bool {
	if t == nil {
		return false
	}
	if ptr, ok := t.(*types.Pointer); ok {
		t = ptr.Elem()
	}
	named, ok := t.(*types.Named)
	return ok && named.Obj() != nil && named.Obj().Pkg() != nil &&
		named.Obj().Pkg().Path() == httpfwPkg && named.Obj().Name() == "Operation"
}

func paramKindOfType(t types.Type) string {
	if t == nil {
		return ""
	}
	if ptr, ok := t.(*types.Pointer); ok {
		t = ptr.Elem()
	}
	named, ok := t.(*types.Named)
	if !ok || named.Obj() == nil || named.Obj().Pkg() == nil || named.Obj().Pkg().Path() != httpfwPkg {
		return ""
	}
	switch named.Obj().Name() {
	case "PathParam":
		return "path"
	case "QueryParam", "OptionalQuery", "ListQuery":
		return "query"
	}
	return ""
}
