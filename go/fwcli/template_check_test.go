package fwcli

import (
	"bufio"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// TestTheGeneratedServicePassesItsOwnCheck generates the service with each answer set and runs its
// own make check (contract section 11). It runs only when FW_TEMPLATE_CHECK says how to resolve the
// framework, because it builds the lint tools, needs sqlc on PATH and takes minutes:
//
//   - worktree (make -C go template-check): a generated go.work points the service at this
//     checkout's four modules, so a framework change that breaks a new service fails here;
//   - release (make -C go template-release-check): GOWORK=off, the released versions go.mod names,
//     from the module proxy, with the go.sum the template carries; what go run .../fw@vX.Y.Z new
//     writes is what this tested.
func TestTheGeneratedServicePassesItsOwnCheck(t *testing.T) {
	mode := os.Getenv("FW_TEMPLATE_CHECK")
	if mode != "worktree" && mode != "release" {
		t.Skip("set FW_TEMPLATE_CHECK=worktree or release (make -C go template-check) to generate and check the service")
	}
	goRoot, err := filepath.Abs("..")
	if err != nil {
		t.Fatal(err)
	}
	for _, a := range []Answers{plain, twoWords} {
		t.Run(a.Aggregate, func(t *testing.T) {
			// The real path: on macOS the temporary directory is under a symbolic link, and with
			// go.work the go command matches the working directory against the workspace's path.
			tmp, err := filepath.EvalSymlinks(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			dir := filepath.Join(tmp, "svc")
			if err := Generate(dir, a); err != nil {
				t.Fatal(err)
			}
			env := append(os.Environ(), "GOFLAGS=")
			switch mode {
			case "worktree":
				work := "go " + goDirective(t, filepath.Join(goRoot, "go.mod")) + "\n\nuse (\n\t.\n"
				for _, m := range []string{"", "ui", "ui/fwui", "logres"} {
					work += "\t" + filepath.Join(goRoot, m) + "\n"
				}
				work += ")\n"
				if replaces := worktreeReplaces(t, filepath.Join(dir, "go.mod"), goRoot); replaces != "" {
					work += "\nreplace (\n" + replaces + ")\n"
				}
				if err := os.WriteFile(filepath.Join(dir, "go.work"), []byte(work), 0o644); err != nil {
					t.Fatal(err)
				}
				env = append(env, "GOWORK="+filepath.Join(dir, "go.work"))
			case "release":
				env = append(env, "GOWORK=off")
			}
			cmd := exec.CommandContext(t.Context(), "make", "check")
			cmd.Dir, cmd.Env = dir, env
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("make check in the service generated for %s failed: %v\n%s", a.Aggregate, err, out)
			}
			t.Logf("make check passed for %s (%s)", a.Aggregate, mode)
		})
	}
}

// TestTheGeneratedJavaServicePassesMavenVerify generates Java services with each answer set and
// runs ./mvnw -B verify (Java 25, Error Prone, NullAway, all five framework-errorprone checkers,
// embedded PostgreSQL JUnit tests, OpenAPI drift check, and framework-sql-maven-plugin:check).
// In worktree mode it swaps the parent version for 0.1.0-SNAPSHOT (installed locally via
// ./mvnw -q install -DskipTests).
func TestTheGeneratedJavaServicePassesMavenVerify(t *testing.T) {
	mode := os.Getenv("FW_TEMPLATE_CHECK")
	if mode != "worktree" && mode != "release" {
		t.Skip("set FW_TEMPLATE_CHECK=worktree or release to generate and verify the Java service")
	}
	idCardsJava := Answers{
		Lang: LangJava, Group: "com.acme.cards", App: "id-cards", Title: "ID Cards",
		Aggregate: "id-card", Plural: "id-cards", Subdomain: "cards", Port: 9000,
	}
	for _, a := range []Answers{plainJava, twoWordsJava, idCardsJava} {
		t.Run(a.Aggregate, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "svc")
			if err := Generate(dir, a); err != nil {
				t.Fatal(err)
			}
			if mode == "worktree" {
				pomPath := filepath.Join(dir, "pom.xml")
				raw, err := os.ReadFile(pomPath)
				if err != nil {
					t.Fatal(err)
				}
				parent := regexp.MustCompile(`(?s)(<parent>.*?<version>)[^<]+(</version>)`)
				if !parent.Match(raw) {
					t.Fatal("the generated pom.xml names no parent version to replace")
				}
				updated := parent.ReplaceAllString(string(raw), "${1}0.1.0-SNAPSHOT${2}")
				if err := os.WriteFile(pomPath, []byte(updated), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			cmd := exec.CommandContext(t.Context(), "./mvnw", "-B", "verify")
			cmd.Dir = dir
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("./mvnw -B verify failed for %s: %v\n%s", a.Aggregate, err, out)
			}
			// .env.example is what the service's own config-schema --env writes.
			cp := exec.CommandContext(t.Context(), "./mvnw", "-B", "-q", "compile", "dependency:build-classpath", "-Dmdep.outputFile=target/classpath.txt")
			cp.Dir = dir
			if out, err := cp.CombinedOutput(); err != nil {
				t.Fatalf("building the classpath failed for %s: %v\n%s", a.Aggregate, err, out)
			}
			classpath, err := os.ReadFile(filepath.Join(dir, "target", "classpath.txt"))
			if err != nil {
				t.Fatal(err)
			}
			cmd = exec.CommandContext(t.Context(), "java", "-cp", "target/classes:"+string(classpath), a.Group+".Application", "config-schema", "--env")
			cmd.Dir = dir
			written, err := cmd.Output()
			if err != nil {
				t.Fatalf("config-schema --env failed for %s: %v", a.Aggregate, err)
			}
			held, err := os.ReadFile(filepath.Join(dir, ".env.example"))
			if err != nil {
				t.Fatal(err)
			}
			if string(held) != string(written) {
				t.Fatalf(".env.example differs from config-schema --env for %s; regenerate it: make env-example", a.Aggregate)
			}
			t.Logf("./mvnw -B verify passed for %s (%s)", a.Aggregate, mode)
		})
	}
}

