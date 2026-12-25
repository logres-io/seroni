package fwcli

import (
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"path"
	"regexp"
	"slices"
	"strings"
)

//go:embed all:_template/blood-service
var bloodTemplateFS embed.FS

const (
	bloodTemplateRoot = "_template/blood-service"
	// bloodManifest is the manifest of a Blood package, at the top of a service.
	bloodManifest = "package.blood"
	// bloodFrameworkPackage is the core package of the Blood port.
	bloodFrameworkPackage = "seroni"
)

// bloodFrameworkSource is a framework package in package.blood: the repository, the commit and the
// package's folder. The port has no releases, so a service names a commit of the repository.
var bloodFrameworkSource = regexp.MustCompile(`Dep \{ name: "(seroni[a-z.]*)", source: \.Git \{ url: "https://github\.com/logres-io/seroni\.git", rev: "([0-9a-f]{40})", path: "(blood/[a-z-]+)" \}`)

// bloodKeywords are the words of Blood that cannot name a namespace.
var bloodKeywords = []string{
	"as", "break", "catch", "const", "continue", "defer", "else", "enum", "errdefer", "extern", "fail",
	"fails", "false", "fn", "for", "if", "impl", "in", "is", "layer", "let", "loop", "match", "move",
	"mut", "namespace", "needs", "priv", "provide", "pub", "recur", "region", "requires", "return",
	"self", "service", "struct", "test", "trait", "true", "try", "type", "unsafe", "use", "view",
	"where", "while",
}

// bloodReservedApps are the names of packages that the service uses, or that Blood brings.
var bloodReservedApps = []string{
	"ansi", "http", "md", "pg", "pool", "regex", "schedule", "seroni", "sql", "std", "tls",
}

// bloodReservedPlurals are the files the service has beside the aggregate's.
var bloodReservedPlurals = []string{"api", "definitions", "main", "package", "service", "workspace"}

// bloodReservedTypes are the types of Blood's prelude, and those that the template takes from the
// framework, that an aggregate's type would hide.
var bloodReservedTypes = []string{
	"Bound", "Box", "Flags", "Gen", "Map", "NotFound", "Option", "Ordering", "Overflow", "Range",
	"Result", "Reverse", "Self", "Set", "Tape", "Unsafe", "Uuid", "Vec",
}

var (
	bloodType  = regexp.MustCompile(`(?m)^(?:pub |priv )*(?:struct|enum|layer|service) ([A-Za-z]+)`)
	bloodLocal = regexp.MustCompile(`\b(?:let|for|defer) (?:mut )?([a-z_][a-z0-9_]*)\b|[(,] ?(?:mut |move )?([a-z_][a-z0-9_]*): `)
)

// renderBlood returns every file seroni new --lang blood writes for the answers, in path order.
func renderBlood(a Answers) ([]file, error) {
	rep := replacer(a)
	var out []file
	err := fs.WalkDir(bloodTemplateFS, bloodTemplateRoot, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := bloodTemplateFS.ReadFile(p)
		if err != nil {
			return err
		}
		rel := strings.TrimPrefix(p, bloodTemplateRoot+"/")
		text := rep.Replace(string(data))
		switch rel {
		case "AGENTS.md":
			out = append(out, file{"CLAUDE.md", []byte(text), 0o644})
		case openAPIPath:
			text = sortOpenAPI(text)
		}
		out = append(out, file{rep.Replace(rel), []byte(text), 0o644})
		return nil
	})
	if err != nil {
		return nil, err
	}
	skills, err := skillFiles(bloodSkills)
	if err != nil {
		return nil, err
	}
	out = append(out, skills...)
	record, err := json.MarshalIndent(Record{
		Template: "blood-service", FW: Version(), Modules: bloodModuleSet(), Answers: a, Skills: Version(),
	}, "", "  ")
	if err != nil {
		return nil, err
	}
	out = append(out, file{recordPath, append(record, '\n'), 0o644})
	slices.SortFunc(out, func(x, y file) int { return strings.Compare(x.path, y.path) })
	return out, nil
}

// bloodModuleSet is the commit of the framework that the embedded package.blood names.
func bloodModuleSet() map[string]string {
	raw, err := bloodTemplateFS.ReadFile(path.Join(bloodTemplateRoot, bloodManifest))
	if err != nil {
		panic("fw: the embedded Blood template has no " + bloodManifest + ": " + err.Error())
	}
	m := bloodFrameworkSource.FindStringSubmatch(string(raw))
	if m == nil || m[1] != bloodFrameworkPackage {
		panic("fw: the embedded Blood template's " + bloodManifest + " does not name " + bloodFrameworkPackage + " first")
	}
	return map[string]string{bloodFrameworkPackage: "git:https://github.com/logres-io/seroni@" + m[2]}
}

// bloodTemplateNames are the types and the lower-case names of the Blood template's sources that are
// not made from the aggregate's tokens.
func bloodTemplateNames() (types, locals []string, err error) {
	s := formsOf(sampleBlood)
	err = fs.WalkDir(bloodTemplateFS, bloodTemplateRoot, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(p, ".blood") {
			return err
		}
		src, err := bloodTemplateFS.ReadFile(p)
		if err != nil {
			return err
		}
		for _, m := range bloodType.FindAllStringSubmatch(string(src), -1) {
			if !strings.Contains(m[1], s.aggPascal) {
				types = append(types, m[1])
			}
		}
		for _, m := range bloodLocal.FindAllStringSubmatch(string(src), -1) {
			locals = append(locals, m[1]+m[2])
		}
		return nil
	})
	slices.Sort(types)
	slices.Sort(locals)
	return slices.Compact(types), slices.Compact(locals), err
}

// checkBloodNames refuses names that the generated service could not be compiled with.
func (a Answers) checkBloodNames() []string {
	f := formsOf(a)
	types, locals, err := bloodTemplateNames()
	if err != nil {
		return []string{err.Error()}
	}
	var problems []string
	// The application's code is the namespace of every file, so a variable of that name would hide it.
	switch {
	case slices.Contains(bloodKeywords, f.appSnake):
		problems = append(problems, fmt.Sprintf("--app %q: %s is a Blood keyword", a.App, f.appSnake))
	case slices.Contains(bloodReservedApps, f.appSnake) || slices.Contains(locals, f.appSnake):
		problems = append(problems, fmt.Sprintf("--app %q: the service's code already uses the name %s", a.App, f.appSnake))
	}
	if slices.Contains(bloodReservedPlurals, f.plSnake) {
		problems = append(problems, fmt.Sprintf("--plural %q: the service has a file %s.blood already", a.Plural, f.plSnake))
	}
	if slices.Contains(types, f.aggPascal) || slices.Contains(bloodReservedTypes, f.aggPascal) {
		problems = append(problems, fmt.Sprintf("--aggregate %q: the name %s is taken by Blood or by the template's own code", a.Aggregate, f.aggPascal))
	}
	return problems
}
