package config

import (
	"regexp"
	"slices"
	"strings"
)

// RemovedKey is a configuration key whose behaviour moved to code (config-and-code contract
// section 5). Giving it in a file or the environment fails start-up with MovedTo.
type RemovedKey struct {
	// Pattern is dotted segments; "*" matches one segment (an instance name). A key matches when
	// its leading segments match, so "locks" matches every key under it; the environment variable
	// of a key matches the same way (env-files contract section 5).
	Pattern string
	// Module is the module the key belonged to, named in the problem.
	Module string
	// MovedTo says where the behaviour is given now.
	MovedTo string
}

// ComponentClaim is a module's claim on a component: every name under it in a file must be the
// environment variable of a declared setting, or start-up fails (config-and-code contract section 5
// and env-files contract section 5, rule 2).
type ComponentClaim struct {
	Module    string
	Component string
}

// KeyRules are the checks applied to the names found in files and the environment. The zero value
// applies none: the loader alone, as the conformance vector config.json exercises it.
type KeyRules struct {
	Removed []RemovedKey
	Claims  []ComponentClaim
	// LegacyClaims claim a component whose keys are the legacy keys of declared settings: under it
	// the legacy keys are the declared set, and any other key fails start-up as unknown
	// (config-and-code contract section 8a, item 9).
	LegacyClaims []ComponentClaim
}

const guideHint = " (see /framework/core/config/#migrating-older-configuration)"

var (
	removedSegment   = regexp.MustCompile(`^(\*|[a-z][a-z0-9_-]*)$`)
	componentPattern = regexp.MustCompile(`^[a-z][a-z0-9_-]*$`)
)

func (r RemovedKey) segments() []string { return strings.Split(r.Pattern, ".") }

func (r RemovedKey) valid() bool {
	if strings.TrimSpace(r.MovedTo) == "" {
		return false
	}
	for _, s := range r.segments() {
		if !removedSegment.MatchString(s) {
			return false
		}
	}
	return true
}

// matches reports whether a file key is this removed key or lies under it.
func (r RemovedKey) matches(key string) bool {
	k := strings.Split(key, ".")
	p := r.segments()
	if len(k) < len(p) {
		return false
	}
	for i, seg := range p {
		if seg != "*" && seg != k[i] {
			return false
		}
	}
	return true
}

// FrameworkRemovedKeys is the framework's removed keys (config-and-code contract section 8),
// most specific patterns first: a key is reported with the first pattern it matches.
func FrameworkRemovedKeys() []RemovedKey {
	var l []RemovedKey
	k := func(pattern, module, movedTo string) { l = append(l, RemovedKey{pattern, module, movedTo}) }

	k("database.instances.*.driver", "database", "nothing: PostgreSQL is the only database driver")
	k("redis.instances.*.driver", "redis", "nothing: one Redis driver")
	k("database.default", "database", "the first instance named in code: database.Declare(app, database.Instances(\"main\", ...))")
	k("redis.default", "redis", "the first instance named in code: redisfw.Declare(app, redisfw.Instances(\"main\", ...))")

	stores := "locks.Build(ctx, b, d, locks.WithStore(name, locks.Memory() | dblock.Store(dbs) | redislock.Store(clients)))"
	k("locks.default", "locks", "locks.DefaultStore(name)")
	for _, s := range []string{"driver", "database", "connection", "prefix"} {
		k("locks.instances.*."+s, "locks", stores)
	}
	k("locks", "locks", stores)

	httpClients := "HTTP clients are registered in code with clients.Register(name, baseURL, ...); deployment URLs and secrets come from the application's own declared settings"
	k("http-clients.default", "http-client", httpClients)
	k("http-clients.instances.*", "http-client", httpClients)
	k("http-clients", "http-client", httpClients)

	secretStores := "secrets.Build(ctx, b, d, secrets.WithStore(name, secrets.Env(prefix) | secrets.File(directory)))"
	k("secrets.default", "secrets", "secrets.DefaultStore(name)")
	for _, s := range []string{"driver", "directory", "prefix", "max-bytes", "cache-ttl", "cache-max"} {
		k("secrets.instances.*."+s, "secrets", secretStores)
	}
	k("secrets", "secrets", secretStores)

	limiters := "rate limiters built in code: ratelimit.NewMemory(name, policy) | redisrl.New(ctx, name, client, policy)"
	k("rate-limits.default", "rate-limit", limiters)
	for _, s := range []string{"driver", "limit", "period", "burst", "max-keys", "connection", "prefix"} {
		k("rate-limits.instances.*."+s, "rate-limit", limiters)
	}
	k("rate-limits", "rate-limit", limiters)
	return l
}

// removedMatch returns the first removed key a file key matches.
func (l *loader) removedMatch(key string) (RemovedKey, bool) {
	for _, r := range l.rules.Removed {
		if r.valid() && r.matches(key) {
			return r, true
		}
	}
	return RemovedKey{}, false
}

func movedTo(r RemovedKey, key, source string) Problem {
	return Problem{Module: r.Module, Key: key, Source: source, Message: "moved to code: " + r.MovedTo + guideHint}
}

// expandPattern lists every key the pattern names, each "*" replaced by a name found there in
// the declared keys (an instance named in code).
func expandPattern(pattern, fileKeys []string) []string {
	prefixes := []string{""}
	for _, seg := range pattern {
		var next []string
		for _, prefix := range prefixes {
			if seg != "*" {
				if prefix == "" {
					next = append(next, seg)
				} else {
					next = append(next, prefix+"."+seg)
				}
				continue
			}
			head := prefix + "."
			var names []string
			for _, k := range fileKeys {
				if rest, ok := strings.CutPrefix(k, head); ok {
					name, _, _ := strings.Cut(rest, ".")
					if !slices.Contains(names, name) {
						names = append(names, name)
					}
				}
			}
			for _, n := range names {
				next = append(next, head+n)
			}
		}
		prefixes = next
	}
	return prefixes
}
