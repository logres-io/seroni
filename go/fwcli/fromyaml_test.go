package fwcli

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeYAML(t *testing.T, dir, name, text string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestFromYAMLConvertsTheFiles(t *testing.T) {
	dir := t.TempDir()
	writeYAML(t, dir, "application.yaml", `
database:
  default: main
  instances:
    main: { url: "jdbc:postgresql://localhost/app", username: app, pool: { max: 10 } }
    reporting: { url: "jdbc:postgresql://localhost/rep" }
http:
  port: 8081
logres:
  base-url: http://localhost:8080
  allowed: [a, b]
  note: "two words # not a comment"
`)
	writeYAML(t, dir, "application-local.yaml", "http:\n  port: 9000\n")
	writeYAML(t, dir, "application-prod.yaml", "http:\n  port: 80\nlogres:\n  enabled: true\n")
	writeYAML(t, dir, "secrets.local.yaml", "database:\n  instances:\n    main:\n      password: hunter2\n")
	var out bytes.Buffer
	if err := fromYAML(dir, &out); err != nil {
		t.Fatal(err)
	}
	env, _ := os.ReadFile(filepath.Join(dir, ".env"))
	for _, want := range []string{
		"DATABASE_INSTANCES_MAIN_URL=jdbc:postgresql://localhost/app\n",
		"DATABASE_INSTANCES_MAIN_POOL_MAX=10\n",
		"DATABASE_INSTANCES_REPORTING_URL=",
		"HTTP_PORT=9000\n",
		"LOGRES_ALLOWED=a,b\n",
		`LOGRES_NOTE="two words # not a comment"` + "\n",
	} {
		if !strings.Contains(string(env), want) {
			t.Errorf(".env lacks %q:\n%s", want, env)
		}
	}
	if strings.Contains(string(env), "DATABASE_DEFAULT") || strings.Contains(string(env), "hunter2") {
		t.Errorf(".env holds a default or a secret:\n%s", env)
	}
	local, _ := os.ReadFile(filepath.Join(dir, ".env.local"))
	if !strings.Contains(string(local), "DATABASE_INSTANCES_MAIN_PASSWORD=hunter2\n") {
		t.Errorf(".env.local:\n%s", local)
	}
	for _, want := range []string{
		`"prod"`, "HTTP_PORT=80", "LOGRES_ENABLED=true",
		`database.Declare(app, database.Instances("main", "reporting"))`, "database.default is not converted",
	} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("output lacks %q:\n%s", want, out.String())
		}
	}
}

func TestFromYAMLNamesNoInstancesWhenOnlyMain(t *testing.T) {
	dir := t.TempDir()
	writeYAML(t, dir, "application.yaml", "database:\n  instances:\n    main: { url: x }\n")
	var out bytes.Buffer
	if err := fromYAML(dir, &out); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out.String(), "declare the") {
		t.Errorf("only main needs no declaration:\n%s", out.String())
	}
}

func TestFromYAMLReadsTheConfigDirectoryAndWritesBesideIt(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "config"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeYAML(t, filepath.Join(dir, "config"), "application.yaml", "http:\n  port: 8081\n")
	if err := fromYAML(dir, &bytes.Buffer{}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, ".env")); err != nil {
		t.Fatal(err)
	}
}

func TestFromYAMLNeverOverwrites(t *testing.T) {
	dir := t.TempDir()
	writeYAML(t, dir, "application.yaml", "http:\n  port: 8081\n")
	writeYAML(t, dir, ".env", "KEEP=1\n")
	err := fromYAML(dir, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), ".env exists") {
		t.Fatalf("err = %v", err)
	}
	got, _ := os.ReadFile(filepath.Join(dir, ".env"))
	if string(got) != "KEEP=1\n" {
		t.Errorf(".env changed: %s", got)
	}
}

func TestFromYAMLWithNoFilesFails(t *testing.T) {
	if err := fromYAML(t.TempDir(), &bytes.Buffer{}); err == nil {
		t.Fatal("no files, no error")
	}
}

func TestConfigCommandUsage(t *testing.T) {
	var out, errb bytes.Buffer
	if code := Main([]string{"config"}, &out, &errb); code != 2 {
		t.Errorf("code %d: %s", code, errb.String())
	}
}
