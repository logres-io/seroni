package fwcli

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
)

// The templates, the pinned lint tools and the skills, embedded. go.mod and go.sum are stored as
// *.tmpl: //go:embed does not reach into a directory that holds another module's go.mod.
//
//go:embed all:_template/go-service
var templateFS embed.FS

//go:embed all:_template/java-service
var javaTemplateFS embed.FS

//go:embed all:_template/rust-service
var rustTemplateFS embed.FS

//go:embed lint-tools/go.mod.tmpl lint-tools/go.sum.tmpl
var lintFS embed.FS

//go:embed all:skills
var skillsFS embed.FS

const (
	templateRoot     = "_template/go-service"
	javaTemplateRoot = "_template/java-service"
	rustTemplateRoot = "_template/rust-service"
	// aggregateDir is the Go template's aggregate package, which seroni renames.
	aggregateDir = "sampleitem"
	// recordPath is the record of a generation, read by seroni skills update.
	recordPath = ".fw/template.json"
)

// Record is .fw/template.json: what made the service.
type Record struct {
	Template string            `json:"template"`
	FW       string            `json:"fw"`
	Modules  map[string]string `json:"modules"`
	Answers  Answers           `json:"answers"`
	Skills   string            `json:"skills"`
}

// file is one generated file: its path in the service and its content.
type file struct {
	path string
	data []byte
	mode fs.FileMode
}

