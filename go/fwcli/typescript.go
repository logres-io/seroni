package fwcli

import (
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"maps"
	"path"
	"regexp"
	"slices"
	"strings"
)

//go:embed all:_template/ts-service
var tsTemplateFS embed.FS

const (
	tsTemplateRoot = "_template/ts-service"
	// tsFrameworkPackage is the core package of the TypeScript framework.
	tsFrameworkPackage = "@seroni/core"
	tsFrameworkScope   = "@seroni/"
)

// tsFrameworkURL is where a framework package comes from: a tarball of one release of the
// repository (scripts/release-ts.sh attaches them), so no package registry is involved.
var tsFrameworkURL = regexp.MustCompile(`^(https://github\.com/logres-io/seroni)/releases/download/(ts-v(\d+\.\d+\.\d+))/seroni-([a-z-]+)-(\d+\.\d+\.\d+)\.tgz$`)

// tsReservedPlurals are the names the plural may not take: it names the aggregate's module, its
// migration set, its tag and its admin section, beside those of the framework.
var tsReservedPlurals = []string{"about", "admin", "auth", "config", "core", "database", "flowcatalyst", "http", "me", "outbox"}

// renderTS returns every file seroni new --lang ts writes for the answers, in path order.
func renderTS(a Answers) ([]file, error) {
	rep := replacer(a)
	var out []file
	err := fs.WalkDir(tsTemplateFS, tsTemplateRoot, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := tsTemplateFS.ReadFile(p)
		if err != nil {
			return err
		}
		rel := strings.TrimPrefix(p, tsTemplateRoot+"/")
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
	skills, err := skillFiles()
	if err != nil {
		return nil, err
	}
	out = append(out, skills...)
	record, err := json.MarshalIndent(Record{
		Template: "ts-service", FW: Version(), Modules: tsModuleSet(), Answers: a, Skills: Version(),
	}, "", "  ")
	if err != nil {
		return nil, err
	}
	out = append(out, file{recordPath, append(record, '\n'), 0o644})
	if a.Standalone {
		applyStandalone(out)
	}
	slices.SortFunc(out, func(x, y file) int { return strings.Compare(x.path, y.path) })
	return out, nil
}

// tsFrameworkDependencies are the framework packages of the embedded package.json and where each
// comes from.
func tsFrameworkDependencies() map[string]string {
	raw, err := tsTemplateFS.ReadFile(path.Join(tsTemplateRoot, "package.json"))
	if err != nil {
		panic("fw: the embedded TypeScript template has no package.json: " + err.Error())
	}
	var manifest struct {
		Dependencies    map[string]string `json:"dependencies"`
		DevDependencies map[string]string `json:"devDependencies"`
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		panic("fw: cannot parse the embedded TypeScript template's package.json: " + err.Error())
	}
	set := map[string]string{}
	for _, deps := range []map[string]string{manifest.Dependencies, manifest.DevDependencies} {
		for name, source := range deps {
			if strings.HasPrefix(name, tsFrameworkScope) {
				set[name] = source
			}
		}
	}
	return set
}

// tsModuleSet is the TypeScript framework release read from the embedded package.json.
func tsModuleSet() map[string]string {
	m := tsFrameworkURL.FindStringSubmatch(tsFrameworkDependencies()[tsFrameworkPackage])
	if m == nil {
		panic("fw: the embedded TypeScript template's package.json has no " + tsFrameworkPackage + " release")
	}
	return map[string]string{tsFrameworkPackage: "release:" + m[1] + "@" + m[2]}
}

var (
	tsNotCode    = regexp.MustCompile(`"(?:\\.|[^"\\\n])*"|//[^\n]*|(?s:/\*.*?\*/)`)
	tsIdentifier = regexp.MustCompile(`[A-Za-z_$][A-Za-z0-9_$]*`)
)

// tsTemplateNames are the identifiers in the template's TypeScript: the ones made from the
// aggregate's tokens, and the fixed ones. Imported names count, so the sources are read as they
// are rather than only their declarations.
func tsTemplateNames() (made, fixed []string, err error) {
	s := formsOf(sampleTS)
	names := map[string]bool{}
	err = fs.WalkDir(tsTemplateFS, tsTemplateRoot, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(p, ".ts") {
			return err
		}
		data, err := tsTemplateFS.ReadFile(p)
		if err != nil {
			return err
		}
		for _, name := range tsIdentifier.FindAllString(tsNotCode.ReplaceAllString(string(data), " "), -1) {
			names[name] = strings.Contains(name, s.aggPascal) || strings.Contains(name, s.aggCamel) || strings.Contains(name, s.aggUpper)
		}
		return nil
	})
	for _, name := range slices.Sorted(maps.Keys(names)) {
		if names[name] {
			made = append(made, name)
		} else {
			fixed = append(fixed, name)
		}
	}
	return made, fixed, err
}

// checkTSNames refuses an aggregate whose TypeScript names would be ones the service has already:
// the aggregate client would make a second ClientId.
func (a Answers) checkTSNames() []string {
	var problems []string
	if slices.Contains(tsReservedPlurals, a.Plural) {
		problems = append(problems, fmt.Sprintf("--plural %q: a module of the framework has this name", a.Plural))
	}
	made, fixed, err := tsTemplateNames()
	if err != nil {
		return append(problems, err.Error())
	}
	rep := replacer(a)
	for _, name := range made {
		if becomes := rep.Replace(name); slices.Contains(fixed, becomes) {
			problems = append(problems, fmt.Sprintf("--aggregate %q, --plural %q: the name %s is taken by the template's own code", a.Aggregate, a.Plural, becomes))
		}
	}
	return problems
}
