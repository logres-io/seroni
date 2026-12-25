package skillscheck

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// The paths are relative to this package's folder, where go test runs.
const (
	repoRoot  = "../../.."
	goRoot    = "../.."
	skillsDir = repoRoot + "/skills"
	// templateDir is the Go application template's files (go/fwcli): its AGENTS.md and README.md are
	// read as a skill is.
	templateDir = goRoot + "/fwcli/_template/go-service"
	// javaTemplateDir is the Java application template's files (go/fwcli).
	javaTemplateDir = goRoot + "/fwcli/_template/java-service"
	// rustTemplateDir is the Rust application template's files (go/fwcli).
	rustTemplateDir = goRoot + "/fwcli/_template/rust-service"
	// tsTemplateDir is the TypeScript application template's files (go/fwcli).
	tsTemplateDir = goRoot + "/fwcli/_template/ts-service"
	// bloodTemplateDir is the application template of the experimental Blood port (go/fwcli).
	bloodTemplateDir = goRoot + "/fwcli/_template/blood-service"
	// embeddedSkills is the copy of the skills fw embeds.
	embeddedSkills = goRoot + "/fwcli/skills"
	// docsPages is the docs site's sources, a sibling repository. The link check is skipped when
	// it is not checked out.
	docsPages = repoRoot + "/../flowcatalyst-docs/src/content/docs"
	// maxLines is the README's "under about 150 lines", with room for the front matter.
	maxLines = 160
	// maxDescription is the longest description an agent loads.
	maxDescription = 1024
)

var (
	// pkgRef is a Go reference through a package: usecase.NoChange, objectstore.ReadURL.
	pkgRef = regexp.MustCompile(`\b([a-z][a-z0-9]*)\.([A-Z][A-Za-z0-9_]*)`)
	// typeRef is a member of a named type, in Go or Java: Protector.Seal, Decision.noChange. A name
	// after a hyphen is a command-line property (-Dopenapi.update), not a type.
	typeRef = regexp.MustCompile(`(?:^|[^A-Za-z0-9_.-])([A-Z][A-Za-z0-9]*)\.([A-Za-z_][A-Za-z0-9_]*)`)
	// inlineCode is a code span in running text.
	inlineCode = regexp.MustCompile("`([^`\n]+)`")
	// docsLink is a link to a page of the docs site.
	docsLink = regexp.MustCompile(`https://docs\.(?:logres\.io|flowcatalyst\.tech)(/[A-Za-z0-9/_-]*)`)
	// skillName is the name of a skill, as a folder and as a reference from another skill.
	skillName = regexp.MustCompile(`\bflowcatalyst-[a-z]+(?:-[a-z]+)*\b`)
	// setRow is a row of the README's table of skills.
	setRow = regexp.MustCompile("(?m)^\\| `(flowcatalyst-[a-z-]+)` \\|.*\\| (written|planned) \\|$")
)

// fileSuffixes are the second halves of file names such as SKILL.md, and of a Java class literal,
// which typeRef also matches.
var fileSuffixes = []string{"md", "go", "java", "sql", "json", "yaml", "yml", "xml", "mjs", "ts", "html", "class"}

// jdkTypes are types of the Java platform a skill may name a member of.
var jdkTypes = []string{"Duration", "Instant", "List", "Map", "Optional", "Set", "String", "System"}

// javaTypeDecl is the declaration of a type in a Java source, top level or nested.
var javaTypeDecl = regexp.MustCompile(`\b(?:class|record|interface|enum)\s+([A-Z][A-Za-z0-9]*)`)

// notSkills are names with the skills' prefix that are something else: the framework's own
// repository and its Go and Java module names.
var notSkills = []string{"flowcatalyst-framework", "flowcatalyst-docs"}

// goAPI is what the framework's Go packages export.
type goAPI struct {
	// packages maps a package name to its exported top-level names.
	packages map[string]map[string]bool
	// members maps a type name to its methods and fields, over every package.
	members map[string]map[string]bool
}