// worktreeReplaces emits version-pinned replace lines for each local Seroni module required by the
// generated go.mod, so workspace builds never fetch an untagged version from the module proxy.
func worktreeReplaces(t *testing.T, modPath, goRoot string) string {
	t.Helper()
	locals := map[string]string{
		"seroni.logres.io/go":         goRoot,
		"seroni.logres.io/go/ui":      filepath.Join(goRoot, "ui"),
		"seroni.logres.io/go/ui/fwui": filepath.Join(goRoot, "ui/fwui"),
		"seroni.logres.io/go/logres":  filepath.Join(goRoot, "logres"),
	}
	f, err := os.Open(modPath)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = f.Close() }()
	var out strings.Builder
	s := bufio.NewScanner(f)
	for s.Scan() {
		fields := strings.Fields(s.Text())
		if len(fields) >= 2 {
			if dir, ok := locals[fields[0]]; ok {
				out.WriteString("\t" + fields[0] + " " + fields[1] + " => " + dir + "\n")
			}
		}
	}
	return out.String()
}

// goDirective is the go line of a go.mod.
func goDirective(t *testing.T, path string) string {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = f.Close() }()
	s := bufio.NewScanner(f)
	for s.Scan() {
		if v, ok := strings.CutPrefix(s.Text(), "go "); ok {
			return strings.TrimSpace(v)
		}
	}
	t.Fatalf("%s has no go line", path)
	return ""
}

var rustGitDep = regexp.MustCompile(`(seroni-[a-z-]+)\s*=\s*\{\s*git\s*=\s*"https://github\.com/logres-io/seroni"(.*?)\s*\}`)

// rustGitPin is a git dependency's pin (tag, rev or branch), which a rewritten dependency drops: a
// path dependency has none, and the git check names its own commit.
var rustGitPin = regexp.MustCompile(`,\s*(?:tag|rev|branch)\s*=\s*"[^"]*"`)

