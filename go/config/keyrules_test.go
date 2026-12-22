package config_test

import (
	"path/filepath"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/config"
)

func TestBetween(t *testing.T) {
	t.Parallel()
	b := config.Between(1, 10)
	for _, v := range []int{1, 10, 5} {
		if m := b(v); m != "" {
			t.Errorf("%d: %q", v, m)
		}
	}
	for v, want := range map[int]string{0: "must be 1 to 10, was 0", 11: "must be 1 to 10, was 11"} {
		if m := b(v); m != want {
			t.Errorf("%d: %q", v, m)
		}
	}
	d := config.Between(250*time.Millisecond, 5*time.Minute)
	if m := d(100 * time.Millisecond); m != "must be 250ms to 5m0s, was 100ms" {
		t.Errorf("%q", m)
	}
}

func TestCheckedAppliesToSourcesAndDefault(t *testing.T) {
	t.Parallel()
	good := config.Int("svc.n", "").WithDefault(5).Checked(config.Between(1, 9))
	if v, ps := load(t, filepath.Join(t.TempDir(), "none"), nil, good); len(ps) != 0 || v == nil {
		t.Fatalf("%v", ps)
	}
	bad := config.Int("svc.n", "").WithDefault(50).Checked(config.Between(1, 9))
	_, ps := load(t, filepath.Join(t.TempDir(), "none"), nil, bad)
	if len(ps) != 1 || ps[0] != "module 'svc': key 'svc.n': must be 1 to 9, was 50" {
		t.Errorf("default: %q", ps)
	}
	_, ps = load(t, filepath.Join(t.TempDir(), "none"), map[string]string{"SVC_N": "0"}, good)
	if len(ps) != 1 || ps[0] != "module 'svc': key 'svc.n' (from environment variable SVC_N): must be 1 to 9, was 0" {
		t.Errorf("env: %q", ps)
	}
}

func rules() config.KeyRules {
	return config.KeyRules{
		Removed: config.FrameworkRemovedKeys(),
		Claims:  []config.ComponentClaim{{Module: "http", Component: "http"}},
	}
}

func loadRules(t *testing.T, r config.KeyRules, env map[string]string, dotenv string, decls ...config.Declared) []string {
	t.Helper()
	dir := files(t, map[string]string{".env": dotenv})
	src := filepath.Join(dir, ".env")
	if env == nil {
		env = map[string]string{}
	}
	_, ps := config.Load(config.Sources{Dir: dir, Env: env}, decls, r)
	out := problemTexts(ps)
	for i := range out {
		out[i] = strings.ReplaceAll(out[i], src, "FILE")
	}
	return out
}

func httpDecls() []config.Declared {
	return []config.Declared{
		{Module: "http", Setting: config.String("http.host", "").WithDefault("0.0.0.0")},
		{Module: "http", Setting: config.Int("http.port", "").WithDefault(8080)},
	}
}

func TestRemovedKeysInFiles(t *testing.T) {
	t.Parallel()
	got := loadRules(t, rules(), nil, "LOCKS_DEFAULT=main\nLOCKS_INSTANCES_MAIN_DRIVER=database\nDATABASE_INSTANCES_M_DRIVER=x\nDATABASE_DEFAULT=m\n")
	want := []string{
		"module 'locks': FILE: line 1: LOCKS_DEFAULT: moved to code: locks.DefaultStore(name) (see /framework/core/config/#migrating-older-configuration)",
		"module 'locks': FILE: line 2: LOCKS_INSTANCES_MAIN_DRIVER: moved to code: locks.Build(ctx, b, d, locks.WithStore(name, locks.Memory() | dblock.Store(dbs) | redislock.Store(clients))) (see /framework/core/config/#migrating-older-configuration)",
		"module 'database': FILE: line 3: DATABASE_INSTANCES_M_DRIVER: moved to code: nothing: PostgreSQL is the only database driver (see /framework/core/config/#migrating-older-configuration)",
		"module 'database': FILE: line 4: DATABASE_DEFAULT: moved to code: the first instance named in code: database.Declare(app, database.Instances(\"main\", ...)) (see /framework/core/config/#migrating-older-configuration)",
	}
	if !equalStrings(got, want) {
		t.Errorf("got\n%q\nwant\n%q", got, want)
	}
}

