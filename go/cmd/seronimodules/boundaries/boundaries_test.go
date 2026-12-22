package boundaries

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const goodConfig = `version: 1
roots: [., tools]
shared: [internal/own]
modules:
  orders:
    paths: [internal/orders]
  transport:
    paths: [internal/transport]
    uses: [orders]
    reads: [orders]
`

// files is an application of two modules that breaks no rule.
func files() map[string]string {
	return map[string]string{
		"go.mod":                      "module example.com/shop\n\ngo 1.27\n",
		"modules.yaml":                goodConfig,
		"main.go":                     "package main\n\nimport _ \"example.com/shop/internal/transport\"\n\nfunc main() {}\n",
		"tools/gen/gen.go":            "package gen\n",
		"internal/own/own.go":         "package own\n\nfunc F() {}\n",
		"internal/orders/orders.go":   "package orders\n\nimport \"example.com/shop/internal/own\"\n\nfunc Used() { own.F() }\n\nfunc Unused() {}\n\nfunc ForTests() {}\n",
		"internal/orders/sql/o.sql":   "-- name: One :one\nSELECT id FROM orders;\n",
		"internal/transport/trips.go": "package transport\n\nimport \"example.com/shop/internal/orders\"\n\nfunc T() { orders.Used() }\n",
		"internal/transport/trips_test.go": "package transport\n\nimport (\n\t\"testing\"\n\n\t\"example.com/shop/internal/orders\"\n)\n\n" +
			"func TestT(t *testing.T) { orders.ForTests() }\n",
		"internal/transport/sql/t.sql":                "-- name: Two :one\nSELECT 1 FROM trips JOIN orders USING (id);\n",
		"internal/orders/migrations/V0001__a.sql":     "CREATE TABLE orders (id text);\n",
		"internal/transport/migrations/V0001__b.sql":  "CREATE TABLE trips (id text);\n",
		"internal/transport/testdata/ignored/bad.sql": "DELETE FROM orders;\n",
	}
}

func write(t *testing.T, all map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for name, content := range all {
		file := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(file), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func run(t *testing.T, wantCode int, args ...string) string {
	t.Helper()
	var out, errOut bytes.Buffer
	if code := Main(t.Context(), args, &out, &errOut); code != wantCode {
		t.Fatalf("%v: exit %d, want %d\n%s%s", args, code, wantCode, out.String(), errOut.String())
	}
	return out.String() + errOut.String()
}

func TestCheck(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		name string
		edit func(f map[string]string)
		code int
		want string
	}{
		{"an application that keeps its rules", func(map[string]string) {}, 0, "module boundaries hold"},
		{"an import the module does not declare", func(f map[string]string) {
			f["modules.yaml"] = strings.Replace(goodConfig, "    uses: [orders]\n", "", 1)
		}, 1, "module transport does not use module orders"},
		{"a use that is not needed", func(f map[string]string) {
			f["internal/transport/trips.go"] = "package transport\n"
		}, 1, "module transport no longer imports module orders"},
		{"a package nobody placed", func(f map[string]string) {
			f["internal/new/new.go"] = "package new\n"
		}, 1, "internal/new: the package belongs to no module"},
		{"a shared package that imports a module", func(f map[string]string) {
			f["internal/orders/orders.go"] = "package orders\n\nfunc Used() {}\n\nfunc ForTests() {}\n"
			f["internal/own/own.go"] = "package own\n\nimport _ \"example.com/shop/internal/orders\"\n"
		}, 1, "internal/own is shared, so it may not import module orders"},
		{"a module that imports a root", func(f map[string]string) {
			f["tools/t/t.go"] = "package t\n"
			f["internal/orders/more.go"] = "package orders\n\nimport _ \"example.com/shop/tools/t\"\n"
		}, 1, "only a root may import it"},
		{"modules that use each other", func(f map[string]string) {
			f["internal/orders/late/late.go"] = "package late\n\nimport _ \"example.com/shop/internal/transport\"\n"
			f["modules.yaml"] = strings.Replace(goodConfig, "[internal/orders]\n", "[internal/orders]\n    uses: [transport]\n", 1)
		}, 1, "module orders uses module transport, which leads back to orders"},
		{"a read that is not declared", func(f map[string]string) {
			f["modules.yaml"] = strings.Replace(goodConfig, "    reads: [orders]\n", "", 1)
		}, 1, "internal/transport/sql/t.sql:2: module transport reads orders"},
		{"a read that is not needed", func(f map[string]string) {
			f["internal/transport/sql/t.sql"] = "SELECT 1 FROM trips;\n"
		}, 1, "module transport no longer reads orders"},
		{"a write, which reads does not allow", func(f map[string]string) {
			f["internal/transport/sql/t.sql"] += "UPDATE orders SET id = 1;\n"
		}, 1, "module transport writes orders, a table of module orders"},
		{"a write in a Go string", func(f map[string]string) {
			f["internal/transport/raw.go"] = "package transport\n\nconst q = \"DELETE FROM \" +\n\t\"orders\"\n"
		}, 1, "internal/transport/raw.go:3: module transport writes orders"},
		{"a query file nobody claims", func(f map[string]string) {
			f["sql/x.sql"] = "SELECT 1;\n"
			f["modules.yaml"] = strings.Replace(goodConfig, "shared:", "queries: [sql]\nshared:", 1)
		}, 1, "sql/x.sql: no module claims this file"},
		{"a table with two owners", func(f map[string]string) {
			f["internal/transport/migrations/V0002__c.sql"] = "CREATE TABLE orders (id text);\n"
		}, 2, "table orders belongs to both orders and transport"},
		{"a table claimed from the module whose migration made it", func(f map[string]string) {
			f["internal/orders/migrations/V0002__c.sql"] = "CREATE TABLE notes (id text);\n"
			f["internal/transport/sql/n.sql"] = "INSERT INTO notes VALUES (1);\n"
			f["modules.yaml"] = goodConfig + "    tables: [notes]\n"
		}, 0, "module boundaries hold"},
		{"a table claimed twice", func(f map[string]string) {
			f["modules.yaml"] = strings.Replace(goodConfig, "[internal/orders]\n", "[internal/orders]\n    tables: [notes]\n", 1) + "    tables: [notes]\n"
		}, 2, "table notes is claimed by both orders and transport"},
		{"a mistyped key", func(f map[string]string) {
			f["modules.yaml"] = strings.Replace(goodConfig, "uses:", "use:", 1)
		}, 2, "field use not found"},
		{"a use of no module", func(f map[string]string) {
			f["modules.yaml"] = strings.Replace(goodConfig, "uses: [orders]", "uses: [order]", 1)
		}, 2, `module transport uses "order", which is not another module`},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			f := files()
			c.edit(f)
			if out := run(t, c.code, "check", "-dir", write(t, f)); !strings.Contains(out, c.want) {
				t.Errorf("output %q does not say %q", out, c.want)
			}
		})
	}
}

