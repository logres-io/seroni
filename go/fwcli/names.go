package fwcli

import (
	"cmp"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
)

// Supported service languages for seroni new --lang.
const (
	LangGo    = "go"
	LangJava  = "java"
	LangRust  = "rust"
	LangTS    = "ts"
	LangBlood = "blood"
)

// Answers are what seroni new is asked (contract section 4.1). Every one is a flag.
type Answers struct {
	// Lang is the service language: "go" (or empty, the default), "java", "rust", "ts" or "blood".
	Lang string `json:"lang,omitempty"`
	// Module is the Go module path of the new service (Go only).
	Module string `json:"module,omitempty"`
	// Group is the Maven groupId and base Java package (Java only).
	Group string `json:"group,omitempty"`
	// App is the application's code on the platform ([a-z][a-z0-9-]*).
	App string `json:"app"`
	// Title is the application's name as people read it.
	Title string `json:"title"`
	// Aggregate and Plural name the aggregate, in kebab case (work-order, work-orders).
	Aggregate string `json:"aggregate"`
	Plural    string `json:"plural"`
	// Subdomain is the event types' second segment; the plural when not given.
	Subdomain string `json:"subdomain"`
	// Port is the local HTTP port.
	Port int `json:"port"`
}

func (a Answers) isJava() bool  { return a.Lang == LangJava }
func (a Answers) isRust() bool  { return a.Lang == LangRust }
func (a Answers) isTS() bool    { return a.Lang == LangTS }
func (a Answers) isBlood() bool { return a.Lang == LangBlood }

func defaultJavaGroup(app string) string {
	return "com.example." + strings.ReplaceAll(app, "-", "")
}

// DefaultPort is the local HTTP port when --port is not given.
const DefaultPort = 8092

// The templates' literal tokens: each template is this service, and fw replaces these values.
var sample = Answers{
	Module:    "example.com/sample/service",
	App:       "sample-app",
	Title:     "Sample Title",
	Aggregate: "sample-item",
	Plural:    "sample-items",
	Subdomain: "sample-domain",
	Port:      18091,
}

var sampleJava = Answers{
	Lang:      LangJava,
	Group:     "com.example.samplegroup",
	App:       "sample-app",
	Title:     "Sample Title",
	Aggregate: "sample-item",
	Plural:    "sample-items",
	Subdomain: "sample-domain",
	Port:      18091,
}

var sampleRust = Answers{
	Lang:      LangRust,
	App:       "sample-app",
	Title:     "Sample Title",
	Aggregate: "sample-item",
	Plural:    "sample-items",
	Subdomain: "sample-domain",
	Port:      18091,
}

var sampleTS = Answers{
	Lang:      LangTS,
	App:       "sample-app",
	Title:     "Sample Title",
	Aggregate: "sample-item",
	Plural:    "sample-items",
	Subdomain: "sample-domain",
	Port:      18091,
}

var sampleBlood = Answers{
	Lang:      LangBlood,
	App:       "sample-app",
	Title:     "Sample Title",
	Aggregate: "sample-item",
	Plural:    "sample-items",
	Subdomain: "sample-domain",
	Port:      18091,
}

