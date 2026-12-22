package config

import (
	"cmp"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode/utf8"
)

// The names of the files read from the configuration directory (env-files contract section 3).
const (
	fileEnv      = ".env"
	fileEnvLocal = ".env.local"
)

// sourceDefaults is the source text of the application's defaults.
const sourceDefaults = "application defaults"

// loader holds the merged sources while one Load runs.
type loader struct {
	env      map[string]string
	rules    KeyRules
	problems []Problem
	warnings []string
	statuses []SettingStatus
	// decls are the accepted declarations by key, declaredBy their modules.
	decls      map[string]Decl
	declaredBy map[string]string
	// legacyOf maps a canonical key to its legacy keys, legacyOwner a legacy key to its canonical
	// key (config-and-code contract section 8a); legacyModule is the declaring module.
	legacyOf     map[string][]string
	legacyOwner  map[string]string
	legacyModule map[string]string
	// envKeys maps the environment variable of a declared key, or of one of its legacy keys, to the
	// key it gives (env-files contract section 5, rule 1).
	envKeys map[string]envOwner
	// components are the prefixes (the environment form of a component, without its "_") under which
	// a name in a file must be a setting (section 5, rule 2), sorted.
	components []component
	// given are the values the application's defaults and the files gave, the highest source last
	// read winning, by canonical key.
	given map[string]given
	// used are the legacy keys given by a source, by canonical key, lowest precedence first.
	used map[string][]legacyGiven
}

// envOwner is the key an environment variable name stands for; legacy is the legacy key when the
// name is that of one.
type envOwner struct{ key, legacy string }

// component is a prefix of environment variable names and the module it belongs to.
type component struct{ prefix, module string }

// given is a value text from a file or the application's defaults.
type given struct{ text, source, legacy string }

// legacyGiven is a legacy spelling a source gave.
type legacyGiven struct{ legacyKey, source string }

func load(src Sources, settings []Declared, rules KeyRules) (*Values, []Problem) {
	env := src.Env
	if env == nil {
		env = Environment()
	}
	environment := env["APP_ENV"]
	if isJavaBlank(environment) {
		environment = "local"
	}

	l := &loader{
		env: env, rules: rules,
		decls: map[string]Decl{}, declaredBy: map[string]string{},
		legacyOf: map[string][]string{}, legacyOwner: map[string]string{}, legacyModule: map[string]string{},
		envKeys: map[string]envOwner{}, given: map[string]given{}, used: map[string][]legacyGiven{},
	}
	l.checkYAMLFiles(src.Dir)
	accepted := l.declare(settings)
	l.prepareRules()
	l.applyDefaults(src.Defaults)
	for _, name := range []string{fileEnv, fileEnvLocal} {
		l.readFile(filepath.Join(src.Dir, name), name == fileEnv, environment)
	}

	values := map[string]any{}
	l.checkBothSpellingsInEnvironment(accepted)
	for _, d := range accepted {
		l.resolveSetting(d.Module, d.Setting, values)
	}

	l.checkEnvironmentNames(settings)
	l.checkRemovedInEnvironment()

	if len(l.problems) > 0 {
		return nil, l.problems
	}
	return &Values{
		environment: environment, values: values, statuses: l.statuses,
		legacyUses: l.legacyUses(accepted), warnings: l.warnings,
	}, nil
}

// declare accepts the valid, distinct declarations, in order, and reports the others.
func (l *loader) declare(settings []Declared) []Declared {
	var accepted []Declared
	for _, d := range settings {
		key := d.Setting.Key()
		if why := d.Setting.invalid(); why != "" {
			l.problems = append(l.problems, Problem{Module: d.Module, Key: key, Message: why})
			continue
		}
		if earlier, dup := l.declaredBy[key]; dup {
			l.problems = append(l.problems, Problem{Module: d.Module, Key: key, Message: "declared twice (first by module '" + earlier + "')"})
			continue
		}
		if owner, dup := l.legacyOwner[key]; dup {
			l.problems = append(l.problems, Problem{
				Module: d.Module, Key: key,
				Message: "is a legacy key of '" + owner + "' (declared by module '" + l.legacyModule[key] + "')",
			})
			continue
		}
		l.declaredBy[key] = d.Module
		l.decls[key] = d.Setting
		accepted = append(accepted, d)
		l.declareLegacy(d, l.declaredBy)
	}
	for _, d := range accepted {
		key := d.Setting.Key()
		if _, taken := l.envKeys[EnvName(key)]; !taken {
			l.envKeys[EnvName(key)] = envOwner{key: key}
		}
		for _, lk := range l.legacyOf[key] {
			if _, taken := l.envKeys[EnvName(lk)]; !taken {
				l.envKeys[EnvName(lk)] = envOwner{key: key, legacy: lk}
			}
		}
	}
	return accepted
}

