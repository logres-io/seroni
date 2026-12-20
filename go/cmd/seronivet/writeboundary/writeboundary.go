// Package writeboundary is the seronivet analyzer enforcing the write-path boundary: HTTP handlers do
// not write directly to the database, and usecase Execute methods do not perform writes or open
// transactions (all writes belong in the returned usecase.Plan).
package writeboundary

import (
	"go/ast"
	"go/types"
	"strings"

	"golang.org/x/tools/go/analysis"
	"golang.org/x/tools/go/analysis/passes/inspect"
	"golang.org/x/tools/go/ast/inspector"
)

// Analyzer reports direct database writes or transactions (Exec, Begin, BeginTx, CopyFrom,
// SendBatch on pgxpool.Pool, pgx.Conn or pgx.Tx, and on the framework's database.Conn and
// *database.DB) inside HTTP handlers and usecase Execute and Load methods. The connection a use
// case is handed is for reading: in a joined run a statement on it would be a write in the caller's
// transaction that no plan, event or audit row records.
var Analyzer = &analysis.Analyzer{
	Name:     "writeboundary",
	Doc:      "check that HTTP handlers and usecase Execute methods do not write directly to the database",
	Requires: []*analysis.Analyzer{inspect.Analyzer},
	Run:      run,
}

const frameworkPrefix = "seroni.logres.io/go"

// connPath is database.Conn, the connection a use case's Load and Execute are handed: an alias of
// the interface in the framework's internal package.
const connPath = frameworkPrefix + "/internal/dbtx.Conn"

var writeMethods = map[string]bool{
	"Exec":      true,
	"Begin":     true,
	"BeginTx":   true,
	"CopyFrom":  true,
	"SendBatch": true,
}

func run(pass *analysis.Pass) (any, error) {
	ins, ok := pass.ResultOf[inspect.Analyzer].(*inspector.Inspector)
	if !ok {
		return nil, nil
	}
	ins.Preorder([]ast.Node{(*ast.FuncDecl)(nil), (*ast.FuncLit)(nil)}, func(n ast.Node) {
		var (
			body *ast.BlockStmt
			role string
		)
		switch f := n.(type) {
		case *ast.FuncDecl:
			if f.Body == nil {
				return
			}
			body = f.Body
			role = boundaryRoleDecl(pass, f)
		case *ast.FuncLit:
			if f.Body == nil {
				return
			}
			body = f.Body
			role = boundaryRoleType(pass.TypesInfo.TypeOf(f))
		}
		if role == "" || strings.HasSuffix(pass.Fset.Position(body.Pos()).Filename, "_test.go") {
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
			if method := dbWriteCall(pass, call); method != "" {
				pass.Reportf(call.Pos(), "%s must not call %s directly; perform writes through a usecase.Plan", role, method)
			}
			return true
		})
	})
	return nil, nil
}

func boundaryRoleDecl(pass *analysis.Pass, f *ast.FuncDecl) string {
	obj, ok := pass.TypesInfo.Defs[f.Name].(*types.Func)
	if !ok {
		return ""
	}
	sig, ok := obj.Type().(*types.Signature)
	if !ok {
		return ""
	}
	if f.Name.Name == "Execute" && isExecuteSig(sig) {
		return "usecase.Execute"
	}
	if f.Name.Name == "Load" && isLoadSig(sig) {
		return "usecase.Load"
	}
	return boundaryRoleSig(sig)
}

func boundaryRoleType(t types.Type) string {
	sig, ok := t.(*types.Signature)
	if !ok {
		return ""
	}
	return boundaryRoleSig(sig)
}

func boundaryRoleSig(sig *types.Signature) string {
	if isHTTPHandlerSig(sig) {
		return "HTTP handler"
	}
	return ""
}

