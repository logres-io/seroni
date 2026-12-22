package boundaries

import (
	"context"
	"fmt"
	"go/ast"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
)

// unusedExport is an exported name that no other package of the application uses.
type unusedExport struct {
	pkg, name string // the package's directory, and the name
	pos       string
	testOnly  bool // a test in another package uses it
}

// runExports lists the exported functions, types, variables and constants of the modules' packages that
// nothing outside the package uses. A type that a used name shows (in a signature, a field, a method) is
// left out, and so is every method: a library may call one through an interface this command cannot see.
// The list is a start, not a verdict: a type's name can be data, as the schema names of an OpenAPI
// document are.
func runExports(ctx context.Context, dir, module string, keys bool, stdout io.Writer) error {
	cfg, err := loadConfig(dir)
	if err != nil {
		return err
	}
	if _, ok := cfg.Modules[module]; module != "" && !ok {
		return fmt.Errorf("%s declares no module %q", ConfigFile, module)
	}
	unused, err := unusedExports(ctx, dir, cfg, module)
	if err != nil {
		return err
	}
	counts := map[string]int{}
	for _, u := range unused {
		if keys {
			if !u.testOnly {
				_, _ = fmt.Fprintf(stdout, "%s %s\n", u.pkg, u.name)
			}
			continue
		}
		note := ""
		if u.testOnly {
			note = " (only a test of another package uses it)"
		}
		_, _ = fmt.Fprintf(stdout, "%s: %s%s\n", u.pos, u.name, note)
		counts[cfg.ownerOf(u.pkg).name]++
	}
	if !keys {
		for _, name := range sortedKeys(counts) {
			_, _ = fmt.Fprintf(stdout, "%s: %d exported names nothing outside their package uses\n", name, counts[name])
		}
	}
	return nil
}

// objKey names a package-level object the same way whether it was read from source or from export data.
// A method, a field and a local name have none.
func objKey(o types.Object) (string, bool) {
	if o == nil || o.Pkg() == nil || !o.Exported() {
		return "", false
	}
	if f, ok := o.(*types.Func); ok && f.Signature().Recv() != nil {
		return "", false
	}
	if v, ok := o.(*types.Var); ok && v.IsField() {
		return "", false
	}
	if o.Parent() != nil && o.Parent() != o.Pkg().Scope() {
		return "", false
	}
	return strings.TrimSuffix(o.Pkg().Path(), "_test") + " " + o.Name(), true
}

type checkedPackage struct {
	path, dir string
	test      bool
	pkg       *types.Package
	info      *types.Info
}

// typeCheck checks every package of the application from source, tests included, against the compiler's
// export data for what they import.
func typeCheck(ctx context.Context, dir string) (string, []checkedPackage, *token.FileSet, error) {
	listed, err := goList(ctx, dir, "-json=ImportPath,Dir,GoFiles,CgoFiles,Imports,Export,Module,Error", "-export", "-deps", "-test", "./...")
	if err != nil {
		return "", nil, nil, err
	}
	top, err := goList(ctx, dir, "-json=ImportPath,Module", "./...")
	if err != nil {
		return "", nil, nil, err
	}
	if len(top) == 0 || top[0].Module == nil {
		return "", nil, nil, fmt.Errorf("%s holds no packages of a Go module", dir)
	}
	modPath := top[0].Module.Path
	export := map[string]string{}
	for _, p := range listed {
		export[p.ImportPath] = p.Export
	}
	fset := token.NewFileSet()
	var out []checkedPackage
	for _, p := range listed {
		base, variant, _ := strings.Cut(p.ImportPath, " ")
		if strings.HasSuffix(base, ".test") || (base != modPath && !strings.HasPrefix(base, modPath+"/")) {
			continue
		}
		var files []*ast.File
		test := false
		for _, name := range slices.Concat(p.GoFiles, p.CgoFiles) {
			file := name
			if !filepath.IsAbs(file) {
				file = filepath.Join(p.Dir, name)
			}
			f, err := parser.ParseFile(fset, file, nil, parser.SkipObjectResolution)
			if err != nil {
				return "", nil, nil, err
			}
			test = test || strings.HasSuffix(name, "_test.go")
			files = append(files, f)
		}
		imp := importer.ForCompiler(fset, "gc", func(importPath string) (io.ReadCloser, error) {
			// a package recompiled for a test is listed as "path [pkg.test]"
			if variant != "" {
				if file := export[importPath+" "+variant]; file != "" {
					return os.Open(file) //nolint:gosec // go list named it
				}
			}
			file := export[importPath]
			if file == "" {
				return nil, fmt.Errorf("no export data for %s", importPath)
			}
			return os.Open(file) //nolint:gosec // go list named it
		})
		info := &types.Info{Uses: map[*ast.Ident]types.Object{}, Selections: map[*ast.SelectorExpr]*types.Selection{}}
		conf := types.Config{Importer: imp, FakeImportC: true}
		pkg, err := conf.Check(base, fset, files, info)
		if err != nil {
			return "", nil, nil, err
		}
		out = append(out, checkedPackage{path: base, dir: p.Dir, test: test, pkg: pkg, info: info})
	}
	return modPath, out, fset, nil
}

