package fwcli

import (
	"bytes"
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

var (
	plainTS = Answers{
		Lang: LangTS, App: "orders", Title: "Orders",
		Aggregate: "order", Plural: "orders", Subdomain: "orders", Port: DefaultPort,
	}
	twoWordsTS = Answers{
		Lang: LangTS, App: "field-people", Title: "Field People",
		Aggregate: "repair-person", Plural: "repair-people", Subdomain: "staff", Port: 8092,
	}
	idCardsTS = Answers{
		Lang: LangTS, App: "id-cards", Title: "ID Cards",
		Aggregate: "id-card", Plural: "id-cards", Subdomain: "cards", Port: 9000,
	}
)

func TestTSTemplatesOwnTokensWriteTheTemplate(t *testing.T) {
	out := rendered(t, sampleTS)
	n := 0
	err := walkEmbed(tsTemplateFS, tsTemplateRoot, func(rel string, data []byte) {
		n++
		if !bytes.Equal(out[rel], data) {
			t.Errorf("%s: generating with the TypeScript template's tokens changed it", rel)
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	if n < 20 {
		t.Fatalf("only %d TypeScript template files", n)
	}
	if !bytes.Equal(out["CLAUDE.md"], out["AGENTS.md"]) {
		t.Error("CLAUDE.md is not a copy of AGENTS.md")
	}
}

func TestNoTSTemplateWordSurvives(t *testing.T) {
	for _, a := range []Answers{plainTS, twoWordsTS, idCardsTS} {
		for p, data := range rendered(t, a) {
			if strings.HasPrefix(p, ".agents/") || strings.HasPrefix(p, ".claude/") {
				continue
			}
			for _, word := range []string{"sample", "Sample", "SAMPLE", "18091"} {
				if i := bytes.Index(data, []byte(word)); i >= 0 {
					t.Errorf("%s (%s): %q is left at %q", p, a.Aggregate, word, excerpt(data, i))
				}
			}
			if strings.Contains(strings.ToLower(p), "sample") {
				t.Errorf("the path %s keeps the template's name", p)
			}
		}
	}
}

// A variable named sampleItem would become one named after the aggregate alone, such as `type` or
// `delete`: every identifier made from the camel form holds another word.
func TestTheTSTemplateHasNoBareCamelName(t *testing.T) {
	made, fixed, err := tsTemplateNames()
	if err != nil {
		t.Fatal(err)
	}
	if len(made) < 20 || len(fixed) < 100 {
		t.Fatalf("read only %d made and %d fixed names", len(made), len(fixed))
	}
	for _, bare := range []string{"sampleItem", "sampleItems"} {
		if slices.Contains(made, bare) {
			t.Errorf("the template has an identifier %s", bare)
		}
	}
}

func TestTheGeneratedTSFilesMatchTheListing(t *testing.T) {
	rep := replacer(twoWordsTS)
	var b strings.Builder
	b.WriteString("# seroni new --lang ts files for twoWordsTS (typescript_test.go), and the tokens each template file holds.\n")
	var lines []string
	err := walkEmbed(tsTemplateFS, tsTemplateRoot, func(rel string, data []byte) {
		lines = append(lines, rep.Replace(rel)+"\t"+strings.Join(tokensInFor(sampleTS, string(data)), ",")+"\n")
	})
	if err != nil {
		t.Fatal(err)
	}
	slices.Sort(lines)
	b.WriteString(strings.Join(lines, ""))
	b.WriteString("# and from elsewhere\n")
	for _, p := range slices.Sorted(maps.Keys(rendered(t, twoWordsTS))) {
		if p == "CLAUDE.md" || p == recordPath {
			b.WriteString(p + "\n")
		}
	}
	names, err := skillNames(frameworkSkillSet)
	if err != nil {
		t.Fatal(err)
	}
	b.WriteString(".agents/skills/ and .claude/skills/: " + strings.Join(names, " ") + "\n")
	got := b.String()
	golden := filepath.Join("testdata", "listing-ts.txt")
	if *update {
		if err := os.WriteFile(golden, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(golden)
	if err != nil {
		t.Fatal(err)
	}
	if got != string(want) {
		t.Errorf("the generated TypeScript files differ from %s; if the change is meant, run go test -run Listing -update and review the diff\n%s", golden, got)
	}
}

func TestTSAnswersAreChecked(t *testing.T) {
	for _, a := range []Answers{plainTS, twoWordsTS, idCardsTS} {
		if err := a.Check(nil); err != nil {
			t.Errorf("%+v refused: %v", a, err)
		}
	}
	// a reserved word is a fine aggregate here: no identifier is the aggregate's name alone
	reserved := plainTS
	reserved.Aggregate, reserved.Plural = "class", "classes"
	if err := reserved.Check(nil); err != nil {
		t.Errorf("the aggregate class: %v", err)
	}
	refused := map[string]struct {
		change func(a *Answers)
		says   string
	}{
		"module with ts":     {func(a *Answers) { a.Module = "example.com/acme/orders" }, "--module"},
		"group with ts":      {func(a *Answers) { a.Group = "com.acme.orders" }, "--group"},
		"framework module":   {func(a *Answers) { a.Aggregate, a.Plural = "me-item", "me" }, "a module of the framework"},
		"framework type":     {func(a *Answers) { a.Aggregate, a.Plural = "client", "clients" }, "ClientId"},
		"global type":        {func(a *Answers) { a.Aggregate, a.Plural = "promise", "promises" }, "Promise"},
		"same plural":        {func(a *Answers) { a.Plural = a.Aggregate }, "must differ"},
		"framework table":    {func(a *Answers) { a.Aggregate, a.Plural = "fw-lock", "fw-locks" }, "the framework's"},
		"logres port":        {func(a *Answers) { a.Port = 8080 }, "8080"},
		"upper case in code": {func(a *Answers) { a.App = "Orders" }, "--app"},
	}
	for name, c := range refused {
		a := plainTS
		c.change(&a)
		if err := a.Check(nil); err == nil || !strings.Contains(err.Error(), c.says) {
			t.Errorf("%s: got %v, want an error with %q", name, err, c.says)
		}
	}
}

func TestNewTSService(t *testing.T) {
	target := filepath.Join(t.TempDir(), "svc")
	var stdout, stderr bytes.Buffer
	args := []string{
		"new", target, "--lang", "ts",
		"--app", "field-people", "--title", "Field People",
		"--aggregate", "repair-person", "--plural", "repair-people",
		"--subdomain", "staff",
	}
	if code := Main(args, &stdout, &stderr); code != 0 {
		t.Fatalf("seroni new --lang ts: %d %s", code, stderr.String())
	}
	for _, p := range []string{
		"package.json",
		"tsconfig.json",
		"bunfig.toml",
		"Makefile",
		".gitignore",
		".github/workflows/ci.yml",
		"AGENTS.md",
		"CLAUDE.md",
		"README.md",
		".env",
		".env.example",
		".dockerignore",
		"migrations/V0001__create_repair_people.sql",
		"web/openapi.json",
		"src/main.ts",
		"src/app.ts",
		"src/repair-people/domain.ts",
		"test/service.test.ts",
		"test/repair-people-domain.test.ts",
		".agents/skills/flowcatalyst-use-case/SKILL.md",
		".claude/skills/flowcatalyst-application-layout/SKILL.md",
	} {
		if _, err := os.Stat(filepath.Join(target, p)); err != nil {
			t.Errorf("%s was not written: %v", p, err)
		}
	}
	read := func(p string) string {
		raw, err := os.ReadFile(filepath.Join(target, p))
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	if s := read("package.json"); !strings.Contains(s, `"name": "field-people"`) {
		t.Errorf("package.json:\n%s", s)
	}
	if s := read("src/repair-people/domain.ts"); !strings.Contains(s, "export interface RepairPerson {") {
		t.Errorf("domain.ts does not declare RepairPerson:\n%s", s)
	}
	if s := read(".gitignore"); !strings.Contains(s, ".env.local") {
		t.Errorf(".gitignore does not name the secrets file:\n%s", s)
	}
	if s := read(".dockerignore"); !strings.Contains(s, ".env*") {
		t.Errorf(".dockerignore does not keep the configuration files out of an image:\n%s", s)
	}
	if _, err := os.Stat(filepath.Join(target, "config")); err == nil {
		t.Error("the service has a config/ directory: its settings are .env lines")
	}
	for _, step := range []string{"make install", "make check", "logres start", "logres init --framework --code field-people"} {
		if !strings.Contains(stdout.String(), step) {
			t.Errorf("the next steps do not say %q:\n%s", step, stdout.String())
		}
	}
	var r Record
	if err := json.Unmarshal([]byte(read(recordPath)), &r); err != nil {
		t.Fatal(err)
	}
	if r.Template != "ts-service" || r.Answers.App != "field-people" || r.Modules[tsFrameworkPackage] == "" {
		t.Errorf("record %+v", r)
	}
	if _, err := UpdateSkills(target, false); err != nil {
		t.Errorf("UpdateSkills on a TypeScript service failed: %v", err)
	}
}

// The template names one release of the framework, for every package: two would install two copies
// of @seroni/core.
func TestTSTemplatePinsFrameworkRelease(t *testing.T) {
	want := "release:https://github.com/logres-io/seroni@ts-v0.8.0"
	if got := tsModuleSet()[tsFrameworkPackage]; got != want {
		t.Errorf("typescript framework source = %q, want %s", got, want)
	}
	deps := tsFrameworkDependencies()
	if len(deps) < 5 {
		t.Fatalf("only %d framework packages", len(deps))
	}
	for name, source := range deps {
		m := tsFrameworkURL.FindStringSubmatch(source)
		if m == nil {
			t.Errorf("%s: %q is not a tarball of a release", name, source)
			continue
		}
		if m[2] != "ts-v0.8.0" || m[3] != m[5] || tsFrameworkScope+m[4] != name {
			t.Errorf("%s: %q names another package or version", name, source)
		}
	}
}

// A package that a source file imports, or whose command the Makefile runs, is in package.json: a
// package another one brings along may be missing from the next release.
func TestTheTSTemplateDeclaresWhatItImports(t *testing.T) {
	deps := tsFrameworkDependencies()
	imported := regexp.MustCompile(`from "(@seroni/[a-z0-9-]+)`)
	run := regexp.MustCompile(`node_modules/(@seroni/[a-z0-9-]+)/`)
	used := map[string]bool{}
	err := walkEmbed(tsTemplateFS, tsTemplateRoot, func(rel string, data []byte) {
		named := imported
		if rel == "Makefile" {
			named = run
		} else if !strings.HasSuffix(rel, ".ts") {
			return
		}
		for _, m := range named.FindAllStringSubmatch(string(data), -1) {
			used[m[1]] = true
			if deps[m[1]] == "" {
				t.Errorf("%s uses %s, which package.json does not name", rel, m[1])
			}
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	for name := range deps {
		if !used[name] {
			t.Errorf("package.json names %s, which nothing uses", name)
		}
	}
}