func TestEverySkillIsWellFormedAndNamesOnlyWhatExists(t *testing.T) {
	entries, err := os.ReadDir(skillsDir)
	if err != nil {
		t.Skipf("no skills folder beside the module (%v): nothing to check", err)
	}
	api := readGoAPI(t)
	javaTypes := readJavaTypes(t)
	rust := readRustAPI(t)
	_, statErr := os.Stat(docsPages)
	haveDocs := statErr == nil
	if !haveDocs {
		t.Logf("the docs site is not checked out at %s: links are not checked", docsPages)
	}

	var names []string
	for _, e := range entries {
		if e.IsDir() {
			names = append(names, e.Name())
		}
	}
	if len(names) == 0 {
		t.Fatal("the skills folder holds no skill")
	}

	for _, name := range names {
		t.Run(name, func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join(skillsDir, name, "SKILL.md"))
			if err != nil {
				t.Fatalf("a skill is a folder with a SKILL.md: %v", err)
			}
			text := string(raw)
			body := checkFrontMatter(t, name, text)
			if n := strings.Count(text, "\n"); n > maxLines {
				t.Errorf("%d lines: a skill stays under %d and links to its docs page for the rest", n, maxLines)
			}
			if strings.Contains(text, "—") {
				t.Error("an em dash: write the sentence with a colon, a comma or two sentences")
			}
			checkGoReferences(t, api, body)
			checkTypeReferences(t, api, javaTypes, body)
			checkRustReferences(t, rust, body)
			for _, ref := range skillName.FindAllString(body, -1) {
				if !slices.Contains(names, ref) && !slices.Contains(notSkills, ref) {
					t.Errorf("refers to the skill %s, which does not exist", ref)
				}
			}
			if haveDocs {
				checkLinks(t, body)
			}
		})
	}

	readme, err := os.ReadFile(filepath.Join(skillsDir, "README.md"))
	if err != nil {
		t.Fatalf("the skills folder has a README: %v", err)
	}
	listed := map[string]string{}
	for _, m := range setRow.FindAllStringSubmatch(string(readme), -1) {
		listed[m[1]] = m[2]
	}
	for _, name := range names {
		if listed[name] != "written" {
			t.Errorf("README.md: the table of skills does not list %s as written", name)
		}
	}
	for name, state := range listed {
		if state == "written" && !slices.Contains(names, name) {
			t.Errorf("README.md: %s is listed as written and has no folder", name)
		}
	}
}

// checkFrontMatter checks the two fields an agent reads before it loads a skill, and returns the
// text after them.
func checkFrontMatter(t *testing.T, name, text string) string {
	t.Helper()
	rest, ok := strings.CutPrefix(text, "---\n")
	if !ok {
		t.Fatal("does not start with front matter (a line of three dashes)")
	}
	front, body, ok := strings.Cut(rest, "\n---\n")
	if !ok {
		t.Fatal("the front matter is not closed by a line of three dashes")
	}
	lines := strings.Split(front, "\n")
	if len(lines) != 2 {
		t.Fatalf("the front matter has %d lines: it is name and description, one line each", len(lines))
	}
	if got, ok := strings.CutPrefix(lines[0], "name: "); !ok || got != name {
		t.Errorf("the first field is '%s': it must be the folder's name, 'name: %s'", lines[0], name)
	}
	description, ok := strings.CutPrefix(lines[1], "description: ")
	switch {
	case !ok:
		t.Errorf("the second field is not the description: '%.40s'", lines[1])
	case !strings.HasPrefix(description, "Use when "):
		t.Errorf("the description starts '%.30s': it says when to use the skill, starting 'Use when'", description)
	case strings.Contains(description, ": ") || strings.Contains(description, " #"):
		t.Error("the description holds ': ' or ' #', which a YAML parser does not read as plain text: reword it")
	case len(description) > maxDescription:
		t.Errorf("the description is %d bytes: at most %d", len(description), maxDescription)
	}
	return body
}

// checkGoReferences fails for a name written through one of the framework's Go packages that the
// package does not export, in running text and in snippets alike.
func checkGoReferences(t *testing.T, api goAPI, body string) {
	t.Helper()
	seen := map[string]bool{}
	for _, m := range pkgRef.FindAllStringSubmatch(body, -1) {
		names, ours := api.packages[m[1]]
		if !ours || seen[m[0]] {
			continue
		}
		seen[m[0]] = true
		if !names[m[2]] {
			t.Errorf("names %s, and the Go package %s exports no %s", m[0], m[1], m[2])
		}
	}
}