// checkYAMLFiles fails when the configuration directory, or config/ under the working directory,
// holds a file of the YAML configuration that is no longer read (env-files contract section 8).
func (l *loader) checkYAMLFiles(dir string) {
	seen := map[string]bool{}
	for _, d := range []string{dir, "config"} {
		entries, err := os.ReadDir(cmp.Or(d, "."))
		if err != nil {
			continue
		}
		for _, e := range entries {
			name := e.Name()
			yaml := name == "application.yaml" || name == "secrets.local.yaml" ||
				(strings.HasPrefix(name, "application-") && strings.HasSuffix(name, ".yaml"))
			path := filepath.Join(d, name)
			if !yaml || seen[path] || !e.Type().IsRegular() {
				continue
			}
			seen[path] = true
			l.problems = append(l.problems, Problem{Message: path + " is no longer read: move its values to .env, " +
				"the defaults of the application, or the deployment's environment (`seroni config from-yaml` converts it)"})
		}
	}
}

// applyDefaults takes the application's defaults (section 6), the lowest source an application
// controls: a default for a key no module declares, or for a secret, is a problem.
func (l *loader) applyDefaults(defaults map[string]string) {
	keys := make([]string, 0, len(defaults))
	for key := range defaults {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	for _, key := range keys {
		d, declared := l.decls[key]
		switch {
		case !declared:
			if r, removed := l.removedMatch(key); removed {
				l.problems = append(l.problems, movedTo(r, key, sourceDefaults))
				continue
			}
			l.problems = append(l.problems, Problem{Key: key, Source: sourceDefaults, Message: "unknown key: no module declares it"})
		case d.isSecret():
			l.problems = append(l.problems, Problem{
				Module: l.declaredBy[key], Key: key, Source: sourceDefaults,
				Message: "secret setting '" + key + "' cannot have a default",
			})
		default:
			l.given[key] = given{text: defaults[key], source: sourceDefaults}
		}
	}
}

// readFile reads one of the files, when it is there. Outside local and test it is ignored, with a
// warning that names it (section 2). committed says the file is .env, which holds no secret
// (section 5, rule 4).
func (l *loader) readFile(path string, committed bool, environment string) {
	st, err := os.Stat(path)
	if err != nil || !st.Mode().IsRegular() {
		return
	}
	if environment != "local" && environment != "test" {
		l.warnings = append(l.warnings, path+" is ignored: APP_ENV is '"+environment+
			"', and the configuration files are read only when it is local or test")
		return
	}
	data, err := os.ReadFile(path)
	if err != nil {
		l.problems = append(l.problems, Problem{Source: path, Message: "cannot read file: " + err.Error()})
		return
	}
	if !utf8.Valid(data) {
		l.problems = append(l.problems, Problem{Source: path, Message: "is not valid UTF-8 text"})
		return
	}
	entries, failures := parseDotenv(string(data))
	for _, f := range failures {
		l.problems = append(l.problems, Problem{Source: path, Message: failureText(f)})
	}
	l.readNames(path, committed, entries)
}

// find returns the raw value text of a key: the environment variable derived from the key, else
// the environment variable of one of its legacy keys, else the value a file or the application's
// defaults gave. found is false when none has one. The source names the legacy key when it was
// what gave the value.
func (l *loader) find(key string) (text, source string, found bool) {
	text, source, _, found = l.lookup(key)
	return text, source, found
}

// lookup is find, with the legacy key that supplied the value ("" when the canonical spelling did).
func (l *loader) lookup(key string) (text, source, legacyKey string, found bool) {
	name := EnvName(key)
	if v, ok := l.env[name]; ok {
		return v, "environment variable " + name, "", true
	}
	for _, lk := range l.legacyOf[key] {
		if v, ok := l.env[EnvName(lk)]; ok {
			return v, "environment variable " + EnvName(lk) + " (legacy key " + lk + ")", lk, true
		}
	}
	if g, ok := l.given[key]; ok {
		if g.legacy != "" {
			return g.text, g.source + " (legacy key " + g.legacy + ")", g.legacy, true
		}
		return g.text, g.source, "", true
	}
	return "", "", "", false
}

// read resolves one declaration at its key. It returns the parsed value, whether there is one, and
// the problem message and source when the text does not parse.
func (l *loader) read(key string, d Decl) (value any, ok bool, source, failure string) {
	text, src, found := l.find(key)
	if found {
		v, err := d.resolve(text)
		if err != nil {
			return nil, false, src, valueFailure(d, text, err)
		}
		return v, true, src, ""
	}
	if v, has := d.defaultValue(); has {
		if msg := d.checkValue(v); msg != "" {
			return nil, false, "", msg
		}
		return v, true, "", ""
	}
	return nil, false, "", ""
}

func valueFailure(d Decl, text string, err error) string {
	if ce, ok := errors.AsType[*checkError](err); ok {
		return ce.msg
	}
	expected := err.Error()
	if fe, ok := errors.AsType[*formatError](err); ok {
		expected = fe.expected
	}
	msg := "expected " + expected
	if d.isSecret() {
		return msg
	}
	return msg + ", found '" + text + "'"
}

func (l *loader) resolveSetting(module string, d Decl, values map[string]any) {
	key := d.Key()
	v, ok, source, failure := l.read(key, d)
	_, _, fromLegacy, _ := l.lookup(key)
	switch {
	case failure != "":
		l.problems = append(l.problems, Problem{Module: module, Key: key, Source: source, Message: failure})
	case ok:
		values[key] = v
		origin := source
		if origin == "" {
			origin = "default"
		}
		l.statuses = append(l.statuses, newStatus(module, d, v, true, origin, fromLegacy != ""))
	case d.isRequired():
		hint := ".env (local and test only)"
		if d.isSecret() {
			hint = ".env.local (local and test only)"
		}
		l.problems = append(l.problems, Problem{
			Module: module, Key: key,
			Message: "missing required setting; set it in " + hint + " or as environment variable " + EnvName(key),
		})
	default:
		l.statuses = append(l.statuses, newStatus(module, d, nil, false, "", false))
	}
}

// checkEnvironmentNames fails when two different declared keys read the same environment variable.
func (l *loader) checkEnvironmentNames(settings []Declared) {
	type claim struct{ key, label string }
	claimed := map[string]claim{}
	try := func(key, label, module string) {
		name := EnvName(key)
		first, ok := claimed[name]
		if !ok {
			claimed[name] = claim{key, label}
			return
		}
		if first.key != key {
			l.problems = append(l.problems, Problem{
				Module: module, Key: key,
				Message: "reads environment variable " + name + ", which key '" + first.key + "' (" + first.label +
					") reads too; keys may contain '_' and both '.' and '-' become '_', so rename one of them",
			})
		}
	}
	for _, d := range settings {
		if d.Setting.invalid() != "" {
			continue
		}
		try(d.Setting.Key(), "declared by module '"+d.Module+"'", d.Module)
		for _, lk := range d.Setting.LegacyKeys() {
			try(lk, "a legacy key of '"+d.Setting.Key()+"', declared by module '"+d.Module+"'", d.Module)
		}
	}
}

// declareLegacy registers the legacy keys of a declared setting, or reports the ones that are the
// canonical key or a legacy key of another setting (programming errors, section 8a item 2).
func (l *loader) declareLegacy(d Declared, declaredBy map[string]string) {
	key := d.Setting.Key()
	for _, lk := range d.Setting.LegacyKeys() {
		switch {
		case lk == key:
			l.problems = append(l.problems, Problem{Module: d.Module, Key: key, Message: "declares itself as its legacy key"})
		case declaredBy[lk] != "":
			l.problems = append(l.problems, Problem{
				Module: d.Module, Key: key,
				Message: "legacy key '" + lk + "' is the key of a setting declared by module '" + declaredBy[lk] + "'",
			})
		case l.legacyOwner[lk] != "":
			l.problems = append(l.problems, Problem{
				Module: d.Module, Key: key,
				Message: "legacy key '" + lk + "' is already a legacy key of '" + l.legacyOwner[lk] + "' (module '" + l.legacyModule[lk] + "')",
			})
		default:
			l.legacyOf[key] = append(l.legacyOf[key], lk)
			l.legacyOwner[lk] = key
			l.legacyModule[lk] = d.Module
		}
	}
}

func quoteList(keys []string) string {
	q := make([]string, len(keys))
	for i, k := range keys {
		q[i] = "'" + k + "'"
	}
	return strings.Join(q, " and ")
}

// checkBothSpellingsInEnvironment reports a setting whose canonical and legacy environment
// variables are both set (section 8a item 6).
func (l *loader) checkBothSpellingsInEnvironment(settings []Declared) {
	for _, d := range settings {
		key := d.Setting.Key()
		if len(l.legacyOf[key]) == 0 {
			continue
		}
		var keys []string
		if _, ok := l.env[EnvName(key)]; ok {
			keys = append(keys, key)
		}
		for _, lk := range l.legacyOf[key] {
			if _, ok := l.env[EnvName(lk)]; ok {
				keys = append(keys, lk)
				l.used[key] = append(l.used[key], legacyGiven{legacyKey: lk, source: "environment variable " + EnvName(lk)})
			}
		}
		if len(keys) > 1 {
			names := make([]string, len(keys))
			for i, k := range keys {
				names[i] = EnvName(k)
			}
			l.problems = append(l.problems, Problem{
				Module: d.Module, Key: key, Source: "environment",
				Message: "given under more than one spelling: environment variables " + strings.Join(names, " and ") +
					" (keys " + quoteList(keys) + "); set only '" + key + "'",
			})
		}
	}
}

// legacyUses lists the legacy keys that were used, one per setting, in declaration order, naming the
// highest-precedence source: the environment, else the last file (section 8a item 7).
func (l *loader) legacyUses(settings []Declared) []LegacyKeyUse {
	var out []LegacyKeyUse
	for _, d := range settings {
		key := d.Setting.Key()
		if len(l.used[key]) == 0 {
			continue
		}
		last := l.used[key][len(l.used[key])-1]
		out = append(out, LegacyKeyUse{Module: d.Module, Key: key, LegacyKey: last.legacyKey, Source: last.source})
	}
	return out
}