func unusedExports(ctx context.Context, dir string, cfg *Config, module string) ([]unusedExport, error) {
	modPath, pkgs, fset, err := typeCheck(ctx, dir)
	if err != nil {
		return nil, err
	}
	absDir, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	used, usedByTest := map[string]bool{}, map[string]bool{}
	for _, p := range pkgs {
		for _, o := range p.info.Uses {
			key, ok := objKey(o)
			if !ok || o.Pkg().Path() == p.path {
				continue
			}
			if p.test {
				usedByTest[key] = true
			} else {
				used[key] = true
			}
		}
	}
	relDir := func(importPath string) string {
		if importPath == modPath {
			return "."
		}
		return strings.TrimPrefix(importPath, modPath+"/")
	}

	// A type is needed when a needed name shows it.
	for changed := true; changed; {
		changed = false
		for _, p := range pkgs {
			if p.test {
				continue
			}
			for _, o := range exportedObjects(p.pkg) {
				key, ok := objKey(o)
				if !ok || !used[key] && !usedByTest[key] {
					continue
				}
				eachShown(o, func(shown types.Object) {
					k, ok := objKey(shown)
					if ok && !used[k] && (used[key] || !usedByTest[k]) {
						if used[key] {
							used[k] = true
						} else {
							usedByTest[k] = true
						}
						changed = true
					}
				})
			}
		}
	}

	var out []unusedExport
	for _, p := range pkgs {
		o := cfg.ownerOf(relDir(p.path))
		if p.test || o.kind != moduleOwner || (module != "" && o.name != module) {
			continue
		}
		for _, obj := range exportedObjects(p.pkg) {
			key, ok := objKey(obj)
			if !ok || used[key] {
				continue
			}
			pos := fset.Position(obj.Pos())
			if generated(pos.Filename) {
				continue
			}
			name := strings.TrimPrefix(key, p.path+" ")
			file, err := filepath.Rel(absDir, pos.Filename)
			if err != nil {
				return nil, err
			}
			out = append(out, unusedExport{
				pkg: relDir(p.path), name: name, testOnly: usedByTest[key],
				pos: fmt.Sprintf("%s:%d", filepath.ToSlash(file), pos.Line),
			})
		}
	}
	slices.SortFunc(out, func(a, b unusedExport) int { return strings.Compare(a.pkg+" "+a.name, b.pkg+" "+b.name) })
	return out, nil
}

// generated says a file is a generator's: its names are not the application's to change.
func generated(file string) bool {
	base := path.Base(filepath.ToSlash(file))
	if strings.HasSuffix(base, "_templ.go") || strings.HasSuffix(base, ".sql.go") {
		return true
	}
	f, err := parser.ParseFile(token.NewFileSet(), file, nil, parser.ParseComments|parser.PackageClauseOnly)
	return err == nil && ast.IsGenerated(f)
}

// exportedObjects gives the exported package-level names.
func exportedObjects(pkg *types.Package) []types.Object {
	var out []types.Object
	for _, name := range pkg.Scope().Names() {
		if o := pkg.Scope().Lookup(name); o.Exported() {
			out = append(out, o)
		}
	}
	return out
}

// eachShown calls f for each named type a user of o sees: in a signature, a variable, a type's fields and
// methods.
func eachShown(o types.Object, f func(types.Object)) {
	seen := map[types.Type]bool{}
	var walk func(t types.Type, top bool)
	walk = func(t types.Type, top bool) {
		if t == nil || seen[t] {
			return
		}
		seen[t] = true
		switch t := t.(type) {
		case *types.Alias:
			f(t.Obj())
			walk(types.Unalias(t), false)
		case *types.Named:
			if !top {
				f(t.Obj())
				for arg := range t.TypeArgs().Types() {
					walk(arg, false)
				}
				return
			}
			walk(t.Underlying(), false)
		case *types.Pointer:
			walk(t.Elem(), false)
		case *types.Slice:
			walk(t.Elem(), false)
		case *types.Array:
			walk(t.Elem(), false)
		case *types.Chan:
			walk(t.Elem(), false)
		case *types.Map:
			walk(t.Key(), false)
			walk(t.Elem(), false)
		case *types.Signature:
			for tp := range t.TypeParams().TypeParams() {
				walk(tp.Constraint(), false)
			}
			walk(t.Params(), false)
			walk(t.Results(), false)
		case *types.Tuple:
			for v := range t.Variables() {
				walk(v.Type(), false)
			}
		case *types.Struct:
			for v := range t.Fields() {
				if v.Exported() {
					walk(v.Type(), false)
				}
			}
		case *types.Interface:
			for m := range t.Methods() {
				walk(m.Type(), false)
			}
		}
	}
	_, isType := o.(*types.TypeName)
	walk(o.Type(), isType)
	if n, ok := o.Type().(*types.Named); ok && isType {
		for m := range n.Methods() {
			if m.Exported() {
				walk(m.Signature(), false)
			}
		}
	}
}
