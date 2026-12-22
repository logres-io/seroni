package boundaries

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

// Finding is one breach of modules.yaml.
type Finding struct {
	// Key identifies the finding in the baseline. It holds no line number, so that an edit elsewhere in
	// a file does not make an old finding a new one.
	Key string
	// Detail says what to do about it, and where it is.
	Detail string
	// Lasting is false for a finding that is a mistake in modules.yaml itself, or a package or query
	// file it does not place: these are fixed at once and never go into the baseline.
	Lasting bool
}

// listedPackage is what the check reads of go list -json.
type listedPackage struct {
	ImportPath string
	Dir        string
	GoFiles    []string
	CgoFiles   []string
	Imports    []string
	Export     string
	Module     *struct{ Path, Dir string }
	Error      *struct{ Err string }
}

func goList(ctx context.Context, dir string, args ...string) ([]listedPackage, error) {
	cmd := exec.CommandContext(ctx, "go", append([]string{"list"}, args...)...) //nolint:gosec // fixed arguments
	cmd.Dir = dir
	var stderr strings.Builder
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("go list: %w\n%s", err, stderr.String())
	}
	var pkgs []listedPackage
	dec := json.NewDecoder(strings.NewReader(string(out)))
	for {
		var p listedPackage
		if err := dec.Decode(&p); errors.Is(err, io.EOF) {
			return pkgs, nil
		} else if err != nil {
			return nil, fmt.Errorf("go list: %w", err)
		}
		if p.Error != nil {
			return nil, fmt.Errorf("go list: %s: %s", p.ImportPath, p.Error.Err)
		}
		pkgs = append(pkgs, p)
	}
}

// app is the application as it is read from disk.
type app struct {
	dir     string
	cfg     *Config
	modPath string
	pkgs    []listedPackage
	tables  map[string]string // table to the module that owns it
	unowned []string          // the tables of migrations in no module that no module claims
}

// rel gives a package's directory relative to the application's, "." for the top one.
func (a *app) rel(importPath string) (string, bool) {
	if importPath == a.modPath {
		return ".", true
	}
	return strings.CutPrefix(importPath, a.modPath+"/")
}

func load(ctx context.Context, dir string, cfg *Config) (*app, error) {
	pkgs, err := goList(ctx, dir, "-json=ImportPath,Dir,GoFiles,CgoFiles,Imports,Module,Error", "./...")
	if err != nil {
		return nil, err
	}
	if len(pkgs) == 0 || pkgs[0].Module == nil {
		return nil, fmt.Errorf("%s holds no packages of a Go module", dir)
	}
	a := &app{dir: dir, cfg: cfg, modPath: pkgs[0].Module.Path, pkgs: pkgs, tables: map[string]string{}}
	return a, a.readTables()
}

