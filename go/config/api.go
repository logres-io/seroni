// Package config is the framework's configuration (core contract section 4, amended by the
// env-files contract): settings declared in code with a type, an optional default and whether
// they are required; values from the declaration's default, the application's defaults given in
// code, .env and .env.local (only when APP_ENV is local or test) and environment variables, in
// that order; and every problem reported at once. The names of database and Redis instances are a
// code fact, so their keys are declared settings like any other.
//
// The files are in the .env format of env-files contract section 4, read by [Load]; they never set
// process environment variables. A name in a file is read as the environment variable of a
// declared setting, or fails or is ignored by the rules of section 5. The rules and the problem
// texts are checked by conformance/config/config.json and dotenv.json.
package config

import (
	"cmp"
	"fmt"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"
)

// Setting declares one configuration value of type T: its key, type, optional default, whether
// it is required, and a description for tooling. A Setting is an immutable descriptor; package
// level variables may hold them.
type Setting[T any] struct {
	key         string
	description string
	typ         settingType[T]
	def         T
	hasDefault  bool
	required    bool
	problem     string // set when the key or the secret rule is violated; Load reports it
	check       func(T) string
	legacy      []string // other spellings of the key that are still read (config-and-code contract section 8a)
}

// String declares a text setting.
func String(key, description string) Setting[string] { return newSetting(key, description, stringType) }

// Int declares a 32-bit integer setting ("an integer").
func Int(key, description string) Setting[int] { return newSetting(key, description, intType) }

// Int64 declares a 64-bit integer setting ("a long integer").
func Int64(key, description string) Setting[int64] { return newSetting(key, description, int64Type) }

// Bool declares a boolean setting: exactly true or false.
func Bool(key, description string) Setting[bool] { return newSetting(key, description, boolType) }

// Duration declares a duration setting: 500ms, 30s, 5m, 2h, 1d or ISO-8601 (PT30S).
func Duration(key, description string) Setting[time.Duration] {
	return newSetting(key, description, durationType)
}

// URL declares a URI setting.
func URL(key, description string) Setting[url.URL] { return newSetting(key, description, urlType) }

// StringList declares a list of strings: comma-separated text.
func StringList(key, description string) Setting[[]string] {
	return newSetting(key, description, stringListType)
}

// SecretValue declares a secret: its value is a [Secret], never printed, and it cannot have a
// default.
func SecretValue(key, description string) Setting[Secret] {
	return newSetting(key, description, secretType)
}

// Enum declares a setting whose value is one of values; the text is matched ignoring case, with
// '-' read as '_' (slow-start matches SLOW_START).
func Enum[E ~string](key, description string, values ...E) Setting[E] {
	return newSetting(key, description, enumType(values))
}

// WithDefault returns a copy with a default value.
func (s Setting[T]) WithDefault(v T) Setting[T] {
	s.def, s.hasDefault = v, true
	if s.typ.secret && s.problem == "" {
		s.problem = "secret setting '" + s.key + "' cannot have a default"
	}
	return s
}

// WithLegacyKey returns a copy that is also read under the legacy key (config-and-code contract
// section 8a). In each source (every file, the environment) a value found under the legacy
// key is the value of the canonical key in that source; a source that gives both is a start-up
// problem; a legacy key that is used is one warning at start-up. The key has the grammar of a key
// and must not be the canonical or legacy key of any setting. May be called more than once.
func (s Setting[T]) WithLegacyKey(legacyKey string) Setting[T] {
	if !keyPattern.MatchString(legacyKey) && s.problem == "" {
		s.problem = "legacy key '" + legacyKey + "' of '" + s.key + "' must match [a-z][a-z0-9_-]*(\\.[a-z][a-z0-9_-]*)*"
	}
	s.legacy = append(slices.Clone(s.legacy), legacyKey)
	return s
}

// Required returns a copy that must have a value after every source was read.
func (s Setting[T]) Required() Setting[T] {
	s.required = true
	return s
}

// Checked returns a copy whose resolved value (from any source, the default included) must pass
// f: f returns a problem message for a value out of range, "" for a good one. Out-of-range values
// are start-up problems naming the key and its source, never corrected silently.
func (s Setting[T]) Checked(f func(T) string) Setting[T] {
	s.check = f
	return s
}

// Between returns a check for [Setting.Checked]: lo to hi inclusive. The message is
// "must be <lo> to <hi>, was <value>"; durations print as time.Duration does (250ms, 5m0s).
func Between[T cmp.Ordered](lo, hi T) func(T) string {
	return func(v T) string {
		if v < lo || v > hi {
			return fmt.Sprintf("must be %v to %v, was %v", lo, hi, v)
		}
		return ""
	}
}

// Key returns the dotted key.
func (s Setting[T]) Key() string { return s.key }

