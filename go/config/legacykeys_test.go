package config_test

import (
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/config"
)

// The legacy keys of a setting (config-and-code contract section 8a), through the loader with the
// key rules a module with a component and a legacy component gives.

func legacyDecls() []config.Declared {
	return []config.Declared{
		{Module: "mod", Setting: config.String("new.name", "").WithDefault("dflt").WithLegacyKey("old.name")},
		{Module: "mod", Setting: config.Duration("new.wait", "").WithDefault(time.Second).
			Checked(config.Between(time.Second, time.Hour)).WithLegacyKey("old.wait")},
		{Module: "mod", Setting: config.SecretValue("new.token", "").WithLegacyKey("old.token")},
		{Module: "mod", Setting: config.String("plain.other", "")},
	}
}

func legacyRules() config.KeyRules {
	return config.KeyRules{
		Claims:       []config.ComponentClaim{{Module: "mod", Component: "new"}},
		LegacyClaims: []config.ComponentClaim{{Module: "mod", Component: "old"}},
	}
}

// legacyLoad loads files (name to text, in the order given) and env.
func legacyLoad(t *testing.T, layers [][2]string, env map[string]string, decls []config.Declared) (*config.Values, []string) {
	t.Helper()
	content := map[string]string{}
	for _, l := range layers {
		content[l[0]] = l[1]
	}
	dir := files(t, content)
	if env == nil {
		env = map[string]string{}
	}
	env["APP_ENV"] = "test"
	v, ps := config.Load(config.Sources{Dir: dir, Env: env}, decls, nil, legacyRules())
	return v, problemTexts(ps)
}

func nameOf(t *testing.T, v *config.Values) string {
	t.Helper()
	x, ok := v.ConfigValue("new.name")
	if !ok {
		t.Fatal("no value for new.name")
	}
	return x.(string)
}

func TestALegacyKeyInAFileIsTheCanonicalKeyInThatFile(t *testing.T) {
	t.Parallel()
	v, ps := legacyLoad(t, [][2]string{{"application.yaml", "old:\n  name: from-old\n"}}, nil, legacyDecls())
	if len(ps) != 0 || nameOf(t, v) != "from-old" {
		t.Fatalf("%v", ps)
	}
	uses := v.LegacyKeyUses()
	if len(uses) != 1 || uses[0].LegacyKey != "old.name" || uses[0].Key != "new.name" || !strings.HasSuffix(uses[0].Source, "application.yaml") {
		t.Fatalf("%+v", uses)
	}
}

func TestNothingLegacyIsNoWarning(t *testing.T) {
	t.Parallel()
	v, ps := legacyLoad(t, [][2]string{{"application.yaml", "new:\n  name: n\n"}}, map[string]string{"NEW_WAIT": "2s"}, legacyDecls())
	if len(ps) != 0 || nameOf(t, v) != "n" || len(v.LegacyKeyUses()) != 0 {
		t.Fatalf("%v %+v", ps, v.LegacyKeyUses())
	}
}

func TestOneSourceGivingBothSpellingsIsAProblemEvenWhenEqual(t *testing.T) {
	t.Parallel()
	_, ps := legacyLoad(t, [][2]string{{"application.yaml", "new:\n  name: same\nold:\n  name: same\n"}}, nil, legacyDecls())
	if len(ps) != 1 || !strings.Contains(ps[0], "key 'new.name'") || !strings.Contains(ps[0], "'old.name'") || !strings.Contains(ps[0], "application.yaml") {
		t.Fatalf("file: %v", ps)
	}
	_, ps = legacyLoad(t, nil, map[string]string{"NEW_NAME": "same", "OLD_NAME": "same"}, legacyDecls())
	if len(ps) != 1 || !strings.Contains(ps[0], "NEW_NAME") || !strings.Contains(ps[0], "OLD_NAME") || !strings.Contains(ps[0], "'new.name'") {
		t.Fatalf("environment: %v", ps)
	}
}