// readTables fills in the owner of each table: the module whose migrations created it, or that names it.
func (a *app) readTables() error {
	paths := slices.Concat(a.cfg.Roots, a.cfg.Shared, a.cfg.Queries)
	for _, m := range a.cfg.Modules {
		paths = slices.Concat(paths, m.Paths, m.Queries)
	}
	slices.Sort(paths)
	for _, p := range paths {
		if _, err := os.Stat(filepath.Join(a.dir, filepath.FromSlash(p))); err != nil {
			return fmt.Errorf("%s: %q: %w", ConfigFile, p, err)
		}
	}
	for _, name := range sortedKeys(a.cfg.Modules) {
		for _, t := range a.cfg.Modules[name].Tables {
			if prev, taken := a.tables[t]; taken {
				return fmt.Errorf("%s: table %s is claimed by both %s and %s", ConfigFile, t, prev, name)
			}
			a.tables[t] = name
		}
	}
	claimed := maps.Clone(a.tables)
	files, err := a.sqlUnder([]string{"."})
	if err != nil {
		return err
	}
	created := map[string]map[string]string{} // by module; "" has the migrations no module's path covers
	for _, f := range files {
		if !isMigration(f) {
			continue
		}
		sql, err := os.ReadFile(filepath.Join(a.dir, filepath.FromSlash(f)))
		if err != nil {
			return err
		}
		module := a.cfg.ownerOf(path.Dir(f)).name
		if created[module] == nil {
			created[module] = map[string]string{}
		}
		createdTables(string(sql), module, created[module])
	}
	for _, name := range sortedKeys(created) {
		for _, t := range sortedKeys(created[name]) {
			if _, ok := claimed[t]; ok || name == "" {
				continue
			}
			if prev, taken := a.tables[t]; taken {
				return fmt.Errorf("table %s belongs to both %s and %s: its migrations are in one module only", t, prev, name)
			}
			a.tables[t] = name
		}
	}
	for _, t := range sortedKeys(created[""]) {
		if _, ok := a.tables[t]; !ok {
			a.unowned = append(a.unowned, t)
		}
	}
	for _, name := range sortedKeys(a.cfg.Modules) {
		for _, t := range a.cfg.Modules[name].Reads {
			if o, ok := a.tables[t]; !ok || o == name {
				return fmt.Errorf("%s: module %s reads %q, which is no table of another module", ConfigFile, name, t)
			}
		}
	}
	return nil
}

func isMigration(file string) bool {
	return path.Base(path.Dir(file)) == "migrations"
}

