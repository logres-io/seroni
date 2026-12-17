package fwcli

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"maps"
	"runtime/debug"
	"slices"
	"strings"
)

// Version is seroni's own version: the module version it was built at (go run ...@vX.Y.Z, go
// install), or "devel" when built from a checkout.
func Version() string {
	if info, ok := debug.ReadBuildInfo(); ok && info.Main.Version != "" && info.Main.Version != "(devel)" {
		return info.Main.Version
	}
	return "devel"
}

const usage = `seroni is the Seroni framework's tool.

  seroni new <directory> [--lang go|java|rust|ts] [--standalone] [--module <go module path>|--group <maven groupId>]
         --app <application code> --title "<display name>"
         --aggregate <singular> --plural <plural> [--subdomain <segment>] [--port <n>]
      Write a new Go (default), Java, Rust or TypeScript service into a new or empty directory.
      Pass --standalone to configure the service to run against PostgreSQL and any standard OIDC
      provider without requiring the Logres platform.
      For --lang go, --module is required.
      For --lang java, --group is optional (defaults to com.example.<app>).
      For --lang rust, --app names the Cargo package (and its snake_case crate).
      For --lang ts, --app names the package; the service runs on Bun (default) and on Node 24.

  seroni skills update [--dir <repository>]
      Replace the framework's skills (.agents/skills and .claude/skills, flowcatalyst-*) with
      this seroni's; other skills are left alone.

  seroni skills install [--dir <repository>]
      The same, for a repository that has none yet.

  seroni version
      This seroni's version and the framework modules its templates require.
`

// Main runs seroni with its arguments and returns the exit code.
func Main(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		_, _ = fmt.Fprint(stderr, usage)
		return 2
	}
	var err error
	switch args[0] {
	case "new":
		err = runNew(args[1:], stdout, stderr)
	case "skills":
		err = runSkills(args[1:], stdout, stderr)
	case "version":
		printVersion(stdout)
	case "help", "-h", "--help":
		_, _ = fmt.Fprint(stdout, usage)
	default:
		fmt.Fprintf(stderr, "seroni: unknown command %q\n\n%s", args[0], usage)
		return 2
	}
	var usageErr usageError
	switch {
	case errors.As(err, &usageErr):
		fmt.Fprintf(stderr, "seroni: %v\n", err)
		return 2
	case err != nil:
		fmt.Fprintf(stderr, "seroni: %v\n", err)
		return 1
	}
	return 0
}

type usageError struct{ error }

func printVersion(w io.Writer) {
	fmt.Fprintf(w, "seroni %s\n", Version())
	set := moduleSet()
	for _, m := range slices.Sorted(maps.Keys(set)) {
		fmt.Fprintf(w, "  %s %s\n", m, set[m])
	}
	javaSet := javaModuleSet()
	for _, m := range slices.Sorted(maps.Keys(javaSet)) {
		fmt.Fprintf(w, "  %s %s\n", m, javaSet[m])
	}
	rustSet := rustModuleSet()
	for _, m := range slices.Sorted(maps.Keys(rustSet)) {
		fmt.Fprintf(w, "  %s %s\n", m, rustSet[m])
	}
	tsSet := tsModuleSet()
	for _, m := range slices.Sorted(maps.Keys(tsSet)) {
		fmt.Fprintf(w, "  %s %s\n", m, tsSet[m])
	}
}

