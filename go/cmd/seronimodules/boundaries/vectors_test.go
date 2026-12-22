package boundaries

import (
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func readVector(t *testing.T, name string, into any) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "conformance", "modules", name))
	if err != nil {
		t.Skipf("the conformance vectors are in the framework's repository only: %v", err)
	}
	if err := json.Unmarshal(raw, into); err != nil {
		t.Fatal(err)
	}
}

func TestSQLMatchesTheSharedVector(t *testing.T) {
	t.Parallel()
	var v struct {
		Known []string
		Uses  []struct {
			Name, SQL string
			Expect    []struct {
				Table string
				Write bool
				Line  int
			}
		}
		Owned []struct {
			Name       string
			Migrations []string
			Expect     []string
		}
	}
	readVector(t, "sql.json", &v)
	known := map[string]string{}
	for _, k := range v.Known {
		known[k] = "some module"
	}
	for _, c := range v.Uses {
		got := tableUses(c.SQL, known)
		same := len(got) == len(c.Expect)
		for i := 0; same && i < len(got); i++ {
			e := c.Expect[i]
			same = got[i].table == e.Table && got[i].write == e.Write && (e.Line == 0 || got[i].line == e.Line)
		}
		if !same {
			t.Errorf("%s: got %+v, want %+v", c.Name, got, c.Expect)
		}
	}
	for _, c := range v.Owned {
		owned := map[string]string{}
		for _, m := range c.Migrations {
			createdTables(m, "m", owned)
		}
		if got := slices.Sorted(maps.Keys(owned)); !slices.Equal(got, c.Expect) {
			t.Errorf("%s: got %v, want %v", c.Name, got, c.Expect)
		}
	}
}

func TestRulesMatchTheSharedVector(t *testing.T) {
	t.Parallel()
	var v struct {
		Cases []struct {
			Name     string
			Config   json.RawMessage
			Units    []string
			Imports  [][2]string
			Files    map[string]string
			Baseline []string
			Expect   struct {
				New, Fixed []string
				Error      bool
			}
		}
	}
	readVector(t, "rules.json", &v)
	const mod = "example.com/shop"
	path := func(unit string) string {
		if unit == "." {
			return mod
		}
		return mod + "/" + unit
	}
	for _, c := range v.Cases {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			all := maps.Clone(c.Files)
			all[ConfigFile] = string(c.Config)
			dir := write(t, all)
			for _, u := range c.Units {
				if err := os.MkdirAll(filepath.Join(dir, u), 0o750); err != nil {
					t.Fatal(err)
				}
			}
			found, err := func() ([]Finding, error) {
				cfg, err := loadConfig(dir)
				if err != nil {
					return nil, err
				}
				a := &app{dir: dir, cfg: cfg, modPath: mod, tables: map[string]string{}}
				for _, u := range c.Units {
					p := listedPackage{ImportPath: path(u), Dir: filepath.Join(dir, u), CgoFiles: []string{"x.go"}}
					for _, i := range c.Imports {
						if i[0] == u {
							p.Imports = append(p.Imports, path(i[1]))
						}
					}
					a.pkgs = append(a.pkgs, p)
				}
				if err := a.readTables(); err != nil {
					return nil, err
				}
				return a.check()
			}()
			if (err != nil) != c.Expect.Error {
				t.Fatalf("error %v, want one: %v", err, c.Expect.Error)
			}
			fresh, fixed := compare(found, c.Baseline)
			keys := make([]string, 0, len(fresh))
			for _, f := range fresh {
				keys = append(keys, f.Key)
			}
			if !slices.Equal(keys, c.Expect.New) {
				t.Errorf("new: got %q, want %q", keys, c.Expect.New)
			}
			if c.Expect.Fixed != nil && !slices.Equal(fixed, c.Expect.Fixed) {
				t.Errorf("fixed: got %q, want %q", fixed, c.Expect.Fixed)
			}
		})
	}
}