// LegacyKeys returns the legacy keys the setting is also read under.
func (s Setting[T]) LegacyKeys() []string { return slices.Clone(s.legacy) }

// Description returns the description.
func (s Setting[T]) Description() string { return s.description }

// EnvName returns the environment variable that overrides the setting: the key upper-cased with
// '.' and '-' replaced by '_'.
func (s Setting[T]) EnvName() string { return EnvName(s.key) }

// EnvName returns the environment variable name of a dotted key.
func EnvName(key string) string {
	return strings.NewReplacer(".", "_", "-", "_").Replace(strings.ToUpper(key))
}

// Decl is a setting of any type, as the loader sees it. Only [Setting] implements it.
type Decl interface {
	Key() string
	// LegacyKeys are the other spellings of the key that are still read (section 8a).
	LegacyKeys() []string
	isSecret() bool
	// invalid is the reason the declaration is refused ("" when it is fine).
	invalid() string
	// resolve parses the text of a value and range-checks it. The error's text is the
	// expected-type description.
	resolve(text string) (any, error)
	defaultValue() (any, bool)
	// checkValue is the range check of a resolved value ("" when it passes).
	checkValue(v any) string
	isRequired() bool
	describe() string
	// text is the description for tooling.
	text() string
}

// SettingSchema describes one declared setting for CLI introspection (config-schema).
type SettingSchema struct {
	Key         string   `json:"key"`
	Env         string   `json:"env"`
	LegacyKeys  []string `json:"legacyKeys,omitzero"`
	LegacyEnvs  []string `json:"legacyEnvs,omitzero"`
	Type        string   `json:"type"`
	Default     string   `json:"default,omitzero"`
	HasDefault  bool     `json:"hasDefault"`
	Required    bool     `json:"required"`
	Secret      bool     `json:"secret"`
	Description string   `json:"description,omitzero"`
}

// SchemaOf returns the introspectable metadata of a declared setting.
func SchemaOf(d Decl) SettingSchema {
	if d == nil {
		return SettingSchema{}
	}
	s := SettingSchema{
		Key:         d.Key(),
		Env:         EnvName(d.Key()),
		Type:        d.describe(),
		Required:    d.isRequired(),
		Secret:      d.isSecret(),
		Description: d.text(),
	}
	for _, lk := range d.LegacyKeys() {
		s.LegacyKeys = append(s.LegacyKeys, lk)
		s.LegacyEnvs = append(s.LegacyEnvs, EnvName(lk))
	}
	if !s.Secret {
		if def, ok := d.defaultValue(); ok {
			s.HasDefault = true
			s.Default = fmt.Sprint(def)
		}
	}
	return s
}

func (s Setting[T]) isSecret() bool  { return s.typ.secret }
func (s Setting[T]) invalid() string { return s.problem }
func (s Setting[T]) resolve(text string) (any, error) {
	v, err := s.typ.parse(text)
	if err != nil {
		return nil, err
	}
	if msg := s.checkValue(v); msg != "" {
		return nil, &checkError{msg: msg}
	}
	return v, nil
}

// checkError is a value that parsed but failed the setting's range check.
type checkError struct{ msg string }

func (e *checkError) Error() string { return e.msg }

func (s Setting[T]) checkValue(v any) string {
	if s.check == nil {
		return ""
	}
	t, ok := v.(T)
	if !ok {
		return ""
	}
	return s.check(t)
}

func (s Setting[T]) defaultValue() (any, bool) {
	if !s.hasDefault {
		return nil, false
	}
	return s.def, true
}
func (s Setting[T]) isRequired() bool { return s.required }
func (s Setting[T]) describe() string { return s.typ.describe }
func (s Setting[T]) text() string     { return s.description }

// settingType is the parse rule of a setting's type.
type settingType[T any] struct {
	name     string // "string", "integer", ... for tooling
	describe string // the text after "expected " in a problem
	secret   bool
	parse    func(text string) (T, error)
}

// Declarer receives declarations. fw.Declarer implements it; a capability's Declare function
// passes it to [Declare].
type Declarer interface {
	// DeclareSetting records a setting for the declarer's module.
	DeclareSetting(d Decl)
}

// Source gives the configured values after configuration. fw.Boot implements it, and so does
// [*Values].
type Source interface {
	// ConfigValue returns the value of a declared key, or false when it has none.
	ConfigValue(key string) (any, bool)
}

// Handle is the proof that a setting was declared: only [Declare] makes a non-zero one, and
// reading it after configuration cannot fail for a setting that is required or has a default.
type Handle[T any] struct {
	setting Setting[T]
}

// Declare declares s for the declarer's module and returns its handle.
func Declare[T any](d Declarer, s Setting[T]) Handle[T] {
	d.DeclareSetting(s)
	return Handle[T]{setting: s}
}