func runNew(args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("seroni new", flag.ContinueOnError)
	fs.SetOutput(stderr)
	var a Answers
	var phoneApp string
	fs.StringVar(&a.Lang, "lang", "", "the service language: go (default), java, rust or ts")
	fs.StringVar(&a.Module, "module", "", "the Go module path of the service (with --lang go)")
	fs.StringVar(&a.Group, "group", "", "the Maven groupId and Java package prefix (with --lang java; default: com.example.<app>)")
	fs.StringVar(&a.App, "app", "", "the application's code on the platform")
	fs.StringVar(&a.Title, "title", "", "the application's name as people read it")
	fs.StringVar(&a.Aggregate, "aggregate", "", "the aggregate's name, singular, in kebab case (work-order)")
	fs.StringVar(&a.Plural, "plural", "", "the aggregate's plural, in kebab case (work-orders)")
	fs.StringVar(&a.Subdomain, "subdomain", "", "the event types' second segment (default: the plural)")
	fs.IntVar(&a.Port, "port", DefaultPort, "the local HTTP port")
	fs.BoolVar(&a.Standalone, "standalone", false, "configure the service for standalone mode (PostgreSQL + standard OIDC, platform disabled)")
	fs.StringVar(&phoneApp, "phone-app", "", "not built yet")
	// the directory comes first; flags follow it
	if len(args) == 0 || strings.HasPrefix(args[0], "-") {
		return usageError{errors.New("seroni new <directory> [--lang go|java|rust|ts] ... : the directory comes first")}
	}
	dir := args[0]
	if err := fs.Parse(args[1:]); err != nil {
		return usageError{err}
	}
	if fs.NArg() > 0 {
		return usageError{fmt.Errorf("unexpected arguments %v", fs.Args())}
	}
	if phoneApp != "" {
		return errors.New("--phone-app: the React Native app type is not built yet; its prerequisites " +
			"(docs/contracts/application-template.md section 9.5) do not exist")
	}
	if a.Subdomain == "" {
		a.Subdomain = a.Plural
	}
	if a.isJava() && a.Group == "" && a.App != "" {
		a.Group = defaultJavaGroup(a.App)
	}
	if err := Generate(dir, a); err != nil {
		return err
	}
	printNext(stdout, dir, a)
	return nil
}

func runSkills(args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 || (args[0] != "update" && args[0] != "install") {
		return usageError{errors.New("seroni skills update | install [--dir <repository>]")}
	}
	fs := flag.NewFlagSet("seroni skills "+args[0], flag.ContinueOnError)
	fs.SetOutput(stderr)
	dir := fs.String("dir", ".", "the repository")
	if err := fs.Parse(args[1:]); err != nil {
		return usageError{err}
	}
	res, err := UpdateSkills(*dir, args[0] == "install")
	if err != nil {
		return err
	}
	fmt.Fprintf(stdout, "seroni %s: wrote %d skill files", Version(), len(res.Written))
	if len(res.Removed) > 0 {
		fmt.Fprintf(stdout, "; removed %s", strings.Join(res.Removed, ", "))
	}
	fmt.Fprintln(stdout, ". Commit them; never edit them.")
	return nil
}

