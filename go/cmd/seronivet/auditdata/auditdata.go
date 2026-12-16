// Package auditdata is the seronivet analyzer ensuring use-case command audit data cannot drift
// silently or leak sensitive fields.
//
// Rules enforced on non-test code:
//  1. Every struct implementing usecase.AuditData must account for every field: each field must
//     either be referenced in AuditData() or explicitly tagged `audit:"omit"`. A field tagged
//     `audit:"omit"` must not be referenced in AuditData(). Any unknown `audit` struct tag value
//     is rejected.
//  2. Sensitive fields (config.Secret, protect.Value, doclinks.Link — directly or inside
//     pointers, slices, arrays, or maps) must be tagged `audit:"omit"` and must never be
//     referenced inside AuditData().
//  3. Every concrete struct command type C used in a usecase Execute method
//     (usecase.Authorized[C]) must either implement usecase.AuditData or embed
//     usecase.NoAuditData (and never both).
package auditdata

import (
	"go/ast"
	"go/types"
	"reflect"
	"strings"

	"golang.org/x/tools/go/analysis"
	"golang.org/x/tools/go/analysis/passes/inspect"
	"golang.org/x/tools/go/ast/inspector"
)

// Analyzer checks use-case commands for exhaustive AuditData field coverage, sensitive-field
// omission, and explicit opt-in (AuditData) or opt-out (NoAuditData).
var Analyzer = &analysis.Analyzer{
	Name:     "auditdata",
	Doc:      "check use-case commands for exhaustive AuditData coverage and explicit opt-out via NoAuditData",
	Requires: []*analysis.Analyzer{inspect.Analyzer},
	Run:      run,
}

const frameworkPrefix = "seroni.logres.io/go"

var sensitiveTypePaths = map[string]bool{
	frameworkPrefix + "/config.Secret": true,
	frameworkPrefix + "/protect.Value": true,
	frameworkPrefix + "/doclinks.Link": true,
}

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
		if strings.HasSuffix(pass.Fset.Position(f.Body.Pos()).Filename, "_test.go") {
			return
		}
		obj, ok := pass.TypesInfo.Defs[f.Name].(*types.Func)
		if !ok {
			return
		}
		sig, ok := obj.Type().(*types.Signature)
		if !ok {
			return
		}

		switch f.Name.Name {
		case "AuditData":
			if isAuditDataSig(sig) {
				checkAuditDataMethod(pass, f, sig)
			}
		case "Execute":
			checkExecuteCommand(pass, f, sig)
		}
	})
	return nil, nil
}

// isAuditDataSig matches () []usecase.AuditField.
func isAuditDataSig(sig *types.Signature) bool {
	if sig.Params().Len() != 0 || sig.Results().Len() != 1 {
		return false
	}
	slice, ok := sig.Results().At(0).Type().(*types.Slice)
	if !ok {
		return false
	}
	return namedTypePath(slice.Elem()) == frameworkPrefix+"/usecase.AuditField"
}