func TestTheBaselineOnlyShrinks(t *testing.T) {
	t.Parallel()
	f := files()
	f["internal/transport/sql/t.sql"] += "UPDATE orders SET id = 1;\n"
	dir := write(t, f)
	sql := filepath.Join(dir, "internal", "transport", "sql", "t.sql")

	run(t, 1, "check", "-dir", dir)
	run(t, 1, "baseline", "-dir", dir) // a new finding is not added without being asked
	run(t, 1, "check", "-dir", dir)
	run(t, 0, "baseline", "-accept-new", "-dir", dir)
	run(t, 0, "check", "-dir", dir)

	// moving the statement is not a new finding, and fixing it must take the line out
	if err := os.WriteFile(sql, []byte("\n\n"+f["internal/transport/sql/t.sql"]), 0o600); err != nil {
		t.Fatal(err)
	}
	run(t, 0, "check", "-dir", dir)
	if err := os.WriteFile(sql, []byte(files()["internal/transport/sql/t.sql"]), 0o600); err != nil {
		t.Fatal(err)
	}
	if out := run(t, 1, "check", "-dir", dir); !strings.Contains(out, "is fixed; remove it") {
		t.Errorf("check says %q", out)
	}
	run(t, 0, "baseline", "-dir", dir)
	if _, err := os.Stat(filepath.Join(dir, BaselineFile)); !os.IsNotExist(err) {
		t.Errorf("the empty baseline is still there: %v", err)
	}
}

func TestAMistakeInTheConfigurationIsNeverBaselined(t *testing.T) {
	t.Parallel()
	f := files()
	f["internal/new/new.go"] = "package new\n"
	dir := write(t, f)
	run(t, 1, "baseline", "-accept-new", "-dir", dir)
	run(t, 1, "check", "-dir", dir)
}

func TestExports(t *testing.T) {
	t.Parallel()
	f := files()
	f["internal/orders/shown.go"] = `package orders

type Shown struct{ In Inner }

func (Shown) By(ByMethod) {}

type ByMethod struct{}

type Inner struct{}

type Hidden struct{}

func (Hidden) Close() error { return nil }

func (Hidden) Lonely() {}

func Make() Shown { return Shown{} }
`
	f["internal/transport/trips.go"] = "package transport\n\nimport \"example.com/shop/internal/orders\"\n\nfunc T() { orders.Used(); _ = orders.Make() }\n"
	dir := write(t, f)
	out := run(t, 0, "exports", "-module", "orders", "-dir", dir)
	for _, want := range []string{
		"internal/orders/orders.go:7: Unused\n",
		"ForTests (only a test of another package uses it)",
		"Hidden\n",
		"orders: 3 exported names",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q:\n%s", want, out)
		}
	}
	for _, not := range []string{"Used\n", "Shown", "Inner", "Make", "ByMethod", "Hidden.Close", "Hidden.Lonely"} {
		for line := range strings.Lines(out) {
			if strings.Contains(line, ": "+not) {
				t.Errorf("%q is listed: %s", not, line)
			}
		}
	}
	if keys := run(t, 0, "exports", "-keys", "-module", "orders", "-dir", dir); strings.Contains(keys, "ForTests") || !strings.Contains(keys, "internal/orders Unused\n") {
		t.Errorf("keys: %q", keys)
	}
}

func TestInitWritesAConfigurationThatChecks(t *testing.T) {
	t.Parallel()
	f := files()
	delete(f, "modules.yaml")
	f["internal/transport/sql/t.sql"] = "SELECT 1 FROM trips;\n"
	f["internal/transport/own.go"] = "package transport\n\nimport _ \"example.com/shop/internal/own\"\n"
	dir := write(t, f)
	run(t, 0, "init", "-dir", dir)
	run(t, 0, "check", "-dir", dir)
	run(t, 2, "init", "-dir", dir)
}

func TestUsageErrors(t *testing.T) {
	t.Parallel()
	run(t, 2)
	run(t, 2, "nonsense")
	run(t, 2, "check", "extra")
}