func TestRemovedKeysInTheEnvironment(t *testing.T) {
	t.Parallel()
	d := []config.Declared{{Module: "redis", Setting: config.String("redis.instances.cache.url", "")}}
	got := loadRules(t, rules(), map[string]string{
		"LOCKS_DEFAULT":                  "main",
		"REDIS_INSTANCES_CACHE_DRIVER":   "redis",
		"REDIS_INSTANCES_UNKNOWN_DRIVER": "redis", // no such instance declared: never scanned for
		"REDIS_DEFAULT":                  "cache",
	}, "", d...)
	want := []string{
		"module 'redis': key 'redis.instances.cache.driver' (from environment variable REDIS_INSTANCES_CACHE_DRIVER): moved to code: nothing: one Redis driver (see /framework/core/config/#migrating-older-configuration)",
		"module 'redis': key 'redis.default' (from environment variable REDIS_DEFAULT): moved to code: the first instance named in code: redisfw.Declare(app, redisfw.Instances(\"main\", ...)) (see /framework/core/config/#migrating-older-configuration)",
		"module 'locks': key 'locks.default' (from environment variable LOCKS_DEFAULT): moved to code: locks.DefaultStore(name) (see /framework/core/config/#migrating-older-configuration)",
	}
	if !equalStrings(got, want) {
		t.Errorf("got\n%q\nwant\n%q", got, want)
	}
}

func TestDeclaredKeyIsNeverRemoved(t *testing.T) {
	t.Parallel()
	r := config.KeyRules{Removed: []config.RemovedKey{{Pattern: "svc.old", Module: "svc", MovedTo: "code"}}}
	d := []config.Declared{{Module: "svc", Setting: config.String("svc.old.kept", "")}}
	if got := loadRules(t, r, nil, "SVC_OLD_KEPT=x\n", d...); len(got) != 0 {
		t.Errorf("%q", got)
	}
	if got := loadRules(t, r, nil, "SVC_OLD_OTHER=x\n", d...); len(got) != 1 {
		t.Errorf("%q", got)
	}
}

func TestClaimedComponent(t *testing.T) {
	t.Parallel()
	got := loadRules(t, rules(), nil, "HTTP_PORT=9\nHTTP_PROT=8\nHTTP_METRICS_X=1\n", httpDecls()...)
	want := []string{
		"module 'http': FILE: line 2: HTTP_PROT: unknown setting; the closest declared names are HTTP_PORT, HTTP_HOST",
		"module 'http': FILE: line 3: HTTP_METRICS_X: unknown setting; the closest declared names are HTTP_HOST, HTTP_PORT",
	}
	if !equalStrings(got, want) {
		t.Errorf("got\n%q\nwant\n%q", got, want)
	}
	// a component with nothing declared
	r := config.KeyRules{Claims: []config.ComponentClaim{{Module: "locks", Component: "locks"}}}
	got = loadRules(t, r, nil, "LOCKS_X=1\n")
	want = []string{"module 'locks': FILE: line 1: LOCKS_X: not a setting; no setting is declared under LOCKS_"}
	if !equalStrings(got, want) {
		t.Errorf("got\n%q\nwant\n%q", got, want)
	}
	// the environment is never checked for unknown names
	if got := loadRules(t, rules(), map[string]string{"HTTP_PROT": "1"}, "", httpDecls()...); len(got) != 0 {
		t.Errorf("%q", got)
	}
}

func TestClaimProblems(t *testing.T) {
	t.Parallel()
	r := config.KeyRules{Claims: []config.ComponentClaim{{Module: "a", Component: "x"}, {Module: "b", Component: "x"}, {Module: "c", Component: "Bad!"}}}
	got := loadRules(t, r, nil, "")
	want := []string{
		"module 'b': key 'x': component 'x' is already claimed by module 'a'",
		"module 'c': key 'Bad!': a claimed component must match [a-z][a-z0-9_-]*",
	}
	if !equalStrings(got, want) {
		t.Errorf("got\n%q\nwant\n%q", got, want)
	}
}

func TestRemovedKeyPatternIsChecked(t *testing.T) {
	t.Parallel()
	r := config.KeyRules{Removed: []config.RemovedKey{{Pattern: "a..b", Module: "m", MovedTo: "x"}}}
	if got := loadRules(t, r, nil, ""); len(got) != 1 {
		t.Errorf("%q", got)
	}
}

func TestDeclaredKeyIsNeverRemovedInTheEnvironment(t *testing.T) {
	t.Parallel()
	r := config.KeyRules{Removed: []config.RemovedKey{{Pattern: "svc.old", Module: "svc", MovedTo: "code"}}}
	d := []config.Declared{{Module: "svc", Setting: config.String("svc.old", "")}}
	if got := loadRules(t, r, map[string]string{"SVC_OLD": "x"}, "", d...); len(got) != 0 {
		t.Errorf("%q", got)
	}
}
