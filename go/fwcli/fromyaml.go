package fwcli

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"go.yaml.in/yaml/v3"
)

// runConfig runs `seroni config ...`; the only subcommand is from-yaml.
func runConfig(args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 || args[0] != "from-yaml" {
		return usageError{errors.New("usage: seroni config from-yaml [dir]")}
	}
	fset := flag.NewFlagSet("seroni config from-yaml", flag.ContinueOnError)
	fset.SetOutput(stderr)
	if err := fset.Parse(args[1:]); err != nil {
		return usageError{err}
	}
	if fset.NArg() > 1 {
		return usageError{errors.New("usage: seroni config from-yaml [dir]")}
	}
	dir := "."
	if fset.NArg() == 1 {
		dir = fset.Arg(0)
	}
	return fromYAML(dir, stdout)
}

// envLine is one converted setting.
type envLine struct {
	name  string
	value string
	key   string // the dotted key it came from
}

// fromYAMLResult is what a directory's YAML files become.
type fromYAMLResult struct {
	env        []envLine            // .env
	local      []envLine            // .env.local
	deployment map[string][]envLine // other application-<env>.yaml, by environment
	notes      []string
	instances  map[string][]string // "database"/"redis" -> instance names, the default first
}

var secretWord = regexp.MustCompile(`(?i)(password|secret|token|keys?)$`)

// fromYAML converts the contract's section 9 files of dir (application.yaml, application-local.yaml,
// secrets.local.yaml, other application-<env>.yaml; in dir itself or in dir/config) into .env and
// .env.local in dir, and prints the environment variables of every other environment. It refuses to
// overwrite an existing file and writes nothing when anything is wrong.
func fromYAML(dir string, stdout io.Writer) error {
	src := dir
	if _, err := os.Stat(filepath.Join(dir, "application.yaml")); errors.Is(err, fs.ErrNotExist) {
		if _, err := os.Stat(filepath.Join(dir, "config", "application.yaml")); err == nil {
			src = filepath.Join(dir, "config")
		}
	}
	res, err := convertYAML(src)
	if err != nil {
		return err
	}
	targets := map[string][]envLine{".env": res.env, ".env.local": res.local}
	for _, name := range slices.Sorted(maps.Keys(targets)) {
		if len(targets[name]) == 0 {
			continue
		}
		if _, err := os.Stat(filepath.Join(dir, name)); err == nil {
			return fmt.Errorf("%s exists: it is not overwritten; move it away, or merge by hand", filepath.Join(dir, name))
		}
	}
	for _, name := range slices.Sorted(maps.Keys(targets)) {
		lines := targets[name]
		if len(lines) == 0 {
			continue
		}
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(renderEnv(name, lines)), 0o600); err != nil {
			return err
		}
		fmt.Fprintf(stdout, "wrote %s (%d settings)\n", path, len(lines))
	}
	for _, e := range slices.Sorted(maps.Keys(res.deployment)) {
		fmt.Fprintf(stdout, "\nthe environment variables of the deployment %q (give them to the deployment, not to a file in the image):\n", e)
		for _, l := range res.deployment[e] {
			fmt.Fprintf(stdout, "  %s=%s\n", l.name, quoteEnvValue(l.value))
		}
	}
	for _, kind := range slices.Sorted(maps.Keys(res.instances)) {
		names := res.instances[kind]
		if len(names) == 1 && names[0] == "main" {
			continue
		}
		pkg := map[string]string{"database": "database", "redis": "redisfw"}[kind]
		quoted := make([]string, len(names))
		for i, n := range names {
			quoted[i] = `"` + n + `"`
		}
		fmt.Fprintf(stdout, "\ndeclare the %s instances in code (the first is the default): %s.Declare(app, %s.Instances(%s))\n",
			kind, pkg, pkg, strings.Join(quoted, ", "))
	}
	for _, n := range res.notes {
		fmt.Fprintf(stdout, "\n%s\n", n)
	}
	fmt.Fprintf(stdout, "\nNow delete the YAML files: start-up fails while application.yaml, application-*.yaml or secrets.local.yaml exist.\n")
	return nil
}

