package logres_test

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/conformance"
	"seroni.logres.io/go/logres"
)

// The vector is conformance/config/logres-keys.json (config-and-code contract sections 3.5 and 8a):
// the settings of the module, and how the logres.* keys and their legacy flowcatalyst.* spellings
// resolve through the real loader with the framework's key rules.

type keysVector struct {
	Component       string `json:"component"`
	LegacyComponent string `json:"legacyComponent"`
	Keys            []struct {
		Key       string  `json:"key"`
		LegacyKey string  `json:"legacyKey"`
		Env       string  `json:"env"`
		LegacyEnv string  `json:"legacyEnv"`
		Type      string  `json:"type"`
		Default   *string `json:"default"`
		Secret    bool    `json:"secret"`
	} `json:"keys"`
	Cases []keysCase `json:"cases"`
}

type keysCase struct {
	Name  string `json:"name"`
	Files []struct {
		Name string            `json:"name"`
		Keys map[string]string `json:"keys"`
	} `json:"files"`
	Environment map[string]string `json:"environment"`
	Expect      struct {
		Values   map[string]string `json:"values"`
		Unset    []string          `json:"unset"`
		Secrets  []string          `json:"secrets"`
		Warnings *[]struct {
			LegacyKey string `json:"legacyKey"`
			Key       string `json:"key"`
			Source    string `json:"source"`
		} `json:"warnings"`
		Problems *[]struct {
			Keys []string `json:"keys"`
		} `json:"problems"`
	} `json:"expect"`
}

func readKeysVector(t *testing.T) keysVector {
	t.Helper()
	var v keysVector
	conformance.ReadJSON(t, "config/logres-keys.json", &v)
	return v
}

// typeWord maps the description a setting gives of its type to the vector's word.
func typeWord(s config.SettingSchema) string {
	switch {
	case s.Secret:
		return "secret"
	case s.Type == "a URI":
		return "uri"
	case s.Type == "a string":
		return "string"
	case s.Type == "true or false":
		return "boolean"
	case strings.HasPrefix(s.Type, "a duration"):
		return "duration"
	}
	return "?" + s.Type
}

func TestTheModulesSettingsAreExactlyTheVectorsKeys(t *testing.T) {
	v := readKeysVector(t)
	var out bytes.Buffer
	app := fw.New("orders", fw.WithEnvironment(map[string]string{}), fw.WithOutput(&out, &out))
	logres.Declare(app)
	if code := app.Launch(t.Context(), []string{"config-schema", "--json"}, nil); code != 0 {
		t.Fatalf("config-schema exited %d: %s", code, out.String())
	}
	var doc struct {
		Settings []struct {
			Module string `json:"module"`
			config.SettingSchema
		} `json:"settings"`
	}
	if err := json.Unmarshal(out.Bytes(), &doc); err != nil {
		t.Fatal(err)
	}
	type row struct {
		key, legacy, env, legacyEnv, typ, def string
		secret                                bool
	}
	var got, want []row
	for _, s := range doc.Settings {
		if s.Module != logres.ModuleID {
			continue
		}
		if len(s.LegacyKeys) != 1 || len(s.LegacyEnvs) != 1 {
			t.Errorf("%s: legacy keys %v, legacy environment names %v, want one each", s.Key, s.LegacyKeys, s.LegacyEnvs)
			continue
		}
		def := ""
		if s.HasDefault {
			def = s.Default
			if typeWord(s.SettingSchema) == "duration" {
				d, err := time.ParseDuration(s.Default)
				if err != nil {
					t.Fatalf("%s: default %q: %v", s.Key, s.Default, err)
				}
				def = strconv.FormatInt(int64(d), 10)
			}
		}
		got = append(got, row{s.Key, s.LegacyKeys[0], s.Env, s.LegacyEnvs[0], typeWord(s.SettingSchema), def, s.Secret})
	}
	for _, k := range v.Keys {
		def := ""
		if k.Default != nil {
			def = *k.Default
		}
		want = append(want, row{k.Key, k.LegacyKey, k.Env, k.LegacyEnv, k.Type, def, k.Secret})
	}
	byKey := func(a, b row) int { return strings.Compare(a.key, b.key) }
	slices.SortFunc(got, byKey)
	slices.SortFunc(want, byKey)
	if !slices.Equal(got, want) {
		t.Fatalf("the module declares\n%v\nthe vector lists\n%v", got, want)
	}
	if v.Component != "logres" || v.LegacyComponent != "flowcatalyst" || len(want) != 24 {
		t.Errorf("components %q and %q, %d keys", v.Component, v.LegacyComponent, len(want))
	}
}

// warnCapture records the WARN lines of the framework's logger with their attributes.
type warnCapture struct {
	mu   sync.Mutex
	recs []map[string]string
	all  []string
}

func (w *warnCapture) Enabled(context.Context, slog.Level) bool { return true }
func (w *warnCapture) Handle(_ context.Context, r slog.Record) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	m := map[string]string{"msg": r.Message}
	text := r.Message
	r.Attrs(func(a slog.Attr) bool {
		m[a.Key] = a.Value.String()
		text += " " + a.Key + "=" + a.Value.String()
		return true
	})
	w.all = append(w.all, text)
	if r.Level == slog.LevelWarn && m["legacyKey"] != "" {
		w.recs = append(w.recs, m)
	}
	return nil
}
func (w *warnCapture) WithAttrs([]slog.Attr) slog.Handler { return w }
func (w *warnCapture) WithGroup(string) slog.Handler      { return w }