// render returns every file seroni new writes for the answers, in path order.
func render(a Answers) ([]file, error) {
	if a.isJava() {
		return renderJava(a)
	}
	if a.isRust() {
		return renderRust(a)
	}
	if a.isTS() {
		return renderTS(a)
	}
	rep := replacer(a)
	var out []file
	err := fs.WalkDir(templateFS, templateRoot, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := templateFS.ReadFile(p)
		if err != nil {
			return err
		}
		rel := strings.TrimPrefix(p, templateRoot+"/")
		switch rel {
		case "go.mod.tmpl":
			rel = "go.mod"
		case "go.sum.tmpl":
			// checksums are not text with tokens in them
			out = append(out, file{"go.sum", data, 0o644})
			return nil
		}
		if rel == "AGENTS.md" {
			out = append(out, file{"CLAUDE.md", []byte(rep.Replace(string(data))), 0o644})
		}
		text := rep.Replace(string(data))
		switch rel {
		case openAPIPath:
			text = sortOpenAPI(text)
		case modelsPath:
			text = sortModels(text)
		}
		if source, ok := strings.CutSuffix(p, "_templ.go"); ok {
			templ, err := templateFS.ReadFile(source + ".templ")
			if err != nil {
				return err
			}
			text = fixTemplColumns(text, string(templ), rep)
		}
		out = append(out, file{rep.Replace(rel), []byte(text), 0o644})
		return nil
	})
	if err != nil {
		return nil, err
	}
	lint, err := lintFiles(a)
	if err != nil {
		return nil, err
	}
	out = append(out, lint...)
	skills, err := skillFiles()
	if err != nil {
		return nil, err
	}
	out = append(out, skills...)
	record, err := json.MarshalIndent(Record{
		Template: "go-service", FW: Version(), Modules: moduleSet(), Answers: a, Skills: Version(),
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

// applyStandalone adjusts generated configuration files for standalone mode (no platform).
func applyStandalone(files []file) {
	const localConfig = `# APP_ENV=local (make run): standalone mode (no Logres platform required).
# Point database.instances.main.url at your PostgreSQL database, configure any standard OIDC
# provider under auth.*, and wire the standalone outbox worker (docs/contracts/standalone.md)
# to deliver durable timers, long-running operations, durable workflows, and SMTP mail.
flowcatalyst:
  enabled: false
`
	for i := range files {
		if files[i].path == "config/application-local.yaml" {
			files[i].data = []byte(localConfig)
		}
	}
}

// renderJava returns every file seroni new --lang java writes for the answers, in path order.
func renderJava(a Answers) ([]file, error) {
	rep := replacer(a)
	var out []file
	err := fs.WalkDir(javaTemplateFS, javaTemplateRoot, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := javaTemplateFS.ReadFile(p)
		if err != nil {
			return err
		}
		rel := strings.TrimPrefix(p, javaTemplateRoot+"/")
		if rel == "mvnw" || rel == "mvnw.cmd" {
			mode := fs.FileMode(0o644)
			if rel == "mvnw" {
				mode = 0o755
			}
			out = append(out, file{rel, data, mode})
			return nil
		}
		text := rep.Replace(string(data))
		if rel == "AGENTS.md" {
			out = append(out, file{"CLAUDE.md", []byte(text), 0o644})
		}
		if rel == openAPIPath {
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
		Template: "java-service", FW: Version(), Modules: javaModuleSet(), Answers: a, Skills: Version(),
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

// renderRust returns every file seroni new --lang rust writes for the answers, in path order.
func renderRust(a Answers) ([]file, error) {
	rep := replacer(a)
	var out []file
	err := fs.WalkDir(rustTemplateFS, rustTemplateRoot, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := rustTemplateFS.ReadFile(p)
		if err != nil {
			return err
		}
		rel := strings.TrimPrefix(p, rustTemplateRoot+"/")
		if rel == "Cargo.toml.tmpl" {
			rel = "Cargo.toml"
		}
		text := rep.Replace(string(data))
		if rel == "AGENTS.md" {
			out = append(out, file{"CLAUDE.md", []byte(text), 0o644})
		}
		if rel == openAPIPath {
			text = sortOpenAPI(text)
		}
		outPath := rep.Replace(rel)
		if isSQLXQueryFile(rel) {
			var err error
			outPath, text, err = rewriteSQLX(rel, text)
			if err != nil {
				return err
			}
		}
		out = append(out, file{outPath, []byte(text), 0o644})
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
		Template: "rust-service", FW: Version(), Modules: rustModuleSet(), Answers: a, Skills: Version(),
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

// isSQLXQueryFile reports whether rel is an sqlx offline query cache file (.sqlx/query-<sha256>.json).
func isSQLXQueryFile(rel string) bool {
	return strings.HasPrefix(rel, ".sqlx/query-") && strings.HasSuffix(rel, ".json")
}

// rewriteSQLX updates an sqlx offline query file after token replacement: it parses the replaced
// "query" string, computes its SHA-256 hex digest, updates the "hash" field in place (preserving
// sqlx's exact JSON formatting), and returns the new .sqlx/query-<hash>.json path and content.
func rewriteSQLX(rel, text string) (string, string, error) {
	var meta struct {
		Query string `json:"query"`
		Hash  string `json:"hash"`
	}
	if err := json.Unmarshal([]byte(text), &meta); err != nil {
		return "", "", fmt.Errorf("fw: cannot parse %s: %w", rel, err)
	}
	if meta.Query == "" || meta.Hash == "" {
		return "", "", fmt.Errorf("fw: %s is missing query or hash", rel)
	}
	sum := sha256.Sum256([]byte(meta.Query))
	newHash := hex.EncodeToString(sum[:])
	oldField := `"hash": "` + meta.Hash + `"`
	newField := `"hash": "` + newHash + `"`
	if strings.Count(text, oldField) != 1 {
		return "", "", fmt.Errorf("fw: %s does not have a unique hash field", rel)
	}
	updated := strings.Replace(text, oldField, newField, 1)
	return ".sqlx/query-" + newHash + ".json", updated, nil
}

// lintFiles are tools/lint/go.mod and go.sum: the framework's pinned lint tools (go/tools), under
// the service's module path.
func lintFiles(a Answers) ([]file, error) {
	mod, err := lintFS.ReadFile("lint-tools/go.mod.tmpl")
	if err != nil {
		return nil, err
	}
	sum, err := lintFS.ReadFile("lint-tools/go.sum.tmpl")
	if err != nil {
		return nil, err
	}
	first, rest, ok := strings.Cut(string(mod), "\n")
	if !ok || !strings.HasPrefix(first, "module ") {
		return nil, errors.New("fw: the embedded lint tools' go.mod does not start with its module line")
	}
	return []file{
		{"tools/lint/go.mod", []byte("module " + a.Module + "/tools/lint\n" + rest), 0o644},
		{"tools/lint/go.sum", sum, 0o644},
	}, nil
}

// skillFiles are every embedded skill, in both places agents look.
func skillFiles() ([]file, error) {
	var out []file
	err := fs.WalkDir(skillsFS, "skills", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := skillsFS.ReadFile(p)
		if err != nil {
			return err
		}
		rel := strings.TrimPrefix(p, "skills/")
		out = append(out, file{".agents/skills/" + rel, data, 0o644}, file{".claude/skills/" + rel, data, 0o644})
		return nil
	})
	return out, err
}

// skillNames are the embedded skills' folders.
func skillNames() ([]string, error) {
	entries, err := skillsFS.ReadDir("skills")
	if err != nil {
		return nil, err
	}
	var names []string
	for _, e := range entries {
		if e.IsDir() {
			names = append(names, e.Name())
		}
	}
	return names, nil
}

// templateNames are the top-level names the template's aggregate package declares that are not
// made from the aggregate's tokens: the aggregate may not be named so that its Go names hit one.
func templateNames() ([]string, error) {
	s := formsOf(sample)
	fset := token.NewFileSet()
	var names []string
	dir := templateRoot + "/" + aggregateDir
	entries, err := templateFS.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		src, err := templateFS.ReadFile(dir + "/" + e.Name())
		if err != nil {
			return nil, err
		}
		f, err := parser.ParseFile(fset, e.Name(), src, parser.SkipObjectResolution)
		if err != nil {
			return nil, err
		}
		for _, n := range declaredNames(f) {
			if !strings.Contains(n, s.aggPascal) && !strings.Contains(n, s.aggCamel) {
				names = append(names, n)
			}
		}
	}
	slices.Sort(names)
	return slices.Compact(names), nil
}

func declaredNames(f *ast.File) []string {
	var out []string
	for _, d := range f.Decls {
		switch d := d.(type) {
		case *ast.FuncDecl:
			if d.Recv == nil {
				out = append(out, d.Name.Name)
			}
		case *ast.GenDecl:
			for _, s := range d.Specs {
				switch s := s.(type) {
				case *ast.TypeSpec:
					out = append(out, s.Name.Name)
				case *ast.ValueSpec:
					for _, n := range s.Names {
						out = append(out, n.Name)
					}
				}
			}
		}
	}
	return out
}

// javaTemplateNames are the fixed top-level class names declared by the Java template that are not
// derived from the aggregate tokens.
func javaTemplateNames() []string {
	return []string{"Application", "Page"}
}

// rustTemplateNames are the fixed top-level type names declared by the Rust template that are not
// derived from the aggregate tokens.
func rustTemplateNames() []string {
	return []string{"App", "AppServices", "Declared", "ServiceConfigModule"}
}

// Generate writes the service into dir, which must not exist or be empty. It writes nothing when
// the answers are refused.
func Generate(dir string, a Answers) error {
	var names []string
	switch {
	case a.isJava():
		names = javaTemplateNames()
	case a.isRust():
		names = rustTemplateNames()
	case a.isTS():
		// checkTSNames compares every identifier of the template
	default:
		var err error
		names, err = templateNames()
		if err != nil {
			return err
		}
	}
	if err := a.Check(names); err != nil {
		return err
	}
	if err := emptyOrMissing(dir); err != nil {
		return err
	}
	files, err := render(a)
	if err != nil {
		return err
	}
	for _, f := range files {
		target := filepath.Join(dir, filepath.FromSlash(f.path))
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil { //nolint:gosec // a repository's folders, read by everyone who clones it
			return err
		}
		if err := os.WriteFile(target, f.data, f.mode); err != nil {
			return err
		}
	}
	return nil
}

func emptyOrMissing(dir string) error {
	entries, err := os.ReadDir(dir)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return nil
	case err != nil:
		return err
	case len(entries) > 0:
		return fmt.Errorf("%s is not empty: seroni new writes only into a new or empty directory", dir)
	}
	return nil
}

// moduleSet is the framework modules the template requires, read from its go.mod: the set the
// template was tested with.
func moduleSet() map[string]string {
	mod, err := templateFS.ReadFile(path.Join(templateRoot, "go.mod.tmpl"))
	if err != nil {
		panic("fw: the embedded template has no go.mod: " + err.Error())
	}
	set := map[string]string{}
	for line := range strings.SplitSeq(string(mod), "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 2 && strings.HasPrefix(fields[0], frameworkModule) {
			set[fields[0]] = fields[1]
		}
	}
	return set
}

// frameworkModule is the core module's path, the prefix of the other three.
const frameworkModule = "seroni.logres.io/go"

// javaFrameworkParent is the Maven groupId:artifactId of the Java service parent POM.
const javaFrameworkParent = "io.logres:seroni-app-parent"

// javaModuleSet is the Java parent POM coordinate and version read from the embedded pom.xml.
func javaModuleSet() map[string]string {
	raw, err := javaTemplateFS.ReadFile(path.Join(javaTemplateRoot, "pom.xml"))
	if err != nil {
		panic("fw: the embedded Java template has no pom.xml: " + err.Error())
	}
	var pom struct {
		Parent struct {
			GroupID    string `xml:"groupId"`
			ArtifactID string `xml:"artifactId"`
			Version    string `xml:"version"`
		} `xml:"parent"`
	}
	if err := xml.Unmarshal(raw, &pom); err != nil {
		panic("fw: cannot parse the embedded Java template's pom.xml: " + err.Error())
	}
	if pom.Parent.GroupID == "" || pom.Parent.ArtifactID == "" || pom.Parent.Version == "" {
		panic("fw: the embedded Java template's pom.xml has no parent coordinates")
	}
	return map[string]string{pom.Parent.GroupID + ":" + pom.Parent.ArtifactID: pom.Parent.Version}
}

// rustFrameworkCrate is the core crate of the Rust framework.
const rustFrameworkCrate = "seroni-core"

// rustModuleSet is the Rust framework source read from the embedded Cargo.toml.tmpl.
func rustModuleSet() map[string]string {
	raw, err := rustTemplateFS.ReadFile(path.Join(rustTemplateRoot, "Cargo.toml.tmpl"))
	if err != nil {
		panic("fw: the embedded Rust template has no Cargo.toml.tmpl: " + err.Error())
	}
	for line := range strings.SplitSeq(string(raw), "\n") {
		trimmed := strings.TrimSpace(line)
		if !strings.HasPrefix(trimmed, rustFrameworkCrate+" ") && !strings.HasPrefix(trimmed, rustFrameworkCrate+"=") {
			continue
		}
		if _, after, ok := strings.Cut(trimmed, `git = "`); ok {
			if url, rest, ok := strings.Cut(after, `"`); ok && url != "" {
				if _, afterTag, ok := strings.Cut(rest, `tag = "`); ok {
					if tag, _, ok := strings.Cut(afterTag, `"`); ok && tag != "" {
						return map[string]string{rustFrameworkCrate: "git:" + url + "@" + tag}
					}
				}
				return map[string]string{rustFrameworkCrate: "git:" + url}
			}
		}
	}
	panic("fw: the embedded Rust template's Cargo.toml.tmpl has no seroni-core git source")
}