// convertYAML reads the files of dir.
func convertYAML(dir string) (*fromYAMLResult, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	res := &fromYAMLResult{deployment: map[string][]envLine{}, instances: map[string][]string{}}
	type fileKind int
	const (
		base fileKind = iota
		local
		secrets
		other
	)
	files := map[string]struct {
		path string
		kind fileKind
		env  string
	}{}
	for _, e := range entries {
		n := e.Name()
		switch {
		case e.IsDir():
		case n == "application.yaml":
			files[n] = struct {
				path string
				kind fileKind
				env  string
			}{filepath.Join(dir, n), base, ""}
		case n == "application-local.yaml":
			files[n] = struct {
				path string
				kind fileKind
				env  string
			}{filepath.Join(dir, n), local, "local"}
		case n == "secrets.local.yaml":
			files[n] = struct {
				path string
				kind fileKind
				env  string
			}{filepath.Join(dir, n), secrets, ""}
		case strings.HasPrefix(n, "application-") && strings.HasSuffix(n, ".yaml"):
			env := strings.TrimSuffix(strings.TrimPrefix(n, "application-"), ".yaml")
			files[n] = struct {
				path string
				kind fileKind
				env  string
			}{filepath.Join(dir, n), other, env}
		}
	}
	if len(files) == 0 {
		return nil, fmt.Errorf("no application.yaml, application-<env>.yaml or secrets.local.yaml in %s", dir)
	}
	flat := map[fileKind]map[string]string{base: {}, local: {}, secrets: {}}
	names := map[string][]string{} // instance names by kind, in file order
	for _, n := range slices.Sorted(maps.Keys(files)) {
		f := files[n]
		m, order, err := readFlat(f.path)
		if err != nil {
			return nil, err
		}
		for _, key := range order {
			collectInstance(names, key)
		}
		if f.kind == other {
			var lines []envLine
			for _, key := range order {
				if l, ok := res.line(key, m[key]); ok {
					lines = append(lines, l)
				}
			}
			res.deployment[f.env] = lines
		} else {
			maps.Copy(flat[f.kind], m)
		}
	}
	// application-local.yaml overrides application.yaml, so a key of both is one line
	merged := map[string]string{}
	maps.Copy(merged, flat[base])
	maps.Copy(merged, flat[local])
	for _, key := range slices.Sorted(maps.Keys(merged)) {
		l, ok := res.line(key, merged[key])
		if !ok {
			continue
		}
		if secretWord.MatchString(key) && strings.TrimSpace(merged[key]) != "" {
			res.local = append(res.local, l)
			res.notes = append(res.notes, fmt.Sprintf("%s holds a value that looks like a secret; it is in .env.local, because a secret in .env fails the start.", key))
			continue
		}
		res.env = append(res.env, l)
	}
	for _, key := range slices.Sorted(maps.Keys(flat[secrets])) {
		if l, ok := res.line(key, flat[secrets][key]); ok {
			res.local = append(res.local, l)
		}
	}
	for _, kind := range []string{"database", "redis"} {
		if ns := names[kind]; len(ns) > 0 {
			res.instances[kind] = orderInstances(ns, merged[kind+".default"])
		}
	}
	res.notes = slices.Compact(res.notes)
	return res, nil
}

// line converts one key; it drops the keys that are code now and notes why.
func (r *fromYAMLResult) line(key, value string) (envLine, bool) {
	switch {
	case key == "database.default" || key == "redis.default":
		note := fmt.Sprintf("%s is not converted: the first instance named in code is the default.", key)
		if !slices.Contains(r.notes, note) {
			r.notes = append(r.notes, note)
		}
		return envLine{}, false
	case strings.Contains(key, ".instances.") && !strings.HasPrefix(key, "database.") && !strings.HasPrefix(key, "redis."):
		note := fmt.Sprintf("%s is not converted: the instances of %s are declared in code now.", key, strings.SplitN(key, ".", 2)[0])
		if !slices.Contains(r.notes, note) {
			r.notes = append(r.notes, note)
		}
		return envLine{}, false
	}
	return envLine{name: envName(key), value: value, key: key}, true
}