// TestRustTemplateCheck generates the Rust service with each answer set and runs its own checks:
// CLAUDE.md is AGENTS.md, format, clippy with warnings refused, and the tests, the ones that need
// PostgreSQL included (Docker, or FW_TEST_DATABASE_URL). FW_TEMPLATE_CHECK says where the fw-*
// crates come from (Rust build contract section 7.4):
//
//   - worktree (make -C go rust-template-check): path dependencies on this checkout's rust/crates,
//     so a framework change that breaks a new service fails here;
//   - git (make -C go rust-template-git-check REV=<commit>): git dependencies on this repository at
//     FW_RUST_GIT_REV, from FW_RUST_GIT_URL or, without it, this checkout as a file:// URL. It is
//     the release check: the crates are consumed as a service consumes them, before the tag exists;
//   - release (make -C go rust-template-release-check): the template as it is written, against the
//     tag its Cargo.toml names; what seroni new --lang rust writes is what this tested.
//
// The dependencies are resolved fresh in every mode: the generated service has no lock file.
func TestRustTemplateCheck(t *testing.T) {
	mode := os.Getenv("FW_TEMPLATE_CHECK")
	if mode != "worktree" && mode != "git" && mode != "release" {
		t.Skip("set FW_TEMPLATE_CHECK=worktree, git or release (make -C go rust-template-check) to generate and check the Rust service")
	}
	repoRoot, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	cratesDir := filepath.Join(repoRoot, "rust", "crates")
	gitURL, gitRev := os.Getenv("FW_RUST_GIT_URL"), os.Getenv("FW_RUST_GIT_REV")
	if mode == "git" {
		if gitRev == "" {
			t.Fatal("FW_TEMPLATE_CHECK=git needs FW_RUST_GIT_REV, the commit to build against")
		}
		if gitURL == "" {
			gitURL = "file://" + filepath.ToSlash(repoRoot)
		}
	}
	// rewrite replaces where each fw-* dependency comes from and keeps the rest of its line (the
	// features), without the pin the template carries.
	rewrite := func(raw string, source func(crate string) string) string {
		return rustGitDep.ReplaceAllStringFunc(raw, func(match string) string {
			parts := rustGitDep.FindStringSubmatch(match)
			return parts[1] + ` = { ` + source(parts[1]) + rustGitPin.ReplaceAllString(parts[2], "") + ` }`
		})
	}
	targetDir := filepath.Join(t.TempDir(), "cargo-target")
	for _, a := range []Answers{plainRust, twoWordsRust, idCardsRust} {
		t.Run(a.Aggregate, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "svc")
			if err := Generate(dir, a); err != nil {
				t.Fatal(err)
			}
			if mode != "release" {
				cargoPath := filepath.Join(dir, "Cargo.toml")
				raw, err := os.ReadFile(cargoPath)
				if err != nil {
					t.Fatal(err)
				}
				updated := rewrite(string(raw), func(crate string) string {
					if mode == "git" {
						return `git = "` + gitURL + `", rev = "` + gitRev + `"`
					}
					return `path = "` + filepath.ToSlash(filepath.Join(cratesDir, crate)) + `"`
				})
				if updated == string(raw) {
					t.Fatalf("no seroni-* git dependency was found in %s to rewrite", cargoPath)
				}
				if err := os.WriteFile(cargoPath, []byte(updated), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			env := append(os.Environ(), "CARGO_TARGET_DIR="+targetDir)
			for _, args := range [][]string{
				{"cmp", "AGENTS.md", "CLAUDE.md"},
				{"cargo", "fmt", "--all", "--check"},
				{"cargo", "clippy", "--all-targets", "--", "-D", "warnings"},
				{"cargo", "test", "--", "--include-ignored"},
			} {
				cmd := exec.CommandContext(t.Context(), args[0], args[1:]...)
				cmd.Dir, cmd.Env = dir, env
				out, err := cmd.CombinedOutput()
				if err != nil {
					t.Fatalf("%s failed for %s: %v\n%s", strings.Join(args, " "), a.Aggregate, err, out)
				}
			}
			// .env.example is what the service's own config-schema --env writes.
			cmd := exec.CommandContext(t.Context(), "cargo", "run", "--quiet", "--", "config-schema", "--env")
			cmd.Dir, cmd.Env = dir, env
			written, err := cmd.Output()
			if err != nil {
				t.Fatalf("config-schema --env failed for %s: %v", a.Aggregate, err)
			}
			held, err := os.ReadFile(filepath.Join(dir, ".env.example"))
			if err != nil {
				t.Fatal(err)
			}
			if string(held) != string(written) {
				t.Fatalf(".env.example differs from config-schema --env for %s; regenerate it:\ncargo run -q -- config-schema --env > .env.example", a.Aggregate)
			}
			t.Logf("rust template check passed for %s (%s)", a.Aggregate, mode)
		})
	}
}