// checkTypeReferences fails for a member of a named type, written in a code span of the running
// text, that neither a Go type of that name nor a Java class of that name has. Snippets are not
// read: they also use the application's own types.
func checkTypeReferences(t *testing.T, api goAPI, javaTypes map[string][]string, body string) {
	t.Helper()
	seen := map[string]bool{}
	for _, span := range inlineCode.FindAllStringSubmatch(withoutFences(body), -1) {
		for _, m := range typeRef.FindAllStringSubmatch(span[1], -1) {
			typ, member := m[1], m[2]
			ref := typ + "." + member
			if seen[ref] || slices.Contains(fileSuffixes, member) || slices.Contains(jdkTypes, typ) {
				continue
			}
			seen[ref] = true
			goMembers, inGo := api.members[typ]
			files, inJava := javaTypes[typ]
			switch {
			case !inGo && !inJava:
				t.Errorf("names %s, and there is no Go type and no Java class %s in the framework", ref, typ)
			case goMembers[member] || javaHas(t, files, member):
			default:
				t.Errorf("names %s, and %s has no %s in Go or in Java", ref, typ, member)
			}
		}
	}
}

// checkLinks fails for a link to a page the docs site does not have.
func checkLinks(t *testing.T, body string) {
	t.Helper()
	for _, m := range docsLink.FindAllStringSubmatch(body, -1) {
		page := strings.Trim(m[1], "/")
		found := false
		for _, candidate := range []string{page + ".md", page + ".mdx", page + "/index.md", page + "/index.mdx"} {
			if _, err := os.Stat(filepath.Join(docsPages, candidate)); err == nil {
				found = true
				break
			}
		}
		if !found {
			t.Errorf("links %s, and the docs site has no such page", m[0])
		}
	}
}

// withoutFences returns the text with its fenced code blocks removed.
func withoutFences(body string) string {
	var out []string
	fenced := false
	for line := range strings.SplitSeq(body, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "```") {
			fenced = !fenced
			continue
		}
		if !fenced {
			out = append(out, line)
		}
	}
	return strings.Join(out, "\n")
}

// javaHas reports whether one of the Java sources names the member.
func javaHas(t *testing.T, files []string, member string) bool {
	t.Helper()
	word := regexp.MustCompile(`\b` + regexp.QuoteMeta(member) + `\b`)
	for _, file := range files {
		src, err := os.ReadFile(file)
		if err != nil {
			t.Fatalf("read %s: %v", file, err)
		}
		if word.Match(src) {
			return true
		}
	}
	return false
}

