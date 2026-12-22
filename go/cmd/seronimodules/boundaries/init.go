package boundaries

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"go.yaml.in/yaml/v3"
)

const configHeader = `# The application's modules, what each may import, and what it owns; checked by seronimodules
# (go run seroni.logres.io/go/cmd/seronimodules check). A new line in uses or reads is a decision
# about the design: say why in the commit.
`

// runInit writes a first modules.yaml from the application as it is: one module for each directory of
// internal/ (or of the top, for packages outside it), a module's uses as its imports are now. The
// command's own packages (main, app, tools) are roots, and a directory that imports no module and is
// imported by two or more is shared. It is a start to edit, not an answer.
func runInit(ctx context.Context, dir string, stdout io.Writer) error {
	file := filepath.Join(dir, ConfigFile)
	if _, err := os.Stat(file); err == nil {
		return errors.New(ConfigFile + " exists already")
	}
	pkgs, err := goList(ctx, dir, "-json=ImportPath,Dir,GoFiles,CgoFiles,Imports,Module,Error", "./...")
	if err != nil {
		return err
	}
	if len(pkgs) == 0 || pkgs[0].Module == nil {
		return fmt.Errorf("%s holds no packages of a Go module", dir)
	}
	a := &app{dir: dir, modPath: pkgs[0].Module.Path, pkgs: pkgs, cfg: &Config{}}
	unit := func(rel string) string {
		parts := strings.Split(rel, "/")
		if parts[0] == "internal" && len(parts) > 1 {
			return path.Join(parts[0], parts[1])
		}
		return parts[0]
	}
	isRoot := func(u string) bool {
		return u == "." || u == "app" || u == "internal/app" || u == "tools" || u == "cmd"
	}
	uses, usedBy := map[string][]string{}, map[string][]string{}
	for _, p := range pkgs {
		rel, _ := a.rel(p.ImportPath)
		from := unit(rel)
		if _, ok := uses[from]; !ok {
			uses[from] = nil
		}
		for _, imp := range p.Imports {
			if to, ok := a.rel(imp); ok && unit(to) != from {
				if !slices.Contains(uses[from], unit(to)) {
					uses[from] = append(uses[from], unit(to))
				}
				if !isRoot(from) && !slices.Contains(usedBy[unit(to)], from) {
					usedBy[unit(to)] = append(usedBy[unit(to)], from)
				}
			}
		}
	}
	cfg := Config{Version: 1, Modules: map[string]Module{}}
	shared := map[string]bool{}
	for changed := true; changed; {
		changed = false
		for u, to := range uses {
			hasSQL, err := a.sqlUnder([]string{u})
			if err != nil {
				return err
			}
			onlyShared := !slices.ContainsFunc(to, func(t string) bool { return !shared[t] })
			if !shared[u] && !isRoot(u) && len(hasSQL) == 0 && onlyShared && len(usedBy[u]) > 1 {
				shared[u], changed = true, true
			}
		}
	}
	for _, u := range sortedKeys(uses) {
		switch {
		case isRoot(u):
			cfg.Roots = append(cfg.Roots, u)
		case shared[u]:
			cfg.Shared = append(cfg.Shared, u)
		default:
			m := Module{Paths: []string{u}}
			for _, to := range uses[u] {
				if !shared[to] && !isRoot(to) {
					m.Uses = append(m.Uses, path.Base(to))
				}
			}
			slices.Sort(m.Uses)
			cfg.Modules[path.Base(u)] = m
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "sql")); err == nil {
		cfg.Queries = []string{"sql"}
	}
	var b strings.Builder
	b.WriteString(configHeader)
	enc := yaml.NewEncoder(&b)
	enc.SetIndent(2)
	if err := enc.Encode(cfg); err != nil {
		return err
	}
	if err := os.WriteFile(file, []byte(b.String()), 0o644); err != nil { //nolint:gosec // a source file, read by everyone
		return err
	}
	_, _ = fmt.Fprintf(stdout, "wrote %s: %d modules; edit it, then run check\n", ConfigFile, len(cfg.Modules))
	return nil
}