// tsRelease is a framework package in the TypeScript template's package.json.
var tsRelease = regexp.MustCompile(`https://github\.com/logres-io/seroni/releases/download/ts-v[^/"]+/seroni-([a-z0-9-]+?)-\d[^/"]*\.tgz`)

// TestTSTemplateCheck generates the TypeScript service with each answer set, installs it and runs its
// own make check on Bun, then its type check and tests on Node (contract section 11), with PostgreSQL
// (Docker, or FW_TEST_DATABASE_URL). FW_TEMPLATE_CHECK says where the @seroni/* packages come from:
//
//   - worktree (make -C go ts-template-check): tarballs of this checkout's ts/packages, packed by
//     scripts/pack-ts.sh as a release packs them, so a framework change that breaks a new service
//     fails here. It is the release check too (scripts/release-ts.sh);
//   - release (make -C go ts-template-release-check): the template as it is written, with the release
//     its package.json names; what seroni new --lang ts writes is what this tested.
//
// It needs bun and node on PATH and, for the third-party packages bun has not cached, the registry.
// The dependencies are resolved fresh in both modes: the generated service has no lock file.
func TestTSTemplateCheck(t *testing.T) {
	mode := os.Getenv("FW_TEMPLATE_CHECK")
	if mode != "worktree" && mode != "release" {
		t.Skip("set FW_TEMPLATE_CHECK=worktree or release (make -C go ts-template-check) to generate and check the TypeScript service")
	}
	run := func(t *testing.T, dir string, args ...string) {
		t.Helper()
		cmd := exec.CommandContext(t.Context(), args[0], args[1:]...) //nolint:gosec // the arguments are this test's own
		cmd.Dir = dir
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("%s failed: %v\n%s", strings.Join(args, " "), err, out)
		}
		t.Logf("%s: passed\n%s", strings.Join(args, " "), out)
	}
	const version = "0.0.0-worktree"
	var tarballs string
	if mode == "worktree" {
		script, err := filepath.Abs(filepath.Join("..", "..", "scripts", "pack-ts.sh"))
		if err != nil {
			t.Fatal(err)
		}
		tarballs = t.TempDir()
		run(t, ".", script, "--out", tarballs, "--base", "file://"+filepath.ToSlash(tarballs), "--version", version)
	}
	for _, a := range []Answers{plainTS, twoWordsTS, idCardsTS} {
		t.Run(a.Aggregate, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "svc")
			if err := Generate(dir, a); err != nil {
				t.Fatal(err)
			}
			if mode == "worktree" {
				manifest := filepath.Join(dir, "package.json")
				raw, err := os.ReadFile(manifest)
				if err != nil {
					t.Fatal(err)
				}
				local := "file://" + filepath.ToSlash(tarballs) + "/seroni-${1}-" + version + ".tgz"
				updated := tsRelease.ReplaceAllString(string(raw), local)
				if updated == string(raw) || strings.Contains(updated, "releases/download") {
					t.Fatalf("%s: not every @seroni/* dependency was pointed at %s", manifest, tarballs)
				}
				if err := os.WriteFile(manifest, []byte(updated), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			run(t, dir, "make", "install")
			run(t, dir, "make", "check")
			run(t, dir, "make", "lint", "test", "RUNTIME=node")
		})
	}
}