func checkAuditDataMethod(pass *analysis.Pass, f *ast.FuncDecl, sig *types.Signature) {
	recv := sig.Recv()
	if recv == nil {
		return
	}
	named, st := unwrapStructType(recv.Type())
	if named == nil || st == nil {
		return
	}
	if embedsNoAuditData(st) {
		pass.Reportf(f.Name.Pos(), "command %s embeds usecase.NoAuditData and also implements AuditData(); remove one", named.Obj().Name())
	}
	if delegatesAuditData(pass, f.Body, recv, named, st) {
		return
	}

	referenced := referencedStructFields(pass, f.Body, recv)

	for i := range st.NumFields() {
		field := st.Field(i)
		if field.Name() == "_" || isNoAuditDataField(field) {
			continue
		}
		tagVal := reflect.StructTag(st.Tag(i)).Get("audit")
		omitted := false
		switch tagVal {
		case "":
		case "omit":
			omitted = true
		default:
			pass.Reportf(field.Pos(), "command %s field %s has unknown audit tag %q (only `audit:\"omit\"` is supported)", named.Obj().Name(), field.Name(), tagVal)
		}

		sensitive := containsSensitiveType(field.Type(), map[types.Type]bool{})
		isRef := referenced[i]

		if sensitive {
			if isRef {
				pass.Reportf(f.Name.Pos(), "AuditData() on %s must not reference sensitive field %s; tag it `audit:\"omit\"`", named.Obj().Name(), field.Name())
			}
			if !omitted {
				pass.Reportf(field.Pos(), "sensitive field %s on %s must be tagged `audit:\"omit\"`", field.Name(), named.Obj().Name())
			}
			continue
		}

		if omitted && isRef {
			pass.Reportf(f.Name.Pos(), "command %s field %s is tagged `audit:\"omit\"` but referenced in AuditData()", named.Obj().Name(), field.Name())
			continue
		}
		if !omitted && !isRef {
			pass.Reportf(field.Pos(), "command %s field %s is neither referenced in AuditData() nor tagged `audit:\"omit\"`", named.Obj().Name(), field.Name())
		}
	}
}

func checkExecuteCommand(pass *analysis.Pass, f *ast.FuncDecl, sig *types.Signature) {
	params := sig.Params()
	for i := range params.Len() {
		pType := params.At(i).Type()
		named, ok := pType.(*types.Named)
		if !ok || namedTypePath(named) != frameworkPrefix+"/usecase.Authorized" {
			continue
		}
		targs := named.TypeArgs()
		if targs == nil || targs.Len() != 1 {
			continue
		}
		cmdNamed, cmdStruct := unwrapStructType(targs.At(0))
		if cmdNamed == nil || cmdStruct == nil {
			continue
		}
		hasAudit := hasAuditDataMethod(cmdNamed)
		hasNoAudit := embedsNoAuditData(cmdStruct)
		if hasAudit && hasNoAudit {
			pass.Reportf(f.Name.Pos(), "use case command %s both implements usecase.AuditData and embeds usecase.NoAuditData", cmdNamed.Obj().Name())
			return
		}
		if !hasAudit && !hasNoAudit {
			pass.Reportf(f.Name.Pos(), "use case command %s neither implements usecase.AuditData nor embeds usecase.NoAuditData", cmdNamed.Obj().Name())
			return
		}
	}
}

func hasAuditDataMethod(named *types.Named) bool {
	for _, mset := range []*types.MethodSet{types.NewMethodSet(named), types.NewMethodSet(types.NewPointer(named))} {
		sel := mset.Lookup(nil, "AuditData")
		if sel == nil {
			continue
		}
		fn, ok := sel.Obj().(*types.Func)
		if !ok {
			continue
		}
		sig, ok := fn.Type().(*types.Signature)
		if ok && isAuditDataSig(sig) {
			return true
		}
	}
	return false
}

func unwrapStructType(t types.Type) (*types.Named, *types.Struct) {
	if ptr, ok := t.(*types.Pointer); ok {
		t = ptr.Elem()
	}
	named, ok := t.(*types.Named)
	if !ok {
		return nil, nil
	}
	st, ok := named.Underlying().(*types.Struct)
	if !ok {
		return nil, nil
	}
	return named, st
}

func isNoAuditDataField(field *types.Var) bool {
	return field.Anonymous() && namedTypePath(field.Type()) == frameworkPrefix+"/usecase.NoAuditData"
}

func embedsNoAuditData(st *types.Struct) bool {
	for i := range st.NumFields() {
		if isNoAuditDataField(st.Field(i)) {
			return true
		}
	}
	return false
}