// collectInstance records the instance name a database.instances.<n>... or redis.instances.<n>... key names.
func collectInstance(names map[string][]string, key string) {
	parts := strings.Split(key, ".")
	if len(parts) >= 3 && parts[1] == "instances" && (parts[0] == "database" || parts[0] == "redis") {
		if !slices.Contains(names[parts[0]], parts[2]) {
			names[parts[0]] = append(names[parts[0]], parts[2])
		}
	}
}

// orderInstances puts the configured default first.
func orderInstances(names []string, def string) []string {
	out := slices.Clone(names)
	if i := slices.Index(out, def); i > 0 {
		out = slices.Insert(slices.Delete(out, i, i+1), 0, def)
	}
	return out
}

// readFlat reads a YAML file into dotted keys (a list becomes comma-separated text), in file order.
func readFlat(path string) (map[string]string, []string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, nil, err
	}
	var root yaml.Node
	if err := yaml.Unmarshal(data, &root); err != nil {
		return nil, nil, fmt.Errorf("%s: %w", path, err)
	}
	m := map[string]string{}
	var order []string
	if len(root.Content) == 0 {
		return m, order, nil
	}
	top := root.Content[0]
	if top.Kind != yaml.MappingNode {
		return nil, nil, fmt.Errorf("%s: the top level is not a mapping", path)
	}
	var walk func(prefix string, n *yaml.Node) error
	walk = func(prefix string, n *yaml.Node) error {
		switch n.Kind {
		case yaml.MappingNode:
			for i := 0; i+1 < len(n.Content); i += 2 {
				k := n.Content[i].Value
				key := k
				if prefix != "" {
					key = prefix + "." + k
				}
				if err := walk(key, n.Content[i+1]); err != nil {
					return err
				}
			}
		case yaml.SequenceNode:
			var items []string
			for _, c := range n.Content {
				if c.Kind != yaml.ScalarNode {
					return fmt.Errorf("%s: %s: a list of anything but plain values has no .env form", path, prefix)
				}
				items = append(items, c.Value)
			}
			m[prefix] = strings.Join(items, ",")
			order = append(order, prefix)
		case yaml.ScalarNode:
			v := n.Value
			if n.Tag == "!!null" {
				v = ""
			}
			m[prefix] = v
			order = append(order, prefix)
		case yaml.DocumentNode, yaml.AliasNode:
			return fmt.Errorf("%s: %s: an alias or a nested document has no .env form", path, prefix)
		default:
			return fmt.Errorf("%s: %s: unsupported YAML", path, prefix)
		}
		return nil
	}
	if err := walk("", top); err != nil {
		return nil, nil, err
	}
	return m, order, nil
}

// envName is the environment variable name of a dotted key: upper case, '.' and '-' as '_'.
func envName(key string) string {
	return strings.ToUpper(strings.NewReplacer(".", "_", "-", "_").Replace(key))
}

var plainValue = regexp.MustCompile(`^[A-Za-z0-9_./:@%+,-]*$`)

// quoteEnvValue writes a value as the .env format reads it back.
func quoteEnvValue(v string) string {
	if plainValue.MatchString(v) {
		return v
	}
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`, "\n", `\n`).Replace(v) + `"`
}

func renderEnv(name string, lines []envLine) string {
	var b strings.Builder
	if name == ".env" {
		b.WriteString("# Written by `seroni config from-yaml`. Read only when APP_ENV is local or test; a deployment gives these as environment variables.\n")
	} else {
		b.WriteString("# Written by `seroni config from-yaml`: secrets, never committed (git-ignore this file).\n")
	}
	for _, l := range lines {
		fmt.Fprintf(&b, "%s=%s\n", l.name, quoteEnvValue(l.value))
	}
	return b.String()
}