func TestEachSourceIsReadOnItsOwnThenPrecedenceApplies(t *testing.T) {
	t.Parallel()
	// legacy in the environment beats canonical in a file
	v, ps := legacyLoad(t, [][2]string{{"application.yaml", "new:\n  name: file\n"}}, map[string]string{"OLD_NAME": "env"}, legacyDecls())
	if len(ps) != 0 || nameOf(t, v) != "env" || len(v.LegacyKeyUses()) != 1 {
		t.Fatalf("%v", ps)
	}
	// canonical in the environment beats legacy in a file; the stale file key still warns
	v, ps = legacyLoad(t, [][2]string{{"application.yaml", "old:\n  name: file\n"}}, map[string]string{"NEW_NAME": "env"}, legacyDecls())
	if len(ps) != 0 || nameOf(t, v) != "env" || len(v.LegacyKeyUses()) != 1 {
		t.Fatalf("%v", ps)
	}
	// a later file layer beats an earlier one in either spelling
	v, _ = legacyLoad(t, [][2]string{{"application.yaml", "old:\n  name: first\n"}, {"application-test.yaml", "new:\n  name: second\n"}}, nil, legacyDecls())
	if nameOf(t, v) != "second" {
		t.Fatal("canonical later")
	}
	v, _ = legacyLoad(t, [][2]string{{"application.yaml", "new:\n  name: first\n"}, {"application-test.yaml", "old:\n  name: second\n"}}, nil, legacyDecls())
	if nameOf(t, v) != "second" {
		t.Fatal("legacy later")
	}
	// the two spellings in two different files are not a clash
	if v, ps = legacyLoad(t, [][2]string{{"application.yaml", "new:\n  name: a\n"}, {"secrets.local.yaml", "old:\n  name: b\n"}}, nil, legacyDecls()); len(ps) != 0 || nameOf(t, v) != "b" {
		t.Fatalf("%v", ps)
	}
}

func TestOneWarningPerSettingNamingTheHighestPrecedenceSource(t *testing.T) {
	t.Parallel()
	v, ps := legacyLoad(t, [][2]string{{"application.yaml", "old:\n  name: a\n  wait: 5s\n"}, {"application-test.yaml", "old:\n  name: b\n"}},
		map[string]string{"OLD_NAME": "c"}, legacyDecls())
	if len(ps) != 0 {
		t.Fatal(ps)
	}
	uses := v.LegacyKeyUses()
	if len(uses) != 2 || uses[0].Key != "new.name" || uses[1].Key != "new.wait" {
		t.Fatalf("%+v", uses)
	}
	if uses[0].Source != "environment variable OLD_NAME" || !strings.HasSuffix(uses[1].Source, "application.yaml") {
		t.Fatalf("%+v", uses)
	}
}

func TestAnUnknownKeyUnderEitherComponentFailsListingTheLegacyKeys(t *testing.T) {
	t.Parallel()
	_, ps := legacyLoad(t, [][2]string{{"application.yaml", "old:\n  nonsense: 1\n"}}, nil, legacyDecls())
	if len(ps) != 1 || !strings.Contains(ps[0], "old.nonsense") || !strings.Contains(ps[0], "only old.name, old.token, old.wait") {
		t.Fatalf("%v", ps)
	}
	_, ps = legacyLoad(t, [][2]string{{"application.yaml", "new:\n  nonsense: 1\n"}}, nil, legacyDecls())
	if len(ps) != 1 || !strings.Contains(ps[0], "new.nonsense") || !strings.Contains(ps[0], "only new.name, new.token, new.wait") {
		t.Fatalf("%v", ps)
	}
	// an empty mapping at either component is not reported
	if _, ps = legacyLoad(t, [][2]string{{"application.yaml", "old:\nnew:\n"}}, nil, legacyDecls()); len(ps) != 0 {
		t.Fatalf("%v", ps)
	}
}