// writeNested writes flat dotted keys as nested YAML, one scalar each.
func writeNested(t *testing.T, path string, keys map[string]string) {
	t.Helper()
	tree := map[string]any{}
	for k, val := range keys {
		parts := strings.Split(k, ".")
		m := tree
		for _, p := range parts[:len(parts)-1] {
			next, ok := m[p].(map[string]any)
			if !ok {
				next = map[string]any{}
				m[p] = next
			}
			m = next
		}
		m[parts[len(parts)-1]] = val
	}
	var sb strings.Builder
	var emit func(m map[string]any, indent string)
	emit = func(m map[string]any, indent string) {
		names := make([]string, 0, len(m))
		for k := range m {
			names = append(names, k)
		}
		sort.Strings(names)
		for _, k := range names {
			if sub, ok := m[k].(map[string]any); ok {
				sb.WriteString(indent + k + ":\n")
				emit(sub, indent+"  ")
				continue
			}
			sb.WriteString(indent + k + ": " + strconv.Quote(m[k].(string)) + "\n") // a JSON string is a YAML double-quoted string
		}
	}
	emit(tree, "")
	if err := os.WriteFile(path, []byte(sb.String()), 0o600); err != nil {
		t.Fatal(err)
	}
}

func valueText(x any) string {
	switch v := x.(type) {
	case config.Secret:
		return v.Reveal()
	case url.URL:
		return v.String()
	case time.Duration:
		return strconv.FormatInt(int64(v), 10)
	case bool:
		return strconv.FormatBool(v)
	case string:
		return v
	}
	return fmt.Sprint(x)
}

func vectorSource(source string) string {
	if strings.HasPrefix(source, "environment variable ") {
		return "environment"
	}
	return filepath.Base(source)
}

func TestTheLegacyKeysResolveAsTheVectorSays(t *testing.T) {
	v := readKeysVector(t)
	for _, c := range v.Cases {
		t.Run(c.Name, func(t *testing.T) {
			dir := t.TempDir()
			for _, f := range c.Files {
				writeNested(t, filepath.Join(dir, f.Name), f.Keys)
			}
			env := map[string]string{"APP_ENV": "test"}
			for k, val := range c.Environment {
				env[k] = val
			}
			logs := &warnCapture{}
			var report []config.SettingStatus
			got := map[string]string{}
			unset := map[string]bool{}
			app := fw.New("orders", fw.WithEnvironment(env), fw.WithConfigDir(dir), fw.WithLogger(slog.New(logs)))
			logres.Declare(app)
			run, err := app.Start(t.Context(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
				report = b.SettingStatuses()
				for _, k := range v.Keys {
					if x, ok := b.ConfigValue(k.Key); ok {
						got[k.Key] = valueText(x)
					} else {
						unset[k.Key] = true
					}
				}
				return nil, nil
			})
			if err == nil {
				t.Cleanup(func() { _ = run.Shutdown() })
			}

			if c.Expect.Problems != nil {
				var se *fw.StartupError
				if err == nil || !asStartupError(err, &se) {
					t.Fatalf("start-up: %v, want problems %v", err, *c.Expect.Problems)
				}
				if len(se.Problems) != len(*c.Expect.Problems) {
					t.Fatalf("%d problems, want %d: %v", len(se.Problems), len(*c.Expect.Problems), se.Problems)
				}
				for _, want := range *c.Expect.Problems {
					found := false
					for _, p := range se.Problems {
						text := p.Key + " " + p.Message
						if p.Key == want.Keys[0] && allIn(text, want.Keys[1:]) {
							found = true
						}
					}
					if !found {
						t.Errorf("no problem names %v: %v", want.Keys, se.Problems)
					}
				}
				return
			}
			if err != nil {
				t.Fatalf("start-up: %v", err)
			}
			for key, want := range c.Expect.Values {
				if got[key] != want || unset[key] {
					t.Errorf("%s = %q (unset %v), want %q", key, got[key], unset[key], want)
				}
			}
			for _, key := range c.Expect.Unset {
				if !unset[key] {
					t.Errorf("%s = %q, want no value", key, got[key])
				}
			}
			var warned []string
			for _, r := range logs.recs {
				warned = append(warned, r["legacyKey"]+"|"+r["key"]+"|"+vectorSource(r["source"]))
			}
			var want []string
			for _, w := range *c.Expect.Warnings {
				want = append(want, w.LegacyKey+"|"+w.Key+"|"+w.Source)
			}
			if !slices.Equal(warned, want) {
				t.Errorf("warnings %v, want %v", warned, want)
			}
			// a secret's value is in no warning and no settings report
			var texts []string
			texts = append(texts, logs.all...)
			for _, s := range report {
				texts = append(texts, s.Key+" "+s.Source+" "+s.Value)
			}
			for _, key := range c.Expect.Secrets {
				for _, s := range report {
					if s.Key == key && !(s.Secret && s.Withheld) {
						t.Errorf("%s is not reported as a withheld secret", key)
					}
				}
				for _, text := range texts {
					if strings.Contains(text, got[key]) {
						t.Errorf("the value of %s is in %q", key, text)
					}
				}
			}
		})
	}
}

func asStartupError(err error, target **fw.StartupError) bool {
	se, ok := err.(*fw.StartupError) //nolint:errorlint // Start returns it as is
	if ok {
		*target = se
	}
	return ok
}

func allIn(text string, parts []string) bool {
	for _, p := range parts {
		if !strings.Contains(text, p) {
			return false
		}
	}
	return true
}