// Get returns the setting's value. It panics when the setting has no value (an optional setting
// without a default: use Lookup) or the handle is the zero Handle: both are programming errors.
func (h Handle[T]) Get(src Source) T {
	v, ok := h.Lookup(src)
	if !ok {
		panic("config: setting '" + h.setting.key + "' has no value; it is optional, use Lookup")
	}
	return v
}

// Lookup returns the setting's value, or false when it has none.
func (h Handle[T]) Lookup(src Source) (T, bool) {
	var zero T
	if h.setting.key == "" {
		panic("config: zero Handle; get a Handle from config.Declare")
	}
	x, ok := src.ConfigValue(h.setting.key)
	if !ok {
		return zero, false
	}
	v, ok := x.(T)
	if !ok {
		panic(fmt.Sprintf("config: the value of '%s' is a %T, not the declared type", h.setting.key, x))
	}
	return v, true
}

// Setting returns the declared setting.
func (h Handle[T]) Setting() Setting[T] { return h.setting }

// Declared is one setting declared by one module, as the loader receives them.
type Declared struct {
	Module  string
	Setting Decl
}

// Sources are where values come from.
type Sources struct {
	// Dir is the configuration directory, where .env and .env.local are read (default: the working
	// directory). A file named application.yaml, application-*.yaml or secrets.local.yaml in it, or
	// in config/ under the working directory, fails the load whatever APP_ENV is.
	Dir string
	// Env is the environment: an explicit map in tests, else [Environment].
	Env map[string]string
	// Defaults are the application's defaults, by key (env-files contract section 6): above the
	// declaration's default, below the files and the environment.
	Defaults map[string]string
}

// Environment returns the process environment as a map. The one place the framework reads it.
func Environment() map[string]string {
	out := map[string]string{}
	for _, kv := range os.Environ() { //nolint:forbidigo // the one reader of the process environment
		if k, v, ok := strings.Cut(kv, "="); ok && k != "" {
			out[k] = v
		}
	}
	return out
}

// Problem is one configuration problem: module, key and source where known, and the message.
// Its String form is the Java framework's (module 'svc': key 'svc.port' (from
// .env): expected an integer, found 'eighty').
type Problem struct {
	Module, Key, Source, Message string
}

// String formats the problem as the Java framework does.
func (p Problem) String() string {
	var sb strings.Builder
	if p.Module != "" {
		sb.WriteString("module '" + p.Module + "': ")
	}
	switch {
	case p.Key != "":
		sb.WriteString("key '" + p.Key + "'")
		if p.Source != "" {
			sb.WriteString(" (from " + p.Source + ")")
		}
		sb.WriteString(": ")
	case p.Source != "":
		sb.WriteString(p.Source + ": ")
	}
	sb.WriteString(p.Message)
	return sb.String()
}

// Load reads every source, resolves every declared setting and applies rules (the zero KeyRules
// applies none, as the conformance vector exercises the loader). It returns the values, or every
// problem found.
func Load(src Sources, settings []Declared, rules KeyRules) (*Values, []Problem) {
	return load(src, settings, rules)
}

// Values are the resolved configuration. The methods of a nil *Values (what Load returns beside
// problems) answer as an empty configuration.
type Values struct {
	environment string
	values      map[string]any
	statuses    []SettingStatus
	legacyUses  []LegacyKeyUse
	warnings    []string
}

// LegacyKeyUse says a legacy key of a setting was given by a source: one per setting however many
// sources used it (config-and-code contract section 8a, item 7). The framework logs each as a
// warning at start-up; the value is never part of it.
type LegacyKeyUse struct {
	// Module declared the setting.
	Module string
	// Key is the canonical key, LegacyKey the spelling that was used.
	Key, LegacyKey string
	// Source is the highest-precedence source that gave the legacy spelling: the file path, or
	// "environment variable NAME".
	Source string
}

// LegacyKeyUses returns the legacy keys that were used, in declaration order (empty for a nil *Values).
func (v *Values) LegacyKeyUses() []LegacyKeyUse {
	if v == nil {
		return []LegacyKeyUse{}
	}
	return slices.Clone(v.legacyUses)
}

// Warnings returns the start-up warnings of loading: a file that is ignored because APP_ENV is not
// local or test, and the names in a file that are not settings. They never hold a value. The
// framework logs each at WARN (empty for a nil *Values).
func (v *Values) Warnings() []string {
	if v == nil {
		return []string{}
	}
	return slices.Clone(v.warnings)
}

// Environment returns APP_ENV, "local" when it is absent or blank.
func (v *Values) Environment() string {
	if v == nil {
		return ""
	}
	return v.environment
}

// ConfigValue implements [Source].
func (v *Values) ConfigValue(key string) (any, bool) {
	if v == nil {
		return nil, false
	}
	x, ok := v.values[key]
	return x, ok
}
