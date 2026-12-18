package config

import (
	"errors"
	"path/filepath"
	"strings"
)

// loader holds the merged sources while one Load runs.
type loader struct {
	env      map[string]string
	rules    KeyRules
	leaves   *leafSet
	problems []Problem
	statuses []SettingStatus
	// legacyOf maps a canonical key to its legacy keys, legacyOwner a legacy key to its canonical
	// key (config-and-code contract section 8a); legacyModule is the declaring module.
	legacyOf     map[string][]string
	legacyOwner  map[string]string
	legacyModule map[string]string
	// layers are the files, each read on its own, in reading order.
	layers []layer
	// used are the legacy keys given by a source, by canonical key, lowest precedence first.
	used map[string][]legacyGiven
}

// layer is one file's own contents.
type layer struct {
	path   string
	leaves *leafSet
}

// legacyGiven is a legacy spelling a source gave.
type legacyGiven struct{ legacyKey, source string }

func load(src Sources, settings []Declared, sections []Section, rules KeyRules) (*Values, []Problem) {
	env := src.Env
	if env == nil {
		env = Environment()
	}
	dir := src.Dir
	if dir == "" {
		dir = "config"
	}
	environment := env["APP_ENV"]
	if isJavaBlank(environment) {
		environment = "local"
	}

	l := &loader{
		env: env, leaves: newLeafSet(), rules: rules,
		legacyOf: map[string][]string{}, legacyOwner: map[string]string{}, legacyModule: map[string]string{},
		used: map[string][]legacyGiven{},
	}
	names := []string{"application.yaml", "application-" + environment + ".yaml"}
	if environment == "local" || environment == "test" {
		names = append(names, "secrets.local.yaml")
	}
	for _, name := range names {
		path := filepath.Join(dir, name)
		own := newLeafSet()
		if p, bad := readYAMLFile(path, own); bad {
			l.problems = append(l.problems, p)
		}
		l.layers = append(l.layers, layer{path: path, leaves: own})
	}

	values := map[string]any{}
	declaredBy := map[string]string{}
	var accepted []Declared
	for _, d := range settings {
		key := d.Setting.Key()
		if why := d.Setting.invalid(); why != "" {
			l.problems = append(l.problems, Problem{Module: d.Module, Key: key, Message: why})
			continue
		}
		if earlier, dup := declaredBy[key]; dup {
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
		declaredBy[key] = d.Module
		accepted = append(accepted, d)
		l.declareLegacy(d, declaredBy)
	}

	l.mergeLayers()
	l.checkBothSpellingsInEnvironment(accepted)
	for _, d := range accepted {
		l.resolveSetting(d.Module, d.Setting, values)
	}

	l.checkEnvironmentNames(settings)
	l.checkKeyRules(declaredBy)

	instances := map[string]Instances{}
	for _, sec := range sections {
		instances[sec.Path] = l.checkSection(sec)
	}

	if len(l.problems) > 0 {
		return nil, l.problems
	}
	return &Values{
		environment: environment, values: values, instances: instances, statuses: l.statuses,
		legacyUses: l.legacyUses(accepted),
	}, nil
}

// find returns the raw value of a full key: the environment variable derived from the key, else
// the environment variable of one of its legacy keys, else the file value (a legacy spelling in a
// file was renamed to the canonical key by mergeLayers). found is false when none has one. The
// source names the legacy key when it was what gave the value.
func (l *loader) find(key string) (raw any, source string, found bool) {
	raw, source, _, found = l.lookup(key)
	return raw, source, found
}

// lookup is find, with the legacy key that supplied the value ("" when the canonical spelling did).
func (l *loader) lookup(key string) (raw any, source, legacyKey string, found bool) {
	name := EnvName(key)
	if v, ok := l.env[name]; ok {
		return v, "environment variable " + name, "", true
	}
	for _, lk := range l.legacyOf[key] {
		if v, ok := l.env[EnvName(lk)]; ok {
			return v, "environment variable " + EnvName(lk) + " (legacy key " + lk + ")", lk, true
		}
	}
	if lf, ok := l.leaves.m[key]; ok && lf.value != nil {
		if lf.legacy != "" {
			return lf.value, lf.source + " (legacy key " + lf.legacy + ")", lf.legacy, true
		}
		return lf.value, lf.source, "", true
	}
	return nil, "", "", false
}

// sourceOf is where the winning value of a key came from, "not set" when there is none.
func (l *loader) sourceOf(key string) string {
	if _, src, ok := l.find(key); ok {
		return src
	}
	return "not set"
}

// read resolves one declaration at the full key (the declared key itself for a setting, the
// instance path plus the relative key in an instance). It returns the parsed value, whether
// there is one, and the problem message and source when the text does not parse.
func (l *loader) read(key string, d Decl) (value any, ok bool, source, failure string) {
	raw, src, found := l.find(key)
	if found {
		v, err := d.resolve(raw)
		if err != nil {
			return nil, false, src, failureText(d, raw, err)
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

func failureText(d Decl, raw any, err error) string {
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
	if _, isList := raw.([]any); isList {
		return msg + ", found 'a list'"
	}
	text, _ := raw.(string)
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
		hint := "config/application.yaml"
		if d.isSecret() {
			hint += ", config/secrets.local.yaml (local and test only)"
		}
		l.problems = append(l.problems, Problem{
			Module: module, Key: key,
			Message: "missing required setting; set it in " + hint + " or as environment variable " + EnvName(key),
		})
	default:
		l.statuses = append(l.statuses, newStatus(module, d, nil, false, "", false))
	}
}

// checkEnvironmentNames fails when two different keys read the same environment variable: every
// declared key, then the file keys that have an "instances" segment.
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
	for _, key := range l.leaves.order {
		if strings.HasPrefix(key, "instances.") || strings.Contains(key, ".instances.") {
			try(key, "an instance setting in "+l.leaves.m[key].source, "")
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

// mergeLayers merges the files into one set, lowest precedence first. Each file is read on its own
// (section 8a item 4): a value under a legacy key becomes the value of the canonical key in that
// file, and a file that gives two spellings of one setting is a problem.
func (l *loader) mergeLayers() {
	for _, ly := range l.layers {
		given := map[string][]string{} // canonical key -> spellings with a value in this file
		for _, key := range ly.leaves.order {
			lf := ly.leaves.m[key]
			canonical := key
			if owner, isLegacy := l.legacyOwner[key]; isLegacy {
				canonical = owner
			}
			if _, has := l.legacyOf[canonical]; has && lf.value != nil {
				given[canonical] = append(given[canonical], key)
			}
		}
		clash := map[string]bool{}
		for canonical, spellings := range given {
			if len(spellings) > 1 {
				clash[canonical] = true
				l.problems = append(l.problems, Problem{
					Module: l.moduleOf(canonical), Key: canonical, Source: ly.path,
					Message: "given under more than one spelling: " + quoteList(spellings) + "; give it once, as '" + canonical + "'",
				})
			}
		}
		for _, key := range ly.leaves.order {
			lf := ly.leaves.m[key]
			if owner, isLegacy := l.legacyOwner[key]; isLegacy {
				if lf.value == nil || clash[owner] {
					continue // a null legacy key says nothing; a clash is already reported
				}
				l.used[owner] = append(l.used[owner], legacyGiven{legacyKey: key, source: lf.source})
				lf.legacy = key
				key = owner
			}
			mergeLeaf(l.leaves, key, lf)
		}
	}
}

// mergeLeaf is the file merge: a later file replaces a key, but a null never hides a value.
func mergeLeaf(into *leafSet, key string, lf leaf) {
	if _, exists := into.m[key]; lf.value == nil && exists {
		return
	}
	into.put(key, lf)
}

func (l *loader) moduleOf(canonical string) string {
	for lk, owner := range l.legacyOwner {
		if owner == canonical {
			return l.legacyModule[lk]
		}
	}
	return ""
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