var (
	// appCode is fw.ParseApplicationCode's rule, at most 63 bytes (the database name).
	appCode = regexp.MustCompile(`^[a-z][a-z0-9-]{0,62}$`)
	// segment is an event-type segment with no empty word: a name split at its hyphens.
	segment = regexp.MustCompile(`^[a-z][a-z0-9]*(-[a-z0-9]+)*$`)
	// moduleElem is one element of a module path.
	moduleElem = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._~-]*$`)
	// javaPkgElem is one dot-separated segment of a Java package / Maven groupId.
	javaPkgElem = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)
)

// javaKeywords are reserved words that may not appear as a Java package segment or identifier.
var javaKeywords = []string{
	"abstract", "assert", "boolean", "break", "byte", "case", "catch", "char", "class", "const",
	"continue", "default", "do", "double", "else", "enum", "extends", "false", "final", "finally",
	"float", "for", "goto", "if", "implements", "import", "instanceof", "int", "interface", "long",
	"native", "new", "null", "package", "private", "protected", "public", "return", "short",
	"static", "strictfp", "super", "switch", "synchronized", "this", "throw", "throws", "transient",
	"true", "try", "void", "volatile", "while", "_",
}

// rustKeywords are Rust 2024 strict and reserved keywords that may not be used as bare crate or
// module identifiers.
var rustKeywords = []string{
	"as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum", "extern",
	"false", "fn", "for", "gen", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut",
	"pub", "ref", "return", "self", "Self", "static", "struct", "super", "trait", "true", "type",
	"unsafe", "use", "where", "while", "abstract", "become", "box", "do", "final", "macro",
	"override", "priv", "try", "typeof", "unsized", "virtual", "yield", "_",
}

// rustReservedModules are module names already used by the Rust service template.
var rustReservedModules = []string{
	"app", "lib", "main", "tests", "service",
}

// maxName bounds an aggregate's name: its plural with "-review" must stay a dispatch endpoint
// name (64 bytes), and its snake form with an index suffix a PostgreSQL identifier (63 bytes).
const maxName = 40

// reservedPackages are names the aggregate's package may not take: Go's keywords and predeclared
// names, the packages the template imports, and the service's other directories.
var reservedPackages = []string{
	// keywords and predeclared identifiers
	"break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough", "for",
	"func", "go", "goto", "if", "import", "interface", "map", "package", "range", "return", "select",
	"struct", "switch", "type", "var", "any", "bool", "byte", "comparable", "complex64", "complex128",
	"error", "false", "float32", "float64", "int", "int8", "int16", "int32", "int64", "iota", "nil",
	"rune", "string", "true", "uint", "uint8", "uint16", "uint32", "uint64", "uintptr", "append", "cap",
	"clear", "close", "complex", "copy", "delete", "imag", "len", "make", "max", "min", "new", "panic",
	"print", "println", "real", "recover",
	// packages the template's files import, in the service and in its tests
	"admin", "adminui", "auth", "authdb", "bytes", "context", "database", "dblock", "dbq", "ds", "embed",
	"errors", "event", "filepath", "flowcatalyst", "fmt", "fs", "fw", "fwtest", "fwui", "fakeplatform",
	"http", "httpfw", "i18n", "id", "io", "json", "kit", "locks", "logres", "look", "maps", "os", "pgx",
	"platformadmin", "slices", "sqlfw", "strings", "templ", "testing", "time", "uii18n", "url",
	"usecase", "usecasetest", "utf8", "validate", "views", "signal", "syscall",
	// the service's other directories and packages
	"app", "main", "internal", "tools", "sql", "config", "web", "bin", "test", "lint", "fwsql",
}

// Forms are an answer set's names in every form the template uses.
type forms struct {
	answers Answers
	appSnake,
	aggKebab, aggPascal, aggCamel, aggSnake, aggUpper, aggJoined, aggWords, aggSentence,
	plKebab, plPascal, plCamel, plSnake, plUpper, plJoined, plWords, plSentence string
}

func formsOf(a Answers) forms {
	f := forms{answers: a, appSnake: strings.ReplaceAll(a.App, "-", "_")}
	f.aggKebab, f.aggPascal, f.aggCamel, f.aggSnake, f.aggJoined, f.aggWords, f.aggSentence = nameForms(a.Aggregate)
	f.aggUpper = strings.ToUpper(f.aggSnake)
	f.plKebab, f.plPascal, f.plCamel, f.plSnake, f.plJoined, f.plWords, f.plSentence = nameForms(a.Plural)
	f.plUpper = strings.ToUpper(f.plSnake)
	return f
}

// nameForms derives a kebab name's forms: work-order gives work-order, WorkOrder, workOrder,
// work_order, workorder, "work order" and "Work order". A word "id" is ID in Go names, as sqlc and Go
// write it.
func nameForms(kebab string) (k, pascal, camel, snake, joined, words, sentence string) {
	parts := strings.Split(kebab, "-")
	var p strings.Builder
	for _, w := range parts {
		if w == "id" {
			p.WriteString("ID")
			continue
		}
		p.WriteString(strings.ToUpper(w[:1]) + w[1:])
	}
	pascal = p.String()
	if parts[0] == "id" {
		camel = "id" + pascal[2:]
	} else {
		camel = parts[0] + pascal[len(parts[0]):]
	}
	words = strings.Join(parts, " ")
	sentence = strings.ToUpper(words[:1]) + words[1:]
	return kebab, pascal, camel, strings.Join(parts, "_"), strings.Join(parts, ""), words, sentence
}

// literal is one literal of the template and what it becomes.
type literal struct {
	name, from, to string
}

// tokens pairs the template's literals with the answers' forms, longest literal first, so that
// one pass replaces "sample-items" before it could see "sample-item".
func tokens(a Answers) []literal {
	base := sample
	switch {
	case a.isJava():
		base = sampleJava
	case a.isRust():
		base = sampleRust
	case a.isTS():
		base = sampleTS
	case a.isBlood():
		base = sampleBlood
	}
	s, t := formsOf(base), formsOf(a)
	out := []literal{
		{"title", s.answers.Title, t.answers.Title},
		{"subdomain", s.answers.Subdomain, t.answers.Subdomain},
		{"app", s.answers.App, t.answers.App},
		{"app_snake", s.appSnake, t.appSnake},
		{"port", strconv.Itoa(s.answers.Port), strconv.Itoa(t.answers.Port)},
		{"aggregate", s.aggKebab, t.aggKebab},
		{"Aggregate", s.aggPascal, t.aggPascal},
		{"aggregateCamel", s.aggCamel, t.aggCamel},
		{"aggregate_snake", s.aggSnake, t.aggSnake},
		{"AGGREGATE_UPPER", s.aggUpper, t.aggUpper},
		{"aggregatejoined", s.aggJoined, t.aggJoined},
		{"aggregate words", s.aggWords, t.aggWords},
		{"Aggregate words", s.aggSentence, t.aggSentence},
		{"plural", s.plKebab, t.plKebab},
		{"Plural", s.plPascal, t.plPascal},
		{"pluralCamel", s.plCamel, t.plCamel},
		{"plural_snake", s.plSnake, t.plSnake},
		{"pluraljoined", s.plJoined, t.plJoined},
		{"plural words", s.plWords, t.plWords},
		{"Plural words", s.plSentence, t.plSentence},
	}
	switch {
	case a.isJava():
		out = append(out,
			literal{"group", s.answers.Group, t.answers.Group},
			literal{"group_path", strings.ReplaceAll(s.answers.Group, ".", "/"), strings.ReplaceAll(t.answers.Group, ".", "/")},
			literal{"PLURAL_UPPER", s.plUpper, t.plUpper},
		)
	case a.isRust(), a.isTS(), a.isBlood():
		out = append(out, literal{"PLURAL_UPPER", s.plUpper, t.plUpper})
	default:
		out = append(out, literal{"module", s.answers.Module, t.answers.Module})
	}
	slices.SortStableFunc(out, func(x, y literal) int { return cmp.Compare(len(y.from), len(x.from)) })
	return out
}

// replacer replaces every literal in one pass.
func replacer(a Answers) *strings.Replacer {
	var pairs []string
	for _, t := range tokens(a) {
		pairs = append(pairs, t.from, t.to)
	}
	return strings.NewReplacer(pairs...)
}

// Check reports every problem with the answers at once. templateNames are the top-level names the
// template declares that are not tokens: the aggregate's names may not be one of them.
func (a Answers) Check(templateNames []string) error {
	var problems []string
	bad := func(format string, args ...any) { problems = append(problems, fmt.Sprintf(format, args...)) }

	switch a.Lang {
	case "", LangGo:
		if a.Group != "" {
			bad("--group is only used with --lang java")
		}
		if err := checkModule(a.Module); err != nil {
			bad("--module: %v", err)
		}
	case LangJava:
		if a.Module != "" {
			bad("--module is only used with --lang go (use --group for Java Maven groupId)")
		}
		if err := checkGroup(a.Group); err != nil {
			bad("--group: %v", err)
		}
	case LangRust, LangTS, LangBlood:
		if a.Module != "" {
			bad("--module is only used with --lang go")
		}
		if a.Group != "" {
			bad("--group is only used with --lang java")
		}
	default:
		bad("--lang %q: must be go, java, rust, ts or blood", a.Lang)
	}
	switch {
	case !appCode.MatchString(a.App):
		bad("--app %q: an application code is [a-z][a-z0-9-]*, at most 63 characters", a.App)
	case slices.Contains([]string{"flowcatalyst", "logres", "postgres", "template0", "template1"}, strings.ReplaceAll(a.App, "-", "_")) ||
		strings.HasPrefix(a.App, "pg-"):
		bad("--app %q: the database logres makes is named after it, and that name belongs to PostgreSQL or the platform", a.App)
	}
	if err := checkTitle(a.Title); err != nil {
		bad("--title: %v", err)
	}
	for _, n := range []struct{ flag, value string }{{"--aggregate", a.Aggregate}, {"--plural", a.Plural}, {"--subdomain", a.Subdomain}} {
		if !segment.MatchString(n.value) || len(n.value) > maxName {
			bad("%s %q: words of [a-z0-9] joined by single hyphens, starting with a letter, at most %d characters", n.flag, n.value, maxName)
		}
	}
	if len(problems) == 0 {
		problems = append(problems, a.checkNames(templateNames)...)
	}
	switch {
	case a.Port == 8080 || a.Port == 15432:
		bad("--port %d belongs to a running logres (8080 the platform, 15432 its PostgreSQL)", a.Port)
	case a.Port < 1024 || a.Port > 65535:
		bad("--port %d: use a port from 1024 to 65535", a.Port)
	}
	if len(problems) > 0 {
		return errors.New(strings.Join(problems, "\n"))
	}
	return nil
}

// checkNames refuses an aggregate whose derived names collide with what the template has already.
func (a Answers) checkNames(templateNames []string) []string {
	var problems []string
	f := formsOf(a)
	if f.aggKebab == f.plKebab || f.aggJoined == f.plJoined {
		problems = append(problems, fmt.Sprintf("--plural %q must differ from --aggregate %q", a.Plural, a.Aggregate))
	}
	switch {
	case a.isJava():
		if slices.Contains(javaKeywords, f.aggJoined) {
			problems = append(problems, fmt.Sprintf("--aggregate %q: %s is a Java keyword", a.Aggregate, f.aggJoined))
		}
	case a.isRust():
		if slices.Contains(rustKeywords, f.appSnake) {
			problems = append(problems, fmt.Sprintf("--app %q: %s is a Rust keyword", a.App, f.appSnake))
		}
		if slices.Contains(rustKeywords, f.aggSnake) {
			problems = append(problems, fmt.Sprintf("--aggregate %q: %s is a Rust keyword", a.Aggregate, f.aggSnake))
		}
		if slices.Contains(rustKeywords, f.plSnake) || slices.Contains(rustReservedModules, f.plSnake) {
			problems = append(problems, fmt.Sprintf("--plural %q: %s is a Rust keyword or reserved module name", a.Plural, f.plSnake))
		}
	case a.isTS():
		problems = append(problems, a.checkTSNames()...)
	case a.isBlood():
		problems = append(problems, a.checkBloodNames()...)
	default:
		if slices.Contains(reservedPackages, f.aggJoined) {
			problems = append(problems, fmt.Sprintf("--aggregate %q: its package would be named %s, which the service already uses", a.Aggregate, f.aggJoined))
		}
	}
	for _, name := range []string{f.aggPascal, f.plPascal} {
		if slices.Contains(templateNames, name) {
			problems = append(problems, fmt.Sprintf("--aggregate %q, --plural %q: the name %s is taken by the template's own code", a.Aggregate, a.Plural, name))
		}
	}
	if strings.HasPrefix(f.plSnake, "fw_") || f.plSnake == "outbox_messages" {
		problems = append(problems, fmt.Sprintf("--plural %q: the table %s would be the framework's", a.Plural, f.plSnake))
	}
	return problems
}

func checkGroup(group string) error {
	if group == "" {
		return errors.New("a Maven groupId / Java package prefix (e.g. com.example.orders) is required")
	}
	if group == "io.logres.seroni" || strings.HasPrefix(group, "io.logres.seroni.") ||
		group == "io.flowcatalyst.framework" || strings.HasPrefix(group, "io.flowcatalyst.framework.") {
		return errors.New("the service's groupId may not be inside io.logres.seroni")
	}
	elems := strings.Split(group, ".")
	if len(elems) < 2 {
		return fmt.Errorf("%q: use at least two dot-separated lowercase segments (com.example.orders)", group)
	}
	for _, e := range elems {
		if !javaPkgElem.MatchString(e) {
			return fmt.Errorf("%q: segment %q must match [a-z][a-z0-9_]* (a valid Java package segment)", group, e)
		}
		if slices.Contains(javaKeywords, e) {
			return fmt.Errorf("%q: segment %q is a Java keyword", group, e)
		}
	}
	return nil
}

func checkModule(path string) error {
	if path == "" {
		return errors.New("the Go module path of the service is required")
	}
	if strings.HasPrefix(path, "seroni.logres.io/") || strings.HasPrefix(path, "github.com/flowcatalyst/framework/") {
		return errors.New("the service's module may not be inside the framework's")
	}
	elems := strings.Split(path, "/")
	for i, e := range elems {
		if !moduleElem.MatchString(e) || strings.HasSuffix(e, ".") || e == "." || e == ".." {
			return fmt.Errorf("%q: element %q is not a valid module path element", path, e)
		}
		// A first element without a dot is formatted as a standard-library path by goimports,
		// which would move the service's own imports.
		if i == 0 && (strings.ToLower(e) != e || !strings.Contains(e, ".")) {
			return fmt.Errorf("%q: the first element is a lower-case domain (example.com/team/service)", path)
		}
	}
	return nil
}

// checkTitle admits what every file the title is written into can hold as it is: Go and JSON
// strings, YAML comments, Markdown and a shell argument in double quotes.
func checkTitle(title string) error {
	if strings.TrimSpace(title) != title || title == "" || len(title) > 60 {
		return errors.New("a name of 1 to 60 characters, without spaces around it, is required")
	}
	for _, r := range title {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) && !strings.ContainsRune(" .,'&()-", r) {
			return fmt.Errorf("%q: use letters, digits, spaces and . , ' & ( ) - only", title)
		}
	}
	return nil
}