// readJavaTypes maps the name of each type in the framework's Java modules, nested ones included,
// to the source files that declare it. The test sources count too: the test kits are published
// from them as test-jars.
func readJavaTypes(t *testing.T) map[string][]string {
	t.Helper()
	types := map[string][]string{}
	modules, err := filepath.Glob(repoRoot + "/java/seroni-*/src/*/java")
	if err != nil {
		t.Fatal(err)
	}
	for _, module := range modules {
		err := filepath.WalkDir(module, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() || !strings.HasSuffix(d.Name(), ".java") {
				return nil
			}
			src, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			for _, m := range javaTypeDecl.FindAllSubmatch(src, -1) {
				if name := string(m[1]); !slices.Contains(types[name], path) {
					types[name] = append(types[name], path)
				}
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	return types
}

// readGoAPI parses the framework's Go packages (every module under go/, without the examples, the
// commands and the tools) and collects what they export.
func readGoAPI(t *testing.T) goAPI {
	t.Helper()
	api := goAPI{packages: map[string]map[string]bool{}, members: map[string]map[string]bool{}}
	skipped := []string{"examples", "testdata", "bin", "tools", "cmd", "node_modules", "_template"}
	fset := token.NewFileSet()
	err := filepath.WalkDir(goRoot, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name := d.Name()
		if d.IsDir() {
			if slices.Contains(skipped, name) || (strings.HasPrefix(name, ".") && name != "..") {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			return nil
		}
		file, err := parser.ParseFile(fset, path, nil, parser.SkipObjectResolution)
		if err != nil {
			return err
		}
		api.add(file)
		return nil
	})
	if err != nil {
		t.Fatalf("read the Go packages: %v", err)
	}
	if len(api.packages["usecase"]) == 0 {
		t.Fatal("found nothing exported by the package usecase: the walk did not reach the code")
	}
	return api
}

// add records one file's exported names.
func (a goAPI) add(file *ast.File) {
	pkg := a.packages[file.Name.Name]
	if pkg == nil {
		pkg = map[string]bool{}
		a.packages[file.Name.Name] = pkg
	}
	for _, decl := range file.Decls {
		switch d := decl.(type) {
		case *ast.FuncDecl:
			if d.Recv == nil {
				pkg[d.Name.Name] = true
				continue
			}
			if len(d.Recv.List) == 1 {
				a.member(receiverName(d.Recv.List[0].Type), d.Name.Name)
			}
		case *ast.GenDecl:
			for _, spec := range d.Specs {
				switch s := spec.(type) {
				case *ast.ValueSpec:
					for _, n := range s.Names {
						pkg[n.Name] = true
					}
				case *ast.TypeSpec:
					pkg[s.Name.Name] = true
					a.typeMembers(s)
				}
			}
		}
	}
}

// typeMembers records a struct's fields and an interface's methods.
func (a goAPI) typeMembers(s *ast.TypeSpec) {
	var fields *ast.FieldList
	switch typ := s.Type.(type) {
	case *ast.StructType:
		fields = typ.Fields
	case *ast.InterfaceType:
		fields = typ.Methods
	}
	// a type with neither still counts as a type that exists
	a.member(s.Name.Name, "")
	if fields == nil {
		return
	}
	for _, f := range fields.List {
		for _, n := range f.Names {
			a.member(s.Name.Name, n.Name)
		}
	}
}

func (a goAPI) member(typ, name string) {
	if typ == "" {
		return
	}
	if a.members[typ] == nil {
		a.members[typ] = map[string]bool{}
	}
	a.members[typ][name] = true
}

// receiverName is the type name of a method's receiver, without the pointer and the type
// parameters.
func receiverName(expr ast.Expr) string {
	switch e := expr.(type) {
	case *ast.StarExpr:
		return receiverName(e.X)
	case *ast.IndexExpr:
		return receiverName(e.X)
	case *ast.IndexListExpr:
		return receiverName(e.X)
	case *ast.Ident:
		return e.Name
	}
	return ""
}

// The application template's AGENTS.md and README.md are read as a skill is (contract
// application-template.md section 6): they name only APIs that exist, link only pages the docs site
// has, and AGENTS.md lists every skill that seroni new copies: all of them, or the one of the Blood port. fw embeds a copy of every skill.
func TestTheTemplatesRulesFileAndReadmeNameOnlyWhatExists(t *testing.T) {
	entries, err := os.ReadDir(skillsDir)
	if err != nil {
		t.Skipf("no skills folder beside the module (%v): nothing to check", err)
	}
	var names []string
	for _, e := range entries {
		if e.IsDir() {
			names = append(names, e.Name())
		}
	}
	api := readGoAPI(t)
	javaTypes := readJavaTypes(t)
	rust := readRustAPI(t)
	_, statErr := os.Stat(docsPages)
	for _, tpl := range []struct {
		name, dir string
		skills    []string
	}{
		{"go-service", templateDir, names},
		{"java-service", javaTemplateDir, names},
		{"rust-service", rustTemplateDir, names},
		{"ts-service", tsTemplateDir, names},
		{"blood-service", bloodTemplateDir, []string{"seroni-blood"}},
	} {
		for _, f := range []string{"AGENTS.md", "README.md"} {
			t.Run(tpl.name+"/"+f, func(t *testing.T) {
				raw, err := os.ReadFile(filepath.Join(tpl.dir, f))
				if err != nil {
					t.Fatal(err)
				}
				text := string(raw)
				if strings.Contains(text, "\u2014") {
					t.Error("an em dash: write the sentence with a colon, a comma or two sentences")
				}
				checkGoReferences(t, api, text)
				checkTypeReferences(t, api, javaTypes, text)
				checkRustReferences(t, rust, text)
				for _, ref := range skillName.FindAllString(text, -1) {
					if !slices.Contains(names, ref) && !slices.Contains(notSkills, ref) {
						t.Errorf("refers to the skill %s, which does not exist", ref)
					}
				}
				if f == "AGENTS.md" {
					if n := strings.Count(text, "\n"); n > 80 {
						t.Errorf("%d lines: the rules file is read on every task, keep it under about 80", n)
					}
					for _, name := range tpl.skills {
						if !strings.Contains(text, "`"+name+"`") && !strings.Contains(text, "/skills/"+name+"`") {
							t.Errorf("does not list the skill %s, which fw new copies into the service", name)
						}
					}
				}
				if statErr == nil {
					checkLinks(t, text)
				}
			})
		}
	}
	for _, name := range names {
		src, err := os.ReadFile(filepath.Join(skillsDir, name, "SKILL.md"))
		if err != nil {
			t.Fatal(err)
		}
		copied, err := os.ReadFile(filepath.Join(embeddedSkills, name, "SKILL.md"))
		if err != nil || string(copied) != string(src) {
			t.Errorf("go/fwcli/skills/%s/SKILL.md is not a copy of the skill: add it to go/internal/conformance/shared-files.txt and run make -C go go-sync-shared", name)
		}
	}
}