// isExecuteSig matches Execute(context.Context, fw.Context, ...) (*usecase.Plan[...], error).
func isExecuteSig(sig *types.Signature) bool {
	params := sig.Params()
	results := sig.Results()
	if params.Len() < 3 || results.Len() != 2 {
		return false
	}
	if params.At(0).Type().String() != "context.Context" {
		return false
	}
	if namedTypePath(params.At(1).Type()) != frameworkPrefix+"/fw.Context" {
		return false
	}
	if namedTypePath(results.At(0).Type()) != frameworkPrefix+"/usecase.Plan" {
		return false
	}
	return results.At(1).Type().String() == "error"
}

// isLoadSig matches Load(context.Context, fw.Context, usecase.Authorized[...], database.Conn) (L, bool, error).
func isLoadSig(sig *types.Signature) bool {
	params := sig.Params()
	results := sig.Results()
	if params.Len() != 4 || results.Len() != 3 {
		return false
	}
	return params.At(0).Type().String() == "context.Context" &&
		namedTypePath(params.At(1).Type()) == frameworkPrefix+"/fw.Context" &&
		namedTypePath(params.At(2).Type()) == frameworkPrefix+"/usecase.Authorized" &&
		namedTypePath(params.At(3).Type()) == connPath &&
		results.At(1).Type().String() == "bool" &&
		results.At(2).Type().String() == "error"
}

// isHTTPHandlerSig matches httpfw.OperationHandler (context.Context, fw.Context, httpfw.In[B]) (R, error),
// httpfw.ContextHandlerFunc (http.ResponseWriter, *http.Request, fw.Context) error, and
// httpfw.HandlerFunc (http.ResponseWriter, *http.Request) error.
func isHTTPHandlerSig(sig *types.Signature) bool {
	params := sig.Params()
	results := sig.Results()
	if params.Len() == 3 && results.Len() == 2 &&
		params.At(0).Type().String() == "context.Context" &&
		namedTypePath(params.At(1).Type()) == frameworkPrefix+"/fw.Context" &&
		namedTypePath(params.At(2).Type()) == frameworkPrefix+"/httpfw.In" &&
		results.At(1).Type().String() == "error" {
		return true
	}
	if (params.Len() == 2 || params.Len() == 3) && results.Len() == 1 &&
		params.At(0).Type().String() == "net/http.ResponseWriter" &&
		namedTypePath(params.At(1).Type()) == "net/http.Request" &&
		results.At(0).Type().String() == "error" {
		if params.Len() == 2 {
			return true
		}
		return namedTypePath(params.At(2).Type()) == frameworkPrefix+"/fw.Context"
	}
	return false
}

func dbWriteCall(pass *analysis.Pass, call *ast.CallExpr) string {
	sel, ok := ast.Unparen(call.Fun).(*ast.SelectorExpr)
	if !ok || !writeMethods[sel.Sel.Name] {
		return ""
	}
	t := pass.TypesInfo.TypeOf(sel.X)
	switch namedTypePath(t) {
	case "github.com/jackc/pgx/v5/pgxpool.Pool":
		return "pgxpool.Pool." + sel.Sel.Name
	case "github.com/jackc/pgx/v5.Conn":
		return "pgx.Conn." + sel.Sel.Name
	case "github.com/jackc/pgx/v5.Tx":
		return "pgx.Tx." + sel.Sel.Name
	case connPath:
		return "database.Conn." + sel.Sel.Name
	case frameworkPrefix + "/database.DB":
		return "database.DB." + sel.Sel.Name
	}
	return ""
}

func namedTypePath(t types.Type) string {
	if t == nil {
		return ""
	}
	t = types.Unalias(t)
	if ptr, ok := t.(*types.Pointer); ok {
		t = types.Unalias(ptr.Elem())
	}
	named, ok := t.(*types.Named)
	if !ok || named.Obj() == nil || named.Obj().Pkg() == nil {
		return ""
	}
	return named.Obj().Pkg().Path() + "." + named.Obj().Name()
}