func TestAValueUnderALegacyKeyIsCheckedUnderTheCanonicalKey(t *testing.T) {
	t.Parallel()
	_, ps := legacyLoad(t, nil, map[string]string{"OLD_WAIT": "1ms"}, legacyDecls())
	if len(ps) != 1 || !strings.Contains(ps[0], "key 'new.wait'") || !strings.Contains(ps[0], "legacy key old.wait") {
		t.Fatalf("%v", ps)
	}
}

func TestASecretInTheLegacySpellingIsStillASecret(t *testing.T) {
	t.Parallel()
	v, ps := legacyLoad(t, nil, map[string]string{"OLD_TOKEN": "s3cr3t-acme"}, legacyDecls())
	if len(ps) != 0 {
		t.Fatal(ps)
	}
	h := config.Declare(&declarer{}, config.SecretValue("new.token", ""))
	if got, _ := h.Lookup(v); got.Reveal() != "s3cr3t-acme" {
		t.Fatal("not read")
	}
	for _, s := range v.Statuses() {
		if s.Key == "new.token" {
			if !s.Withheld || s.Value != "" || !s.FromLegacyKey || !slices.Equal(s.LegacyKeys, []string{"old.token"}) ||
				s.Source != "environment variable OLD_TOKEN (legacy key old.token)" {
				t.Fatalf("%+v", s)
			}
		}
	}
	for _, u := range v.LegacyKeyUses() {
		if strings.Contains(u.Source+u.Key+u.LegacyKey, "s3cr3t-acme") {
			t.Fatalf("%+v", u)
		}
	}
	_, ps = legacyLoad(t, nil, map[string]string{"OLD_TOKEN": "s3cr3t-acme", "NEW_TOKEN": "s3cr3t-acme"}, legacyDecls())
	if len(ps) != 1 || strings.Contains(ps[0], "s3cr3t-acme") {
		t.Fatalf("%v", ps)
	}
}

func TestTheSchemaListsTheLegacyKeysAndTheirEnvironmentNames(t *testing.T) {
	t.Parallel()
	s := config.SchemaOf(config.String("new.name", "").WithLegacyKey("old.name").WithLegacyKey("older-name"))
	if !slices.Equal(s.LegacyKeys, []string{"old.name", "older-name"}) || !slices.Equal(s.LegacyEnvs, []string{"OLD_NAME", "OLDER_NAME"}) {
		t.Fatalf("%+v", s)
	}
	if s := config.SchemaOf(config.String("new.name", "")); s.LegacyKeys != nil || s.LegacyEnvs != nil {
		t.Fatalf("%+v", s)
	}
}

func TestLegacyDeclarationErrors(t *testing.T) {
	t.Parallel()
	load := func(decls ...config.Declared) []string {
		_, ps := config.Load(config.Sources{Dir: filepath.Join(t.TempDir(), "none"), Env: map[string]string{}}, decls, nil, config.KeyRules{})
		return problemTexts(ps)
	}
	str := func(m, k string, legacy ...string) config.Declared {
		s := config.String(k, "")
		for _, l := range legacy {
			s = s.WithLegacyKey(l)
		}
		return config.Declared{Module: m, Setting: s}
	}
	cases := map[string][]config.Declared{
		"declares itself as its legacy key":   {str("a", "x.k", "x.k")},
		"is the key of a setting declared by": {str("a", "x.k"), str("b", "x.j", "x.k")},
		"is a legacy key of 'x.j'":            {str("a", "x.j", "x.k"), str("b", "x.k")},
		"already a legacy key of 'x.j'":       {str("a", "x.j", "x.k"), str("b", "y.j", "x.k")},
		"must match":                          {str("a", "x.k", "Bad Key")},
		"reads environment variable X_K":      {str("a", "x.k", "x-k")},
		"reads environment variable Y_K":      {str("a", "x.j", "y.k"), str("b", "y-k")},
	}
	for want, decls := range cases {
		ps := load(decls...)
		if len(ps) == 0 || !strings.Contains(strings.Join(ps, "\n"), want) {
			t.Errorf("%q: %v", want, ps)
		}
	}
}