// sqlUnder gives the .sql files at or below paths, sorted, leaving out test data, dependencies, directories whose
// name starts with a dot, and nested Go modules.
func (a *app) sqlUnder(paths []string) ([]string, error) {
	var out []string
	for _, p := range paths {
		root := filepath.Join(a.dir, filepath.FromSlash(p))
		err := filepath.WalkDir(root, func(file string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() {
				if file == root {
					return nil
				}
				if slices.Contains([]string{"testdata", "vendor", "node_modules"}, d.Name()) || strings.HasPrefix(d.Name(), ".") {
					return fs.SkipDir
				}
				if _, err := os.Stat(filepath.Join(file, "go.mod")); err == nil {
					return fs.SkipDir
				}
				return nil
			}
			if filepath.Ext(file) == ".sql" {
				rel, err := filepath.Rel(a.dir, file)
				if err != nil {
					return err
				}
				out = append(out, filepath.ToSlash(rel))
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	slices.Sort(out)
	return slices.Compact(out), nil
}

func (a *app) check() ([]Finding, error) {
	var out []Finding
	out = append(out, a.checkImports()...)
	sql, err := a.checkSQL()
	if err != nil {
		return nil, err
	}
	out = append(out, sql...)
	slices.SortFunc(out, func(x, y Finding) int { return strings.Compare(x.Key, y.Key) })
	return slices.CompactFunc(out, func(x, y Finding) bool { return x.Key == y.Key }), nil
}

func (a *app) checkImports() []Finding {
	var out []Finding
	used := map[[2]string]bool{}
	for _, p := range a.pkgs {
		if len(p.GoFiles)+len(p.CgoFiles) == 0 {
			continue // tests only
		}
		from, ok := a.rel(p.ImportPath)
		if !ok {
			continue
		}
		fromOwner := a.cfg.ownerOf(from)
		if fromOwner.kind == unowned {
			out = append(out, Finding{
				Key:    "unplaced " + from,
				Detail: fmt.Sprintf("%s: the package belongs to no module; add it to a module's paths, to shared or to roots in %s", from, ConfigFile),
			})
			continue
		}
		if fromOwner.kind == rootOwner {
			continue
		}
		for _, imp := range p.Imports {
			to, ok := a.rel(imp)
			if !ok {
				continue
			}
			toOwner := a.cfg.ownerOf(to)
			key := "import " + from + " -> " + to
			switch toOwner.kind {
			case unowned, sharedOwner: // unowned is reported at the package itself
			case rootOwner:
				out = append(out, Finding{Key: key, Lasting: true, Detail: fmt.Sprintf(
					"%s imports %s, which puts the application together; only a root may import it", from, to)})
			case moduleOwner:
				switch {
				case fromOwner.kind == sharedOwner:
					out = append(out, Finding{Key: key, Lasting: true, Detail: fmt.Sprintf(
						"%s is shared, so it may not import module %s (%s)", from, toOwner.name, to)})
				case fromOwner.name == toOwner.name:
				default:
					used[[2]string{fromOwner.name, toOwner.name}] = true
					if !slices.Contains(a.cfg.Modules[fromOwner.name].Uses, toOwner.name) {
						out = append(out, Finding{Key: key, Lasting: true, Detail: fmt.Sprintf(
							"%s imports %s, but module %s does not use module %s", from, to, fromOwner.name, toOwner.name)})
					}
				}
			}
		}
	}
	for _, name := range sortedKeys(a.cfg.Modules) {
		for _, use := range a.cfg.Modules[name].Uses {
			if !used[[2]string{name, use}] {
				out = append(out, Finding{
					Key:    "unneeded-use " + name + " -> " + use,
					Detail: fmt.Sprintf("module %s no longer imports module %s; remove it from uses in %s", name, use, ConfigFile),
				})
			}
		}
	}
	return append(out, a.checkCycles()...)
}

// checkCycles reports each declared use that is part of a circle of modules. Go refuses a circle of
// packages, but two modules of several packages can still each depend on the other.
func (a *app) checkCycles() []Finding {
	reach := func(from, to string) bool {
		seen, queue := map[string]bool{from: true}, []string{from}
		for len(queue) > 0 {
			next := queue[0]
			queue = queue[1:]
			if next == to {
				return true
			}
			for _, u := range a.cfg.Modules[next].Uses {
				if !seen[u] {
					seen[u] = true
					queue = append(queue, u)
				}
			}
		}
		return false
	}
	var out []Finding
	for _, name := range sortedKeys(a.cfg.Modules) {
		for _, use := range a.cfg.Modules[name].Uses {
			if reach(use, name) {
				out = append(out, Finding{Key: "cycle " + name + " -> " + use, Lasting: true, Detail: fmt.Sprintf(
					"module %s uses module %s, which leads back to %s", name, use, name)})
			}
		}
	}
	return out
}

func (a *app) checkSQL() ([]Finding, error) {
	var out []Finding
	claimed := map[string]string{}
	readsUsed := map[[2]string]bool{}
	report := func(module, file, sql string, firstLine int) {
		for _, u := range tableUses(sql, a.tables) {
			tableOwner := a.tables[u.table]
			if tableOwner == module {
				continue
			}
			where := fmt.Sprintf("%s:%d", file, firstLine+u.line-1)
			if u.write {
				out = append(out, Finding{Key: "write " + file + " -> " + u.table, Lasting: true, Detail: fmt.Sprintf(
					"%s: module %s writes %s, a table of module %s; call that module instead", where, module, u.table, tableOwner)})
				continue
			}
			readsUsed[[2]string{module, u.table}] = true
			if !slices.Contains(a.cfg.Modules[module].Reads, u.table) {
				out = append(out, Finding{Key: "read " + file + " -> " + u.table, Lasting: true, Detail: fmt.Sprintf(
					"%s: module %s reads %s, a table of module %s; call that module, or name the table in reads", where, module, u.table, tableOwner)})
			}
		}
	}
	for _, name := range sortedKeys(a.cfg.Modules) {
		m := a.cfg.Modules[name]
		files, err := a.sqlUnder(m.Paths)
		if err != nil {
			return nil, err
		}
		files = slices.DeleteFunc(files, func(f string) bool {
			o := a.cfg.ownerOf(path.Dir(f))
			return isMigration(f) || o.kind != moduleOwner || o.name != name
		})
		for _, f := range m.Queries {
			if prev, taken := claimed[f]; taken {
				return nil, fmt.Errorf("%s: %s is claimed by both %s and %s", ConfigFile, f, prev, name)
			}
			claimed[f] = name
		}
		for _, f := range append(files, m.Queries...) {
			sql, err := os.ReadFile(filepath.Join(a.dir, filepath.FromSlash(f)))
			if err != nil {
				return nil, err
			}
			report(name, f, string(sql), 1)
		}
	}
	for _, t := range a.unowned {
		out = append(out, Finding{
			Key:    "unowned " + t,
			Detail: fmt.Sprintf("table %s: its migration is in no module, so nothing checks who uses it; name it in its module's tables in %s", t, ConfigFile),
		})
	}
	files, err := a.sqlUnder(a.cfg.Queries)
	if err != nil {
		return nil, err
	}
	for _, f := range files {
		if _, ok := claimed[f]; !ok {
			out = append(out, Finding{
				Key:    "unclaimed " + f,
				Detail: fmt.Sprintf("%s: no module claims this file; name it in a module's queries in %s", f, ConfigFile),
			})
		}
	}
	if err := a.eachStatementInGo(report); err != nil {
		return nil, err
	}
	for _, name := range sortedKeys(a.cfg.Modules) {
		for _, t := range a.cfg.Modules[name].Reads {
			if !readsUsed[[2]string{name, t}] {
				out = append(out, Finding{
					Key:    "unneeded-read " + name + " -> " + t,
					Detail: fmt.Sprintf("module %s no longer reads %s; remove it from reads in %s", name, t, ConfigFile),
				})
			}
		}
	}
	return out, nil
}

// eachStatementInGo gives report the SQL written as string literals in the modules' Go files. Generated
// files are left out: sqlc's repeat the .sql files.
func (a *app) eachStatementInGo(report func(module, file, sql string, firstLine int)) error {
	for _, p := range a.pkgs {
		dir, ok := a.rel(p.ImportPath)
		if !ok {
			continue
		}
		o := a.cfg.ownerOf(dir)
		if o.kind != moduleOwner {
			continue
		}
		for _, name := range p.GoFiles {
			fset := token.NewFileSet()
			file, err := parser.ParseFile(fset, filepath.Join(p.Dir, name), nil, parser.ParseComments|parser.SkipObjectResolution)
			if err != nil {
				return err
			}
			if ast.IsGenerated(file) {
				continue
			}
			ast.Inspect(file, func(n ast.Node) bool {
				e, ok := n.(ast.Expr)
				if !ok {
					return true
				}
				s, ok := literal(e)
				if !ok {
					return true
				}
				if isSQL(s) {
					report(o.name, path.Join(dir, name), s, fset.Position(e.Pos()).Line)
				}
				return false
			})
		}
	}
	return nil
}

// literal gives the text of a string literal, or of several joined with +. A part that is not a literal
// (a variable, a call) becomes a space: the tables named around it are still seen.
func literal(e ast.Expr) (string, bool) {
	switch e := e.(type) {
	case *ast.BasicLit:
		if e.Kind != token.STRING {
			return "", false
		}
		s, err := strconv.Unquote(e.Value)
		return s, err == nil
	case *ast.ParenExpr:
		return literal(e.X)
	case *ast.BinaryExpr:
		if e.Op != token.ADD {
			return "", false
		}
		x, okX := literal(e.X)
		y, okY := literal(e.Y)
		if !okX && !okY {
			return "", false
		}
		if !okX {
			x = " "
		}
		if !okY {
			y = " "
		}
		return x + y, true
	}
	return "", false
}

func isSQL(s string) bool {
	toks := lex(s)
	if len(toks) < 3 {
		return false
	}
	switch toks[0].text {
	case "select", "insert", "update", "delete", "with", "merge", "truncate", "lock", "copy":
		return true
	}
	return false
}
