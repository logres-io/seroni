package fwcli

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

var update = flag.Bool("update", false, "rewrite testdata/listing.txt from the template")

// plain and twoWords are the answer sets the template is tested with (contract section 11): a plain
// name, and a two-word aggregate with an irregular plural.
var (
	plain = Answers{
		Module: "example.com/acme/orders", App: "orders", Title: "Orders",
		Aggregate: "order", Plural: "orders", Subdomain: "orders", Port: DefaultPort,
	}
	twoWords = Answers{
		Module: "git.example.net/field/people", App: "field-people", Title: "Field People",
		Aggregate: "repair-person", Plural: "repair-people", Subdomain: "staff", Port: 8092,
	}
)

func rendered(t *testing.T, a Answers) map[string][]byte {
	t.Helper()
	files, err := render(a)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string][]byte{}
	for _, f := range files {
		if _, dup := out[f.path]; dup {
			t.Fatalf("%s is written twice", f.path)
		}
		out[f.path] = f.data
	}
	return out
}

// Generating with the template's own tokens writes the template back, byte for byte: every token
// is replaced by itself, and the sorted OpenAPI document is the one committed.
func TestTheTemplatesOwnTokensWriteTheTemplate(t *testing.T) {
	out := rendered(t, sample)
	n := 0
	err := walkTemplate(func(rel string, data []byte) {
		n++
		name := strings.TrimSuffix(rel, ".tmpl")
		if !bytes.Equal(out[name], data) {
			t.Errorf("%s: generating with the template's tokens changed it", rel)
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	if n < 40 {
		t.Fatalf("only %d template files", n)
	}
	if !bytes.Equal(out["CLAUDE.md"], out["AGENTS.md"]) {
		t.Error("CLAUDE.md is not a copy of AGENTS.md")
	}
}

// No template literal survives a generation with other answers: a word the replacement missed would
// be a sample name in someone's service.
func TestNoTemplateWordSurvives(t *testing.T) {
	for _, a := range []Answers{plain, twoWords} {
		for p, data := range rendered(t, a) {
			if strings.HasPrefix(p, ".agents/") || strings.HasPrefix(p, ".claude/") || strings.HasSuffix(p, "go.sum") {
				continue // the skills are the framework's text; checksums are not words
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

func excerpt(data []byte, i int) string {
	return string(data[max(0, i-30):min(len(data), i+30)])
}

// The listing of what seroni new writes, and which tokens each template file holds, is committed: a
// review of a framework change then shows what it does to a new service. Run
// go test -run Listing -update to rewrite it.
func TestTheGeneratedFilesMatchTheListing(t *testing.T) {
	rep := replacer(twoWords)
	var b strings.Builder
	b.WriteString("# seroni new's files for the answers twoWords (fwcli_test.go), and the tokens each template file holds.\n")
	err := walkTemplate(func(rel string, data []byte) {
		var held []string
		if !strings.HasSuffix(rel, "go.sum.tmpl") {
			held = tokensIn(string(data))
		}
		b.WriteString(rep.Replace(strings.TrimSuffix(rel, ".tmpl")) + "\t" + strings.Join(held, ",") + "\n")
	})
	if err != nil {
		t.Fatal(err)
	}
	b.WriteString("# and from elsewhere\n")
	for _, p := range slices.Sorted(maps.Keys(rendered(t, twoWords))) {
		if p == "CLAUDE.md" || p == recordPath || strings.HasPrefix(p, "tools/lint/") {
			b.WriteString(p + "\n")
		}
	}
	names, err := skillNames()
	if err != nil {
		t.Fatal(err)
	}
	b.WriteString(".agents/skills/ and .claude/skills/: " + strings.Join(names, " ") + "\n")
	got := b.String()
	golden := filepath.Join("testdata", "listing.txt")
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
		t.Errorf("the generated files differ from %s; if the change is meant, run go test -run Listing -update and review the diff\n%s", golden, got)
	}
}

// tokensIn names the tokens the replacement finds in text, as it finds them: in one pass, the
// longest literal first at each position.
func tokensIn(text string) []string {
	seen := map[string]bool{}
	for i := 0; i < len(text); {
		matched := false
		for _, tk := range tokens(sample) {
			if strings.HasPrefix(text[i:], tk.from) {
				seen[tk.name], matched = true, true
				i += len(tk.from)
				break
			}
		}
		if !matched {
			i++
		}
	}
	return slices.Sorted(maps.Keys(seen))
}

func walkTemplate(f func(rel string, data []byte)) error {
	return walkFS(templateRoot, f)
}

func TestTheAnswersAreChecked(t *testing.T) {
	names, err := templateNames()
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(names, "Status") || slices.Contains(names, "SampleItem") {
		t.Fatalf("the template's own names: %v", names)
	}
	for _, a := range []Answers{plain, twoWords, {Module: "example.com/x", App: "id-cards", Title: "ID cards", Aggregate: "id-card", Plural: "id-cards", Subdomain: "cards", Port: 9000}} {
		if err := a.Check(names); err != nil {
			t.Errorf("%+v refused: %v", a, err)
		}
	}
	refused := map[string]func(a *Answers){
		"no module":               func(a *Answers) { a.Module = "" },
		"a module without domain": func(a *Answers) { a.Module = "orders" },
		"the framework's module":  func(a *Answers) { a.Module = "seroni.logres.io/go/x" },
		"an upper-case app":       func(a *Answers) { a.App = "Orders" },
		"a platform database":     func(a *Answers) { a.App = "flowcatalyst" },
		"a title with a quote":    func(a *Answers) { a.Title = `Say "hi"` },
		"a double hyphen":         func(a *Answers) { a.Aggregate = "work--order" },
		"the same plural":         func(a *Answers) { a.Plural = a.Aggregate },
		"a reserved package":      func(a *Answers) { a.Aggregate, a.Plural = "event", "events" },
		"a template name":         func(a *Answers) { a.Aggregate, a.Plural = "status", "statuses" },
		"a framework table":       func(a *Answers) { a.Aggregate, a.Plural = "fw-lock", "fw-locks" },
		"logres's port":           func(a *Answers) { a.Port = 8080 },
		"logres's database port":  func(a *Answers) { a.Port = 15432 },
		"a privileged port":       func(a *Answers) { a.Port = 80 },
		"a long aggregate":        func(a *Answers) { a.Aggregate = strings.Repeat("a", maxName+1) },
	}
	for name, change := range refused {
		a := plain
		change(&a)
		if err := a.Check(names); err == nil {
			t.Errorf("%s: accepted %+v", name, a)
		}
	}
}

func TestNameForms(t *testing.T) {
	f := formsOf(twoWords)
	got := []string{f.aggKebab, f.aggPascal, f.aggCamel, f.aggSnake, f.aggUpper, f.aggJoined, f.aggWords, f.aggSentence, f.plPascal, f.plSnake, f.appSnake}
	want := []string{"repair-person", "RepairPerson", "repairPerson", "repair_person", "REPAIR_PERSON", "repairperson", "repair person", "Repair person", "RepairPeople", "repair_people", "field_people"}
	if !slices.Equal(got, want) {
		t.Errorf("forms %v, want %v", got, want)
	}
	if k, p, c, _, _, _, _ := nameForms("id-card"); k != "id-card" || p != "IDCard" || c != "idCard" {
		t.Errorf("id-card: %s %s %s", k, p, c)
	}
}

func TestNewWritesOnlyIntoANewOrEmptyDirectory(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "keep"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	args := []string{"new", dir, "--module", plain.Module, "--app", plain.App, "--title", plain.Title, "--aggregate", plain.Aggregate, "--plural", plain.Plural}
	if code := Main(args, &stdout, &stderr); code != 1 || !strings.Contains(stderr.String(), "not empty") {
		t.Errorf("a non-empty directory: %d %s", code, stderr.String())
	}
	target := filepath.Join(dir, "svc")
	args[1] = target
	stderr.Reset()
	if code := Main(args, &stdout, &stderr); code != 0 {
		t.Fatalf("seroni new: %d %s", code, stderr.String())
	}
	for _, p := range []string{"go.mod", "CLAUDE.md", "order/order.go", ".agents/skills/flowcatalyst-use-case/SKILL.md", ".claude/skills/flowcatalyst-application-layout/SKILL.md", "tools/lint/go.mod"} {
		if _, err := os.Stat(filepath.Join(target, p)); err != nil {
			t.Errorf("%s was not written: %v", p, err)
		}
	}
	mod, err := os.ReadFile(filepath.Join(target, "go.mod"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(string(mod), "module example.com/acme/orders\n") || strings.Contains(string(mod), "replace") {
		t.Errorf("go.mod:\n%s", mod)
	}
	lint, err := os.ReadFile(filepath.Join(target, "tools/lint/go.mod"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(string(lint), "module example.com/acme/orders/tools/lint\n") {
		t.Errorf("tools/lint/go.mod starts %q", strings.SplitN(string(lint), "\n", 2)[0])
	}
	if !strings.Contains(stdout.String(), "logres start") || !strings.Contains(stdout.String(), "logres init --framework --code orders") {
		t.Errorf("the next steps:\n%s", stdout.String())
	}
	var r Record
	raw, err := os.ReadFile(filepath.Join(target, recordPath))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &r); err != nil {
		t.Fatal(err)
	}
	if r.Answers != plain || r.Modules[frameworkModule] == "" || len(r.Modules) != 4 {
		t.Errorf("record %+v", r)
	}
}

func TestThePhoneAppIsNotBuilt(t *testing.T) {
	var stdout, stderr bytes.Buffer
	code := Main([]string{
		"new", filepath.Join(t.TempDir(), "x"), "--module", plain.Module, "--app", plain.App, "--title", plain.Title,
		"--aggregate", plain.Aggregate, "--plural", plain.Plural, "--phone-app", "field",
	}, &stdout, &stderr)
	if code != 1 || !strings.Contains(stderr.String(), "not built") {
		t.Errorf("--phone-app: %d %s", code, stderr.String())
	}
}

func TestSkillsUpdateReplacesOnlyTheFrameworksSkills(t *testing.T) {
	dir := t.TempDir()
	if _, err := UpdateSkills(dir, true); err != nil {
		t.Fatal(err)
	}
	if _, err := UpdateSkills(dir, true); err == nil {
		t.Error("a second install was accepted")
	}
	stale := filepath.Join(dir, ".claude/skills/flowcatalyst-gone/SKILL.md")
	own := filepath.Join(dir, ".claude/skills/acme-billing/SKILL.md")
	edited := filepath.Join(dir, ".agents/skills/flowcatalyst-use-case/SKILL.md")
	for _, p := range []string{stale, own} {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(edited, []byte("edited"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := UpdateSkills(dir, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(stale); !errors.Is(err, os.ErrNotExist) {
		t.Error("a skill this fw does not have was kept")
	}
	if _, err := os.Stat(own); err != nil {
		t.Error("the application's own skill was removed")
	}
	if got, _ := os.ReadFile(edited); string(got) == "edited" {
		t.Error("an edited framework skill was kept")
	}
	if !slices.Contains(res.Removed, filepath.Join(".claude/skills", "flowcatalyst-gone")) {
		t.Errorf("removed %v", res.Removed)
	}
}

func TestSkillsUpdateRefusesAnotherFrameworkVersion(t *testing.T) {
	dir := t.TempDir()
	mod := "module example.com/x\n\ngo 1.27\n\nrequire (\n\tseroni.logres.io/go v0.0.1\n)\n"
	if err := os.WriteFile(filepath.Join(dir, "go.mod"), []byte(mod), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := UpdateSkills(dir, false); !errors.Is(err, ErrVersionMismatch) {
		t.Errorf("another version: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, ".agents")); !errors.Is(err, os.ErrNotExist) {
		t.Error("a refused update wrote skills")
	}
	right := strings.Replace(mod, "v0.0.1", moduleSet()[frameworkModule], 1)
	if err := os.WriteFile(filepath.Join(dir, "go.mod"), []byte(right), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := UpdateSkills(dir, false); err != nil {
		t.Errorf("the right version: %v", err)
	}
}

// The template requires the framework's four modules, and nothing replaces them.
func TestTheTemplateRequiresTheFourModules(t *testing.T) {
	set := moduleSet()
	for _, m := range []string{frameworkModule, frameworkModule + "/ui", frameworkModule + "/ui/fwui", frameworkModule + "/logres"} {
		if !strings.HasPrefix(set[m], "v") {
			t.Errorf("the template does not require %s", m)
		}
	}
	mod, err := templateFS.ReadFile(templateRoot + "/go.mod.tmpl")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(mod), "replace") {
		t.Error("the template's go.mod replaces a module")
	}
}

func TestSortOpenAPI(t *testing.T) {
	in := `{
  "paths": {
    "/b": {
      "x": 1
    },
    "/a": {
      "y": [
        1
      ]
    }
  },
  "tags": [
    {
      "name": "z"
    },
    {
      "name": "a"
    }
  ]
}`
	want := `{
  "paths": {
    "/a": {
      "y": [
        1
      ]
    },
    "/b": {
      "x": 1
    }
  },
  "tags": [
    {
      "name": "a"
    },
    {
      "name": "z"
    }
  ]
}`
	if got := sortOpenAPI(in); got != want {
		t.Errorf("got\n%s", got)
	}
}

// walkFS calls f with every template file's path (relative to root) and content.
func walkFS(root string, f func(rel string, data []byte)) error {
	return walkEmbed(templateFS, root, f)
}

func walkEmbed(efs fs.ReadFileFS, root string, f func(rel string, data []byte)) error {
	return fs.WalkDir(efs, root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := efs.ReadFile(p)
		if err != nil {
			return err
		}
		f(strings.TrimPrefix(p, root+"/"), data)
		return nil
	})
}

var (
	plainJava = Answers{
		Lang: LangJava, Group: "com.acme.orders", App: "orders", Title: "Orders",
		Aggregate: "order", Plural: "orders", Subdomain: "orders", Port: DefaultPort,
	}
	twoWordsJava = Answers{
		Lang: LangJava, Group: "net.example.field", App: "field-people", Title: "Field People",
		Aggregate: "repair-person", Plural: "repair-people", Subdomain: "staff", Port: 8092,
	}
)

func TestJavaTemplatesOwnTokensWriteTheTemplate(t *testing.T) {
	files, err := render(sampleJava)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]file{}
	for _, f := range files {
		if _, dup := out[f.path]; dup {
			t.Fatalf("%s is written twice", f.path)
		}
		out[f.path] = f
	}
	n := 0
	err = walkEmbed(javaTemplateFS, javaTemplateRoot, func(rel string, data []byte) {
		n++
		if !bytes.Equal(out[rel].data, data) {
			t.Errorf("%s: generating with the Java template's tokens changed it", rel)
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	if n < 20 {
		t.Fatalf("only %d Java template files", n)
	}
	if !bytes.Equal(out["CLAUDE.md"].data, out["AGENTS.md"].data) {
		t.Error("CLAUDE.md is not a copy of AGENTS.md")
	}
	if out["mvnw"].mode != 0o755 {
		t.Errorf("mvnw mode = %o, want 755", out["mvnw"].mode)
	}
}

func TestNoJavaTemplateWordSurvives(t *testing.T) {
	idCardsJava := Answers{
		Lang: LangJava, Group: "com.acme.cards", App: "id-cards", Title: "ID Cards",
		Aggregate: "id-card", Plural: "id-cards", Subdomain: "cards", Port: 9000,
	}
	for _, a := range []Answers{plainJava, twoWordsJava, idCardsJava} {
		for p, data := range rendered(t, a) {
			if strings.HasPrefix(p, ".agents/") || strings.HasPrefix(p, ".claude/") || p == "mvnw" || p == "mvnw.cmd" {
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

func TestJavaAnswersAreChecked(t *testing.T) {
	names := javaTemplateNames()
	for _, a := range []Answers{
		plainJava,
		twoWordsJava,
		{Lang: LangJava, Group: "com.example.idcards", App: "id-cards", Title: "ID cards", Aggregate: "id-card", Plural: "id-cards", Subdomain: "cards", Port: 9000},
	} {
		if err := a.Check(names); err != nil {
			t.Errorf("%+v refused: %v", a, err)
		}
	}
	refused := map[string]func(a *Answers){
		"unknown lang":             func(a *Answers) { a.Lang = "python" },
		"module with java":         func(a *Answers) { a.Module = "example.com/acme/orders" },
		"group with go":            func(a *Answers) { a.Lang = LangGo; a.Module = "example.com/acme/orders"; a.Group = "com.acme.orders" },
		"empty group":              func(a *Answers) { a.Group = "" },
		"single-segment group":     func(a *Answers) { a.Group = "orders" },
		"uppercase group":          func(a *Answers) { a.Group = "com.Acme.orders" },
		"hyphenated group":         func(a *Answers) { a.Group = "com.my-org.orders" },
		"keyword in group":         func(a *Answers) { a.Group = "com.example.default" },
		"framework group":          func(a *Answers) { a.Group = "io.flowcatalyst.framework.orders" },
		"java keyword aggregate":   func(a *Answers) { a.Aggregate, a.Plural = "class", "classes" },
		"template class collision": func(a *Answers) { a.Aggregate, a.Plural = "application", "applications" },
		"page class collision":     func(a *Answers) { a.Aggregate, a.Plural = "page", "pages" },
		"same plural":              func(a *Answers) { a.Plural = a.Aggregate },
		"framework table":          func(a *Answers) { a.Aggregate, a.Plural = "fw-lock", "fw-locks" },
		"logres port":              func(a *Answers) { a.Port = 8080 },
	}
	for name, change := range refused {
		a := plainJava
		change(&a)
		if err := a.Check(names); err == nil {
			t.Errorf("%s: accepted %+v", name, a)
		}
	}
}

func TestNewJavaService(t *testing.T) {
	t.Run("default group", func(t *testing.T) {
		target := filepath.Join(t.TempDir(), "svc")
		var stdout, stderr bytes.Buffer
		args := []string{
			"new", target, "--lang", "java",
			"--app", "field-people", "--title", "Field People",
			"--aggregate", "repair-person", "--plural", "repair-people",
		}
		if code := Main(args, &stdout, &stderr); code != 0 {
			t.Fatalf("seroni new --lang java: %d %s", code, stderr.String())
		}
		wantFiles := []string{
			"pom.xml",
			".mvn/jvm.config",
			".mvn/wrapper/maven-wrapper.properties",
			"mvnw",
			"AGENTS.md",
			"CLAUDE.md",
			"README.md",
			"config/application.yaml",
			"web/openapi.json",
			"src/main/resources/db/migration/repair-people/V0001__create_repair_people.sql",
			"src/main/sql/com/example/fieldpeople/RepairPersonSql.sql",
			"src/main/java-generated/com/example/fieldpeople/RepairPersonSql.java",
			"src/main/java/com/example/fieldpeople/Application.java",
			"src/main/java/com/example/fieldpeople/RepairPerson.java",
			"src/main/java/com/example/fieldpeople/RepairPeopleApi.java",
			"src/test/java/com/example/fieldpeople/ApplicationTest.java",
			".agents/skills/flowcatalyst-use-case/SKILL.md",
			".claude/skills/flowcatalyst-schema/SKILL.md",
		}
		for _, p := range wantFiles {
			if _, err := os.Stat(filepath.Join(target, p)); err != nil {
				t.Errorf("%s was not written: %v", p, err)
			}
		}
		info, err := os.Stat(filepath.Join(target, "mvnw"))
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm()&0o111 == 0 {
			t.Errorf("mvnw is not executable: %v", info.Mode())
		}
		pom, err := os.ReadFile(filepath.Join(target, "pom.xml"))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(pom), "<groupId>com.example.fieldpeople</groupId>") ||
			!strings.Contains(string(pom), "<artifactId>field-people</artifactId>") ||
			!strings.Contains(string(pom), "<version>0.17.0</version>") ||
			!strings.Contains(string(pom), "https://maven.pkg.github.com/logres-io/seroni") {
			t.Errorf("pom.xml:\n%s", pom)
		}
		if !strings.Contains(stdout.String(), "./mvnw verify") || !strings.Contains(stdout.String(), "logres start") || !strings.Contains(stdout.String(), "logres init --framework --code field-people") {
			t.Errorf("next steps:\n%s", stdout.String())
		}
		var r Record
		raw, err := os.ReadFile(filepath.Join(target, recordPath))
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(raw, &r); err != nil {
			t.Fatal(err)
		}
		if r.Template != "java-service" || r.Answers.Group != "com.example.fieldpeople" || r.Modules[javaFrameworkParent] != "0.17.0" {
			t.Errorf("record %+v", r)
		}
	})

	t.Run("explicit group and unknown lang rejected", func(t *testing.T) {
		target := filepath.Join(t.TempDir(), "orders")
		var stdout, stderr bytes.Buffer
		args := []string{
			"new", target, "--lang", "java", "--group", "com.acme.orders",
			"--app", "orders", "--title", "Orders",
			"--aggregate", "order", "--plural", "orders",
		}
		if code := Main(args, &stdout, &stderr); code != 0 {
			t.Fatalf("seroni new --lang java --group: %d %s", code, stderr.String())
		}
		if _, err := os.Stat(filepath.Join(target, "src/main/java/com/acme/orders/Order.java")); err != nil {
			t.Errorf("expected com/acme/orders/Order.java: %v", err)
		}
		stderr.Reset()
		badArgs := []string{
			"new", filepath.Join(t.TempDir(), "bad"), "--lang", "python",
			"--app", "orders", "--title", "Orders", "--aggregate", "order", "--plural", "orders",
		}
		if code := Main(badArgs, &stdout, &stderr); code != 1 || !strings.Contains(stderr.String(), "must be go, java, rust or ts") {
			t.Errorf("unknown --lang: code=%d stderr=%s", code, stderr.String())
		}
	})
}

func TestJavaTemplatePinsAppParentVersion(t *testing.T) {
	set := javaModuleSet()
	if set[javaFrameworkParent] != "0.17.0" {
		t.Errorf("java parent version = %q, want 0.17.0", set[javaFrameworkParent])
	}
}

func TestSortModels(t *testing.T) {
	in := "package dbq\n\nimport (\n\t\"time\"\n)\n\ntype Outbox struct {\n\tA time.Time\n}\n\ntype Orders struct {\n\tB int\n}\n"
	want := "package dbq\n\nimport (\n\t\"time\"\n)\n\ntype Orders struct {\n\tB int\n}\n\ntype Outbox struct {\n\tA time.Time\n}\n"
	if got := sortModels(in); got != want {
		t.Errorf("got\n%s", got)
	}
}

var (
	plainRust = Answers{
		Lang: LangRust, App: "orders", Title: "Orders",
		Aggregate: "order", Plural: "orders", Subdomain: "orders", Port: DefaultPort,
	}
	twoWordsRust = Answers{
		Lang: LangRust, App: "field-people", Title: "Field People",
		Aggregate: "repair-person", Plural: "repair-people", Subdomain: "staff", Port: 8092,
	}
	idCardsRust = Answers{
		Lang: LangRust, App: "id-cards", Title: "ID Cards",
		Aggregate: "id-card", Plural: "id-cards", Subdomain: "cards", Port: 9000,
	}
)

func TestRustTemplatesOwnTokensWriteTheTemplate(t *testing.T) {
	out := rendered(t, sampleRust)
	n := 0
	err := walkEmbed(rustTemplateFS, rustTemplateRoot, func(rel string, data []byte) {
		n++
		name := strings.TrimSuffix(rel, ".tmpl")
		if !bytes.Equal(out[name], data) {
			t.Errorf("%s: generating with the Rust template's tokens changed it", rel)
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	if n < 15 {
		t.Fatalf("only %d Rust template files", n)
	}
	if !bytes.Equal(out["CLAUDE.md"], out["AGENTS.md"]) {
		t.Error("CLAUDE.md is not a copy of AGENTS.md")
	}
}

func TestNoRustTemplateWordSurvives(t *testing.T) {
	for _, a := range []Answers{plainRust, twoWordsRust, idCardsRust} {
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

func TestTheGeneratedRustFilesMatchTheListing(t *testing.T) {
	rep := replacer(twoWordsRust)
	type entry struct {
		path string
		held string
	}
	var entries []entry
	err := walkEmbed(rustTemplateFS, rustTemplateRoot, func(rel string, data []byte) {
		held := tokensInFor(sampleRust, string(data))
		outPath := rep.Replace(strings.TrimSuffix(rel, ".tmpl"))
		if isSQLXQueryFile(rel) {
			var rwErr error
			outPath, _, rwErr = rewriteSQLX(rel, rep.Replace(string(data)))
			if rwErr != nil {
				t.Fatal(rwErr)
			}
		}
		entries = append(entries, entry{outPath, strings.Join(held, ",")})
	})
	if err != nil {
		t.Fatal(err)
	}
	slices.SortFunc(entries, func(a, b entry) int { return strings.Compare(a.path, b.path) })
	var b strings.Builder
	b.WriteString("# seroni new --lang rust files for twoWordsRust (fwcli_test.go), and the tokens each template file holds.\n")
	for _, e := range entries {
		b.WriteString(e.path + "\t" + e.held + "\n")
	}
	b.WriteString("# and from elsewhere\n")
	for _, p := range slices.Sorted(maps.Keys(rendered(t, twoWordsRust))) {
		if p == "CLAUDE.md" || p == recordPath {
			b.WriteString(p + "\n")
		}
	}
	names, err := skillNames()
	if err != nil {
		t.Fatal(err)
	}
	b.WriteString(".agents/skills/ and .claude/skills/: " + strings.Join(names, " ") + "\n")
	got := b.String()
	golden := filepath.Join("testdata", "listing-rust.txt")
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
		t.Errorf("the generated Rust files differ from %s; if the change is meant, run go test -run Listing -update and review the diff\n%s", golden, got)
	}
}

func tokensInFor(base Answers, text string) []string {
	seen := map[string]bool{}
	for i := 0; i < len(text); {
		matched := false
		for _, tk := range tokens(base) {
			if strings.HasPrefix(text[i:], tk.from) {
				seen[tk.name], matched = true, true
				i += len(tk.from)
				break
			}
		}
		if !matched {
			i++
		}
	}
	return slices.Sorted(maps.Keys(seen))
}

func TestRustAnswersAreChecked(t *testing.T) {
	names := rustTemplateNames()
	for _, a := range []Answers{plainRust, twoWordsRust, idCardsRust} {
		if err := a.Check(names); err != nil {
			t.Errorf("%+v refused: %v", a, err)
		}
	}
	refused := map[string]func(a *Answers){
		"module with rust":     func(a *Answers) { a.Module = "example.com/acme/orders" },
		"group with rust":      func(a *Answers) { a.Group = "com.acme.orders" },
		"rust keyword app":     func(a *Answers) { a.App = "match" },
		"rust keyword agg":     func(a *Answers) { a.Aggregate, a.Plural = "type", "types" },
		"rust keyword plural":  func(a *Answers) { a.Aggregate, a.Plural = "item", "match" },
		"reserved module name": func(a *Answers) { a.Aggregate, a.Plural = "entry", "app" },
		"template type clash":  func(a *Answers) { a.Aggregate, a.Plural = "declared", "declareds" },
		"same plural":          func(a *Answers) { a.Plural = a.Aggregate },
		"framework table":      func(a *Answers) { a.Aggregate, a.Plural = "fw-lock", "fw-locks" },
		"logres port":          func(a *Answers) { a.Port = 8080 },
	}
	for name, change := range refused {
		a := plainRust
		change(&a)
		if err := a.Check(names); err == nil {
			t.Errorf("%s: accepted %+v", name, a)
		}
	}
}

func TestNewRustService(t *testing.T) {
	target := filepath.Join(t.TempDir(), "svc")
	var stdout, stderr bytes.Buffer
	args := []string{
		"new", target, "--lang", "rust",
		"--app", "field-people", "--title", "Field People",
		"--aggregate", "repair-person", "--plural", "repair-people",
		"--subdomain", "staff",
	}
	if code := Main(args, &stdout, &stderr); code != 0 {
		t.Fatalf("seroni new --lang rust: %d %s", code, stderr.String())
	}
	wantFiles := []string{
		".cargo/config.toml",
		"Cargo.toml",
		"fw-sql.toml",
		"rust-toolchain.toml",
		"clippy.toml",
		"Makefile",
		".gitignore",
		".github/workflows/ci.yml",
		"AGENTS.md",
		"CLAUDE.md",
		"README.md",
		"config/application.yaml",
		"config/application-local.yaml",
		"config/secrets.local.example.yaml",
		"migrations/V0001__create_repair_people.sql",
		"web/openapi.json",
		"src/main.rs",
		"src/lib.rs",
		"src/app.rs",
		"src/repair_people.rs",
		"tests/service.rs",
		".agents/skills/flowcatalyst-use-case/SKILL.md",
		".claude/skills/flowcatalyst-application-layout/SKILL.md",
	}
	for _, p := range wantFiles {
		if _, err := os.Stat(filepath.Join(target, p)); err != nil {
			t.Errorf("%s was not written: %v", p, err)
		}
	}
	cargo, err := os.ReadFile(filepath.Join(target, "Cargo.toml"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(cargo), `name = "field-people"`) ||
		!strings.Contains(string(cargo), `edition = "2024"`) ||
		!strings.Contains(string(cargo), `rust-version = "1.98"`) {
		t.Errorf("Cargo.toml:\n%s", cargo)
	}
	mainRS, err := os.ReadFile(filepath.Join(target, "src/main.rs"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(mainRS), "use field_people::app::{build, new_app};") {
		t.Errorf("src/main.rs did not substitute snake_case crate name:\n%s", mainRS)
	}
	if !strings.Contains(stdout.String(), "make check") || !strings.Contains(stdout.String(), "logres start") || !strings.Contains(stdout.String(), "logres init --framework --code field-people") {
		t.Errorf("next steps:\n%s", stdout.String())
	}
	var r Record
	raw, err := os.ReadFile(filepath.Join(target, recordPath))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &r); err != nil {
		t.Fatal(err)
	}
	if r.Template != "rust-service" || r.Answers.App != "field-people" || r.Modules[rustFrameworkCrate] == "" {
		t.Errorf("record %+v", r)
	}
	// .sqlx/ holds the offline cache with hashes recomputed for repair_people.
	sqlxEntries, err := os.ReadDir(filepath.Join(target, ".sqlx"))
	if err != nil {
		t.Fatal(err)
	}
	if len(sqlxEntries) != 5 {
		t.Fatalf(".sqlx/ has %d entries, want 5", len(sqlxEntries))
	}
	for _, e := range sqlxEntries {
		raw, err := os.ReadFile(filepath.Join(target, ".sqlx", e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		var doc struct {
			Query string `json:"query"`
			Hash  string `json:"hash"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("%s: %v", e.Name(), err)
		}
		sum := sha256.Sum256([]byte(doc.Query))
		wantHash := hex.EncodeToString(sum[:])
		if doc.Hash != wantHash {
			t.Errorf("%s: hash = %q, want %q", e.Name(), doc.Hash, wantHash)
		}
		if e.Name() != "query-"+wantHash+".json" {
			t.Errorf("filename %q, want query-%s.json", e.Name(), wantHash)
		}
		if !strings.Contains(doc.Query, "repair_people") {
			t.Errorf("%s: query does not target repair_people: %q", e.Name(), doc.Query)
		}
	}
	// seroni skills update works on a Rust repository without go.mod.
	if _, err := UpdateSkills(target, false); err != nil {
		t.Errorf("UpdateSkills on Rust service failed: %v", err)
	}
}

func TestHelpAndVersionUseSeroniBranding(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if code := Main([]string{"--help"}, &stdout, &stderr); code != 0 {
		t.Fatalf("seroni --help: code=%d stderr=%s", code, stderr.String())
	}
	help := stdout.String()
	if !strings.Contains(help, "seroni is the Seroni framework's tool.") ||
		!strings.Contains(help, "seroni new ") ||
		!strings.Contains(help, "seroni skills update") ||
		!strings.Contains(help, "seroni version") {
		t.Errorf("unexpected help output:\n%s", help)
	}
	stdout.Reset()
	if code := Main([]string{"version"}, &stdout, &stderr); code != 0 {
		t.Fatalf("seroni version: code=%d stderr=%s", code, stderr.String())
	}
	if !strings.HasPrefix(stdout.String(), "seroni ") {
		t.Errorf("unexpected version output:\n%s", stdout.String())
	}
}

func TestRustTemplatePinsFrameworkGitSource(t *testing.T) {
	set := rustModuleSet()
	want := "git:https://github.com/logres-io/seroni@rust-v0.11.0"
	if set[rustFrameworkCrate] != want {
		t.Errorf("rust framework source = %q, want %s", set[rustFrameworkCrate], want)
	}
}
