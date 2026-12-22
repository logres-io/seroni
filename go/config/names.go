package config

import (
	"cmp"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// What a name in a file must be (env-files contract section 5).

// failureText is the problem message of a failing line.
func failureText(f dotenvFailure) string {
	at := "line " + strconv.Itoa(f.line) + ": "
	switch f.kind {
	case failBadName:
		if f.name == "" {
			return at + "no name before '='; names match [A-Z_][A-Z0-9_]*"
		}
		return at + "'" + f.name + "' is not a name; names match [A-Z_][A-Z0-9_]*"
	case failNoEquals:
		return at + "expected NAME=value"
	case failUnquotedComment:
		return at + f.name + ": a '#' in an unquoted value; quote the value, or put the comment on a line of its own"
	case failUnclosedQuote:
		return at + f.name + ": the closing quote is missing; a quoted value ends on the line it starts on"
	case failBadEscape:
		return at + f.name + ": unknown escape in a double-quoted value; only \\\\, \\\" and \\n are escapes"
	case failAfterQuote:
		return at + f.name + ": text after the closing quote; only blanks or a comment may follow it"
	case failDuplicate:
		return at + f.name + ": given twice in this file (first at line " + strconv.Itoa(f.first) + ")"
	}
	return at + "bad line"
}

// prepareRules checks the key rules, and lists the components a name in a file may be under:
// the first segment of every declared key, every claimed component and every claimed legacy
// component.
func (l *loader) prepareRules() {
	rules := l.rules
	for _, r := range rules.Removed {
		if !r.valid() {
			l.problems = append(l.problems, Problem{Module: r.Module, Key: r.Pattern, Message: "invalid removed-key pattern"})
		}
	}
	prefixes := map[string]string{}
	for key, module := range l.declaredBy {
		first, _, _ := strings.Cut(key, ".")
		if p := EnvName(first); prefixes[p] == "" || module < prefixes[p] {
			prefixes[p] = module
		}
	}
	claimedBy := map[string]string{}
	for _, c := range rules.Claims {
		if !componentPattern.MatchString(c.Component) {
			l.problems = append(l.problems, Problem{
				Module: c.Module, Key: c.Component,
				Message: "a claimed component must match [a-z][a-z0-9_-]*",
			})
			continue
		}
		if earlier, dup := claimedBy[c.Component]; dup {
			l.problems = append(l.problems, Problem{
				Module: c.Module, Key: c.Component,
				Message: "component '" + c.Component + "' is already claimed by module '" + earlier + "'",
			})
			continue
		}
		claimedBy[c.Component] = c.Module
		prefixes[EnvName(c.Component)] = c.Module
	}
	legacyClaimedBy := map[string]string{}
	for _, c := range rules.LegacyClaims {
		if !componentPattern.MatchString(c.Component) {
			l.problems = append(l.problems, Problem{
				Module: c.Module, Key: c.Component,
				Message: "a claimed legacy component must match [a-z][a-z0-9_-]*",
			})
			continue
		}
		if earlier, dup := claimedBy[c.Component]; dup {
			l.problems = append(l.problems, Problem{
				Module: c.Module, Key: c.Component,
				Message: "legacy component '" + c.Component + "' is a component claimed by module '" + earlier + "'",
			})
			continue
		}
		if earlier, dup := legacyClaimedBy[c.Component]; dup {
			l.problems = append(l.problems, Problem{
				Module: c.Module, Key: c.Component,
				Message: "legacy component '" + c.Component + "' is already claimed by module '" + earlier + "'",
			})
			continue
		}
		legacyClaimedBy[c.Component] = c.Module
		prefixes[EnvName(c.Component)] = c.Module
	}
	for p, module := range prefixes {
		l.components = append(l.components, component{prefix: p, module: module})
	}
	slices.SortFunc(l.components, func(a, b component) int { return cmp.Compare(a.prefix, b.prefix) })
}

// readNames reads the entries of one file (section 5): a name that is the environment variable of
// a declared setting, or of one of its legacy keys, gives its value; the others fail or are
// ignored with one warning.
func (l *loader) readNames(path string, committed bool, entries []dotenvEntry) {
	type value struct{ key, legacy, text string }
	var values []value
	var order []string // canonical keys in file order
	spellings := map[string][]string{}
	var ignored []string
	for _, e := range entries {
		at := "line " + strconv.Itoa(e.line) + ": " + e.name + ": "
		if e.name == "APP_ENV" {
			l.problems = append(l.problems, Problem{Source: path, Message: at +
				"APP_ENV decides whether this file is read, so it is read from the environment only"})
			continue
		}
		o, ok := l.envKeys[e.name]
		if !ok {
			if !l.rejectName(path, e) {
				ignored = append(ignored, e.name)
			}
			continue
		}
		if d, known := l.decls[o.key]; committed && known && d != nil && d.isSecret() && e.value != "" {
			l.problems = append(l.problems, Problem{
				Module: l.declaredBy[o.key], Key: o.key, Source: path,
				Message: at + "a secret is not given in this file, which is committed; put it in " + fileEnvLocal + " or the environment",
			})
			continue
		}
		spelling := o.key
		if o.legacy != "" {
			spelling = o.legacy
		}
		if len(spellings[o.key]) == 0 {
			order = append(order, o.key)
		}
		spellings[o.key] = append(spellings[o.key], spelling)
		values = append(values, value{o.key, o.legacy, e.value})
	}
	clash := map[string]bool{}
	for _, key := range order {
		if len(spellings[key]) > 1 {
			clash[key] = true
			l.problems = append(l.problems, Problem{
				Module: l.declaredBy[key], Key: key, Source: path,
				Message: "given under more than one spelling: " + quoteList(spellings[key]) + "; give it once, as '" + key + "'",
			})
		}
	}
	for _, v := range values {
		if v.legacy != "" {
			if clash[v.key] {
				continue // already reported
			}
			l.used[v.key] = append(l.used[v.key], legacyGiven{legacyKey: v.legacy, source: path})
		}
		l.given[v.key] = given{text: v.text, source: path, legacy: v.legacy}
	}
	if len(ignored) > 0 {
		l.warnings = append(l.warnings, path+": these names are not settings and are not passed to the environment, so they are ignored: "+
			strings.Join(ignored, ", "))
	}
}

// rejectName reports a name that is no declared setting when it is a removed key's or lies under a
// component, and says whether it did.
func (l *loader) rejectName(path string, e dotenvEntry) bool {
	at := "line " + strconv.Itoa(e.line) + ": " + e.name + ": "
	if r, ok := l.removedNameMatch(e.name); ok {
		l.problems = append(l.problems, Problem{Module: r.Module, Source: path, Message: at + "moved to code: " + r.MovedTo + guideHint})
		return true
	}
	var under []component
	for _, c := range l.components {
		if strings.HasPrefix(e.name, c.prefix+"_") {
			under = append(under, c)
		}
	}
	if len(under) == 0 {
		return false
	}
	var pool []string
	for name := range l.envKeys {
		if slices.ContainsFunc(under, func(c component) bool { return strings.HasPrefix(name, c.prefix+"_") }) {
			pool = append(pool, name)
		}
	}
	msg := at + "not a setting; no setting is declared under " + under[0].prefix + "_"
	if closest := closestNames(e.name, pool); len(closest) > 0 {
		msg = at + "unknown setting; the closest declared names are " + strings.Join(closest, ", ")
	}
	l.problems = append(l.problems, Problem{Module: under[0].module, Source: path, Message: msg})
	return true
}

// closestNames returns up to three of the names nearest to name, nearest first.
func closestNames(name string, pool []string) []string {
	slices.Sort(pool)
	slices.SortStableFunc(pool, func(a, b string) int { return cmp.Compare(editDistance(name, a), editDistance(name, b)) })
	return pool[:min(3, len(pool))]
}

// editDistance is the Levenshtein distance of two names.
func editDistance(a, b string) int {
	prev := make([]int, len(b)+1)
	for j := range prev {
		prev[j] = j
	}
	for i := 1; i <= len(a); i++ {
		cur := make([]int, len(b)+1)
		cur[0] = i
		for j := 1; j <= len(b); j++ {
			cost := 1
			if a[i-1] == b[j-1] {
				cost = 0
			}
			cur[j] = min(prev[j]+1, cur[j-1]+1, prev[j-1]+cost)
		}
		prev = cur
	}
	return prev[len(b)]
}

// removedNameMatch returns the first removed key the environment variable name of a file matches:
// its segments in the environment form, "*" for any text, then nothing or "_" and more.
func (l *loader) removedNameMatch(name string) (RemovedKey, bool) {
	for _, r := range l.rules.Removed {
		if !r.valid() {
			continue
		}
		parts := make([]string, 0, len(r.segments()))
		for _, seg := range r.segments() {
			if seg == "*" {
				parts = append(parts, "[A-Z0-9_]+")
				continue
			}
			parts = append(parts, regexp.QuoteMeta(EnvName(seg)))
		}
		if regexp.MustCompile("^" + strings.Join(parts, "_") + "(_[A-Z0-9_]*)?$").MatchString(name) {
			return r, true
		}
	}
	return RemovedKey{}, false
}

// checkRemovedInEnvironment fails for the environment variables derived from removed patterns of
// two or more segments, each "*" replaced by the names found at that position in the declared keys
// (the instances named in code). The environment is never scanned.
func (l *loader) checkRemovedInEnvironment() {
	keys := make([]string, 0, len(l.declaredBy))
	for key := range l.declaredBy {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	for _, r := range l.rules.Removed {
		if !r.valid() || len(r.segments()) < 2 {
			continue
		}
		for _, key := range expandPattern(r.segments(), keys) {
			if _, declared := l.declaredBy[key]; declared {
				continue
			}
			name := EnvName(key)
			if _, ok := l.env[name]; ok {
				l.problems = append(l.problems, movedTo(r, key, "environment variable "+name))
			}
		}
	}
}
