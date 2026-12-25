package fwcli

import (
	"bytes"
	"encoding/json"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

var (
	plainBlood = Answers{
		Lang: LangBlood, App: "orders", Title: "Orders",
		Aggregate: "order", Plural: "orders", Subdomain: "orders", Port: DefaultPort,
	}
	twoWordsBlood = Answers{
		Lang: LangBlood, App: "field-people", Title: "Field People",
		Aggregate: "repair-person", Plural: "repair-people", Subdomain: "staff", Port: 8092,
	}
	idCardsBlood = Answers{
		Lang: LangBlood, App: "id-cards", Title: "ID Cards",
		Aggregate: "id-card", Plural: "id-cards", Subdomain: "cards", Port: 9000,
	}
)

func TestBloodTemplatesOwnTokensWriteTheTemplate(t *testing.T) {
	out := rendered(t, sampleBlood)
	n := 0
	err := walkEmbed(bloodTemplateFS, bloodTemplateRoot, func(rel string, data []byte) {
		n++
		if !bytes.Equal(out[rel], data) {
			t.Errorf("%s: generating with the Blood template's tokens changed it", rel)
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	if n < 15 {
		t.Fatalf("only %d Blood template files", n)
	}
	if !bytes.Equal(out["CLAUDE.md"], out["AGENTS.md"]) {
		t.Error("CLAUDE.md is not a copy of AGENTS.md")
	}
}

func TestNoBloodTemplateWordSurvives(t *testing.T) {
	for _, a := range []Answers{plainBlood, twoWordsBlood, idCardsBlood} {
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

func TestTheGeneratedBloodFilesMatchTheListing(t *testing.T) {
	rep := replacer(twoWordsBlood)
	var lines []string
	err := walkEmbed(bloodTemplateFS, bloodTemplateRoot, func(rel string, data []byte) {
		lines = append(lines, rep.Replace(rel)+"\t"+strings.Join(tokensInFor(sampleBlood, string(data)), ",")+"\n")
	})
	if err != nil {
		t.Fatal(err)
	}
	slices.Sort(lines)
	var b strings.Builder
	b.WriteString("# seroni new --lang blood files for twoWordsBlood (blood_test.go), and the tokens each template file holds.\n")
	b.WriteString(strings.Join(lines, ""))
	b.WriteString("# and from elsewhere\n")
	for _, p := range slices.Sorted(maps.Keys(rendered(t, twoWordsBlood))) {
		if p == "CLAUDE.md" || p == recordPath || strings.Contains(p, "/skills/") {
			b.WriteString(p + "\n")
		}
	}
	got := b.String()
	golden := filepath.Join("testdata", "listing-blood.txt")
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
		t.Errorf("the generated Blood files differ from %s; if the change is meant, run go test -run Listing -update and review the diff\n%s", golden, got)
	}
}

func TestBloodAnswersAreChecked(t *testing.T) {
	for _, a := range []Answers{plainBlood, twoWordsBlood, idCardsBlood} {
		if err := a.Check(nil); err != nil {
			t.Errorf("%+v refused: %v", a, err)
		}
	}
	refused := map[string]struct {
		change func(a *Answers)
		says   string
	}{
		"module with blood":   {func(a *Answers) { a.Module = "example.com/acme/orders" }, "--module"},
		"group with blood":    {func(a *Answers) { a.Group = "com.acme.orders" }, "--group"},
		"keyword app":         {func(a *Answers) { a.App = "match" }, "a Blood keyword"},
		"package app":         {func(a *Answers) { a.App = "seroni" }, "already uses the name"},
		"variable app":        {func(a *Answers) { a.App = "receivers" }, "already uses the name"},
		"parameter app":       {func(a *Answers) { a.App = "cmd" }, "already uses the name"},
		"file of the service": {func(a *Answers) { a.Aggregate, a.Plural = "definition", "definitions" }, "definitions.blood"},
		"type of the service": {func(a *Answers) { a.Aggregate, a.Plural = "review", "reviews" }, "Review"},
		"type of Blood":       {func(a *Answers) { a.Aggregate, a.Plural = "option", "options" }, "Option"},
		"same plural":         {func(a *Answers) { a.Plural = a.Aggregate }, "must differ"},
		"framework table":     {func(a *Answers) { a.Aggregate, a.Plural = "fw-lock", "fw-locks" }, "the framework's"},
		"logres port":         {func(a *Answers) { a.Port = 8080 }, "8080"},
	}
	for name, c := range refused {
		a := plainBlood
		c.change(&a)
		if err := a.Check(nil); err == nil || !strings.Contains(err.Error(), c.says) {
			t.Errorf("%s: got %v, want an error with %q", name, err, c.says)
		}
	}
}

func TestNewBloodService(t *testing.T) {
	target := filepath.Join(t.TempDir(), "svc")
	var stdout, stderr bytes.Buffer
	args := []string{
		"new", target, "--lang", "blood",
		"--app", "field-people", "--title", "Field People",
		"--aggregate", "repair-person", "--plural", "repair-people",
		"--subdomain", "staff",
	}
	if code := Main(args, &stdout, &stderr); code != 0 {
		t.Fatalf("seroni new --lang blood: %d %s", code, stderr.String())
	}
	for _, step := range []string{"make check", "logres start", "logres init --framework --code field-people", "not for production"} {
		if !strings.Contains(stdout.String(), step) {
			t.Errorf("the next steps do not say %q:\n%s", step, stdout.String())
		}
	}
	read := func(p string) string {
		raw, err := os.ReadFile(filepath.Join(target, p))
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	if s := read(bloodManifest); !strings.Contains(s, `name: "field_people"`) || !strings.Contains(s, `entry: "field_people.main"`) {
		t.Errorf("package.blood:\n%s", s)
	}
	if s := read("repair_people.blood"); !strings.Contains(s, "pub struct RepairPerson {") {
		t.Errorf("repair_people.blood does not declare RepairPerson:\n%s", s)
	}
	if s := read(".gitignore"); !strings.Contains(s, ".env.local") {
		t.Errorf(".gitignore does not name the secrets file:\n%s", s)
	}
	var r Record
	if err := json.Unmarshal([]byte(read(recordPath)), &r); err != nil {
		t.Fatal(err)
	}
	if r.Template != "blood-service" || r.Answers.App != "field-people" || r.Modules[bloodFrameworkPackage] == "" {
		t.Errorf("record %+v", r)
	}
}

// A Blood service has the Blood skill and no other, also after an update.
func TestSkillsUpdateOfABloodService(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "svc")
	if err := Generate(dir, twoWordsBlood); err != nil {
		t.Fatal(err)
	}
	skill := filepath.Join(dir, ".agents", "skills", "seroni-blood", "SKILL.md")
	if err := os.WriteFile(skill, []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := UpdateSkills(dir, false); err != nil {
		t.Fatal(err)
	}
	want, err := bloodSkillsFS.ReadFile("blood-skills/seroni-blood/SKILL.md")
	if err != nil {
		t.Fatal(err)
	}
	for _, home := range skillHomes {
		entries, err := os.ReadDir(filepath.Join(dir, home))
		if err != nil {
			t.Fatal(err)
		}
		if len(entries) != 1 || entries[0].Name() != "seroni-blood" {
			t.Errorf("%s holds %v", home, entries)
		}
	}
	if got, err := os.ReadFile(skill); err != nil || !bytes.Equal(got, want) {
		t.Errorf("the skill was not replaced (%v)", err)
	}
}

// Every package of the framework is of one commit, in package.blood and in package.lock: two would be
// two copies of the core's types.
func TestBloodTemplateNamesOneCommit(t *testing.T) {
	read := func(name string) string {
		raw, err := bloodTemplateFS.ReadFile(bloodTemplateRoot + "/" + name)
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	manifest, lock := read(bloodManifest), read("package.lock")
	sources := bloodFrameworkSource.FindAllStringSubmatch(manifest, -1)
	if named := strings.Count(manifest, `Dep { name: "seroni`); named != len(sources) || named < 10 {
		t.Fatalf("%d framework packages, and %d with a commit", named, len(sources))
	}
	rev := sources[0][2]
	for _, m := range sources {
		if m[2] != rev {
			t.Errorf("%s is of %s, and %s of %s", m[1], m[2], sources[0][1], rev)
		}
	}
	locked := regexp.MustCompile(`(?s)url: "https://github\.com/logres-io/seroni\.git".*?commit: "([0-9a-f]+)"`).FindAllStringSubmatch(lock, -1)
	if len(locked) < len(sources) {
		t.Fatalf("package.lock has %d of the framework's packages", len(locked))
	}
	for _, m := range locked {
		if m[1] != rev {
			t.Errorf("package.lock names the commit %s, and package.blood %s: run make lock", m[1], rev)
		}
	}
}

// TestBloodTemplateCheck generates the Blood service with each answer set and runs its own make check,
// with PostgreSQL (Docker, or SERONI_TEST_DATABASE_URL). It needs blood on PATH. FW_TEMPLATE_CHECK says
// where the framework's packages come from:
//
//   - worktree (make -C go blood-template-check): the commit that is checked out here, so a change of a
//     package that breaks a new service fails here. What is not committed is not seen;
//   - release (make -C go blood-template-release-check): the commit that the template names, from GitHub.
func TestBloodTemplateCheck(t *testing.T) {
	mode := os.Getenv("FW_TEMPLATE_CHECK")
	if mode != "worktree" && mode != "release" {
		t.Skip("set FW_TEMPLATE_CHECK=worktree or release (make -C go blood-template-check) to generate and check the Blood service")
	}
	run := func(t *testing.T, dir string, args ...string) string {
		t.Helper()
		cmd := exec.CommandContext(t.Context(), args[0], args[1:]...) //nolint:gosec // the arguments are this test's own
		cmd.Dir = dir
		// A repository on this machine is for tests only, so Blood wants to be told.
		cmd.Env = append(os.Environ(), "BLOOD_PKG_ALLOW_LOCAL=1")
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("%s failed: %v\n%s", strings.Join(args, " "), err, out)
		}
		return string(out)
	}
	for _, a := range []Answers{plainBlood, twoWordsBlood, idCardsBlood} {
		t.Run(a.Aggregate, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "svc")
			if err := Generate(dir, a); err != nil {
				t.Fatal(err)
			}
			if mode == "worktree" {
				root := strings.TrimSpace(run(t, ".", "git", "rev-parse", "--show-toplevel"))
				rev := strings.TrimSpace(run(t, ".", "git", "rev-parse", "HEAD"))
				manifest := filepath.Join(dir, bloodManifest)
				raw, err := os.ReadFile(manifest)
				if err != nil {
					t.Fatal(err)
				}
				here := `Dep { name: "${1}", source: .Git { url: "file://` + filepath.ToSlash(root) + `", rev: "` + rev + `", path: "${3}" }`
				if err := os.WriteFile(manifest, bloodFrameworkSource.ReplaceAll(raw, []byte(here)), 0o644); err != nil {
					t.Fatal(err)
				}
				run(t, dir, "make", "lock")
			}
			t.Logf("%s", run(t, dir, "make", "check"))
			// The document that seroni sorted is the one that the service writes.
			before, err := os.ReadFile(filepath.Join(dir, openAPIPath))
			if err != nil {
				t.Fatal(err)
			}
			run(t, dir, "make", "openapi")
			// It starts with its own .env and the secrets that logres init writes beside it.
			secrets := "DATABASE_INSTANCES_MAIN_PASSWORD=p\nLOGRES_CLIENT_ID=c\nLOGRES_CLIENT_SECRET=s\nLOGRES_RECEIVERS_SIGNING_SECRET=w\n"
			if err := os.WriteFile(filepath.Join(dir, ".env.local"), []byte(secrets), 0o600); err != nil {
				t.Fatal(err)
			}
			if said := run(t, dir, "env", "APP_ENV=local", "./bin/"+a.App, "sync", "--dry-run"); !strings.Contains(said, a.App+":"+a.Subdomain+":"+a.Aggregate+":opened") {
				t.Errorf("sync --dry-run does not show the event types:\n%s", said)
			}
			after, err := os.ReadFile(filepath.Join(dir, openAPIPath))
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(before, after) {
				t.Errorf("%s: seroni new wrote another document than the service", openAPIPath)
			}
		})
	}
}