// printNext says what to do after seroni new: the local loop, and what to ask the platform for.
func printNext(w io.Writer, dir string, a Answers) {
	db := strings.ReplaceAll(a.App, "-", "_")
	if a.Standalone {
		install := ""
		if a.isTS() {
			install = "  make install                   the packages; then commit bun.lock\n"
		}
		fmt.Fprintf(w, `Wrote %[1]s (standalone mode, application %[2]s).

Next, in %[1]s:
  git init && git add . && git commit -m "seroni new --standalone"   (seroni runs no git command)
%[4]s  make check                     what CI runs
  # Configure PostgreSQL (DATABASE_INSTANCES_MAIN_URL) and your OIDC provider (AUTH_ISSUER, AUTH_CLIENT_ID)
  # Wire the standalone outbox worker for durable timers, long-runs, workflows, and SMTP mail (docs/contracts/standalone.md)
  make run                       the service on http://localhost:%[3]d
`, dir, a.App, a.Port, install)
		return
	}
	if a.isJava() {
		fmt.Fprintf(w, `Wrote %[1]s (%[2]s:%[3]s, Java 25, application %[3]s).

Next, in %[1]s:
  git init && git add . && git commit -m "seroni new"   (seroni runs no git command)
  ./mvnw verify                  what CI runs: Error Prone, NullAway, tests, OpenAPI, checked SQL
  logres start                   a local platform on :8080, its PostgreSQL on :15432
  logres init --framework --code %[3]s --name "%[4]s" --app-url http://localhost:%[5]d
                                 the application, its service account, its login client and its
                                 database %[6]s; writes config/secrets.local.yaml (git-ignored)
  make run                       the service on http://localhost:%[5]d
  make sync                      the event types and roles, once the platform is up

On a platform environment, an anchor administrator creates:
  - %-44[7]s -> flowcatalyst.application
  - its service account                          -> flowcatalyst.client-id, flowcatalyst.client-secret,
                                                    flowcatalyst.receivers.signing-secret, .bearer-token
  - its login client, a public client with {public base URL}/auth/callback
                                                 -> auth.client-id (auth.issuer, auth.public-base-url)
  - the outbox relay pointed at the service's database
and every deploy runs '%[3]s sync'. README.md links the docs pages.
`, dir, a.Group, a.App, a.Title, a.Port, db, "the application "+a.App)
		return
	}
	if a.isRust() {
		fmt.Fprintf(w, `Wrote %[1]s (%[2]s, Rust 2024, application %[2]s).

Next, in %[1]s:
  git init && git add . && git commit -m "seroni new"   (seroni runs no git command)
  make check                     what CI runs: rustfmt, clippy (-D warnings), tests, OpenAPI
  logres start                   a local platform on :8080, its PostgreSQL on :15432
  logres init --framework --code %[2]s --name "%[3]s" --app-url http://localhost:%[4]d
                                 the application, its service account, its login client and its
                                 database %[5]s; writes config/secrets.local.yaml (git-ignored)
  make run                       the service on http://localhost:%[4]d
  make sync                      the event types and roles, once the platform is up

On a platform environment, an anchor administrator creates:
  - %-44[6]s -> flowcatalyst.application
  - its service account                          -> flowcatalyst.client-id, flowcatalyst.client-secret,
                                                    flowcatalyst.receivers.signing-secret, .bearer-token
  - its login client, a public client with {public base URL}/auth/callback
                                                 -> auth.client-id (auth.issuer, auth.public-base-url)
  - the outbox relay pointed at the service's database
and every deploy runs '%[2]s sync'. README.md links the docs pages.
`, dir, a.App, a.Title, a.Port, db, "the application "+a.App)
		return
	}
	if a.isTS() {
		fmt.Fprintf(w, `Wrote %[1]s (%[2]s, TypeScript, application %[2]s).

Next, in %[1]s:
  git init && git add . && git commit -m "seroni new"   (seroni runs no git command)
  make install                   the packages; then commit bun.lock
  make check                     what CI runs: types, framework rules, tests, SQL, OpenAPI
  logres start                   a local platform on :8080, its PostgreSQL on :15432
  logres init --framework --code %[2]s --name "%[3]s" --app-url http://localhost:%[4]d
                                 the application, its service account, its login client and its
                                 database %[5]s; writes config/secrets.local.yaml (git-ignored)
  make run                       the service on http://localhost:%[4]d
  make sync                      the event types and roles, once the platform is up

On a platform environment, an anchor administrator creates:
  - %-44[6]s -> flowcatalyst.application
  - its service account                          -> flowcatalyst.client-id, flowcatalyst.client-secret,
                                                    flowcatalyst.receivers.signing-secret, .bearer-token
  - its login client, a public client with {public base URL}/auth/callback
                                                 -> auth.client-id (auth.issuer, auth.public-base-url)
  - the outbox relay pointed at the service's database
you make a key for its cookies with 'make cookie-key' (-> auth.cookie-keys), and every deploy runs
'bun src/main.ts sync'. README.md links the docs pages.
`, dir, a.App, a.Title, a.Port, db, "the application "+a.App)
		return
	}
	fmt.Fprintf(w, `Wrote %[1]s (%[2]s, application %[3]s).

Next, in %[1]s:
  git init && git add . && git commit -m "seroni new"   (seroni runs no git command)
  make check                     what CI runs; needs sqlc 1.31.1 on PATH
  logres start                   a local platform on :8080, its PostgreSQL on :15432
  logres init --framework --code %[3]s --name "%[4]s" --app-url http://localhost:%[5]d
                                 the application, its service account, its login client and its
                                 database %[6]s; writes config/secrets.local.yaml (git-ignored)
  make run                       the service on http://localhost:%[5]d
  go run . sync                  the event types and roles, once the platform is up

On a platform environment, an anchor administrator creates:
  - %-44[7]s -> flowcatalyst.application
  - its service account                          -> flowcatalyst.client-id, flowcatalyst.client-secret,
                                                    flowcatalyst.receivers.signing-secret, .bearer-token
  - its login client, a public client with {public base URL}/auth/callback
                                                 -> auth.client-id (auth.issuer, auth.public-base-url)
  - the outbox relay pointed at the service's database
and every deploy runs '%[3]s sync'. README.md links the docs pages.
`, dir, a.Module, a.App, a.Title, a.Port, db, "the application "+a.App)
}