func referencedStructFields(pass *analysis.Pass, body *ast.BlockStmt, recv *types.Var) map[int]bool {
	used := map[int]bool{}
	if recv == nil || recv.Name() == "" || recv.Name() == "_" {
		return used
	}
	var walk func(ast.Node)
	walk = func(node ast.Node) {
		if node == nil {
			return
		}
		if assign, ok := node.(*ast.AssignStmt); ok && isBlankDiscard(assign) {
			return
		}
		if sel, ok := node.(*ast.SelectorExpr); ok {
			if id, ok := ast.Unparen(sel.X).(*ast.Ident); ok && pass.TypesInfo.Uses[id] == recv {
				if selection := pass.TypesInfo.Selections[sel]; selection != nil && selection.Kind() == types.FieldVal {
					idx := selection.Index()
					if len(idx) > 0 {
						used[idx[0]] = true
					}
				}
				return
			}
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
	return used
}

func containsSensitiveType(t types.Type, seen map[types.Type]bool) bool {
	if t == nil || seen[t] {
		return false
	}
	seen[t] = true
	if sensitiveTypePaths[namedTypePath(t)] {
		return true
	}
	switch u := t.Underlying().(type) {
	case *types.Pointer:
		return containsSensitiveType(u.Elem(), seen)
	case *types.Slice:
		return containsSensitiveType(u.Elem(), seen)
	case *types.Array:
		return containsSensitiveType(u.Elem(), seen)
	case *types.Map:
		return containsSensitiveType(u.Key(), seen) || containsSensitiveType(u.Elem(), seen)
	}
	return false
}

func namedTypePath(t types.Type) string {
	if ptr, ok := t.(*types.Pointer); ok {
		t = ptr.Elem()
	}
	named, ok := t.(*types.Named)
	if !ok {
		return ""
	}
	obj := named.Obj()
	if obj == nil || obj.Pkg() == nil {
		return ""
	}
	return obj.Pkg().Path() + "." + obj.Name()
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

// delegatesAuditData reports whether body is a single-statement delegation of the form
// `return TargetType(recv).AuditData()` to another named struct type with an identical struct
// definition (e.g. `type ApproveOrderCmd OrderRef`), whose own AuditData() method is checked.
func delegatesAuditData(pass *analysis.Pass, body *ast.BlockStmt, recv *types.Var, selfNamed *types.Named, selfStruct *types.Struct) bool {
	if len(body.List) != 1 || recv == nil {
		return false
	}
	ret, ok := body.List[0].(*ast.ReturnStmt)
	if !ok || len(ret.Results) != 1 {
		return false
	}
	call, ok := ast.Unparen(ret.Results[0]).(*ast.CallExpr)
	if !ok || len(call.Args) != 0 {
		return false
	}
	sel, ok := ast.Unparen(call.Fun).(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != "AuditData" {
		return false
	}
	selection := pass.TypesInfo.Selections[sel]
	if selection == nil || selection.Kind() != types.MethodVal {
		return false
	}
	fn, ok := selection.Obj().(*types.Func)
	if !ok {
		return false
	}
	sig, ok := fn.Type().(*types.Signature)
	if !ok || !isAuditDataSig(sig) {
		return false
	}
	conv, ok := ast.Unparen(sel.X).(*ast.CallExpr)
	if !ok || len(conv.Args) != 1 {
		return false
	}
	if !pass.TypesInfo.Types[conv.Fun].IsType() {
		return false
	}
	if !isRecvExpr(pass, conv.Args[0], recv) {
		return false
	}
	targetNamed, targetStruct := unwrapStructType(pass.TypesInfo.TypeOf(conv))
	if targetNamed == nil || targetStruct == nil || targetNamed == selfNamed {
		return false
	}
	return types.Identical(selfStruct, targetStruct)
}

func isRecvExpr(pass *analysis.Pass, expr ast.Expr, recv *types.Var) bool {
	e := ast.Unparen(expr)
	switch v := e.(type) {
	case *ast.Ident:
		return pass.TypesInfo.Uses[v] == recv
	case *ast.StarExpr:
		id, ok := ast.Unparen(v.X).(*ast.Ident)
		return ok && pass.TypesInfo.Uses[id] == recv
	case *ast.UnaryExpr:
		if v.Op.String() != "&" {
			return false
		}
		id, ok := ast.Unparen(v.X).(*ast.Ident)
		return ok && pass.TypesInfo.Uses[id] == recv
	}
	return false
}
