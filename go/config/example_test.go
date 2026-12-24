package config_test

import (
	"fmt"
	"os"
	"path/filepath"
	"time"

	"seroni.logres.io/go/config"
)

// settings collects declarations the way an fw module does: *fw.Declarer has the same
// DeclareSetting method, so in an application you pass app.Module("invoicing") instead.
type settings struct{ declared []config.Declared }

func (s *settings) DeclareSetting(d config.Decl) {
	s.declared = append(s.declared, config.Declared{Module: "invoicing", Setting: d})
}

// loadFrom reads the declared settings from an environment map (the process environment in an
// application; there is no configuration directory here).
func loadFrom(s *settings, env map[string]string) (*config.Values, []config.Problem) {
	return config.Load(config.Sources{Dir: "no-config-dir", Env: env}, s.declared, config.KeyRules{})
}

// A module declares its settings once, with a type, a default and a description, and keeps the
// Handle. After configuration Get reads the value; an optional setting without a default is read
// with Lookup.
func ExampleDeclare() {
	d := &settings{}
	currency := config.Declare(d, config.String("invoicing.currency", "ISO code of the currency invoices are issued in.").WithDefault("EUR"))
	region := config.Declare(d, config.String("invoicing.region", "Tax region; blank for none."))

	values, problems := loadFrom(d, map[string]string{})
	fmt.Println(len(problems), currency.Get(values))
	_, has := region.Lookup(values)
	fmt.Println(has, currency.Setting().Key(), currency.Setting().EnvName())
	// Output:
	// 0 EUR
	// false invoicing.currency INVOICING_CURRENCY
}

// The typed constructors parse text from files and the environment: Int, Int64, Bool, Duration,
// URL and StringList. Duration accepts 500ms, 30s, 5m, 2h, 1d or ISO-8601.
func ExampleDuration() {
	d := &settings{}
	timeout := config.Declare(d, config.Duration("invoicing.timeout", "Per-request timeout.").WithDefault(5*time.Second))
	retries := config.Declare(d, config.Int("invoicing.retries", "Attempts.").WithDefault(3))
	live := config.Declare(d, config.Bool("invoicing.live", "Send to the tax authority.").WithDefault(false))
	ids := config.Declare(d, config.Int64("invoicing.first-number", "First invoice number.").WithDefault(1000))
	hosts := config.Declare(d, config.StringList("invoicing.allowed-hosts", "Hosts that may call back.").WithDefault([]string{}))
	base := config.Declare(d, config.URL("invoicing.tax-url", "Tax service.").Required())

	v, problems := loadFrom(d, map[string]string{
		"INVOICING_TIMEOUT":       "PT30S",
		"INVOICING_LIVE":          "true",
		"INVOICING_ALLOWED_HOSTS": "a.example,b.example",
		"INVOICING_TAX_URL":       "https://tax.acme.example/v2",
	})
	fmt.Println(len(problems), timeout.Get(v), retries.Get(v), live.Get(v), ids.Get(v), hosts.Get(v))
	u := base.Get(v)
	fmt.Println(u.Host)
	// Output:
	// 0 30s 3 true 1000 [a.example b.example]
	// tax.acme.example
}

// Enum declares a setting whose value is one of a closed set of a string type. Text matches
// ignoring case, and '-' is read as '_'.
func ExampleEnum() {
	type Rounding string
	const (
		HalfUp   Rounding = "HALF_UP"
		HalfEven Rounding = "HALF_EVEN"
	)
	d := &settings{}
	h := config.Declare(d, config.Enum("invoicing.rounding", "How totals are rounded.", HalfUp, HalfEven).WithDefault(HalfUp))

	v, _ := loadFrom(d, map[string]string{"INVOICING_ROUNDING": "half-even"})
	fmt.Println(h.Get(v))

	_, problems := loadFrom(d, map[string]string{"INVOICING_ROUNDING": "banker"})
	if len(problems) == 0 {
		return
	}
	fmt.Println(problems[0])
	// Output:
	// HALF_EVEN
	// module 'invoicing': key 'invoicing.rounding' (from environment variable INVOICING_ROUNDING): expected one of HALF_UP, HALF_EVEN, found 'banker'
}

// Required makes a missing value a start-up problem, and Checked rejects a value out of range
// with a message of your own; Between is the common range check. Every problem is reported at
// once, not the first only.
func ExampleSetting_Required() {
	d := &settings{}
	config.Declare(d, config.String("invoicing.ledger", "Ledger account.").Required())
	config.Declare(d, config.Int("invoicing.batch", "Invoices per batch.").WithDefault(500).Checked(config.Between(1, 1000)))
	config.Declare(d, config.Int("invoicing.lines", "Lines per invoice.").WithDefault(50).Checked(func(n int) string {
		if n%10 != 0 {
			return "must be a multiple of 10"
		}
		return ""
	}))

	_, problems := loadFrom(d, map[string]string{"INVOICING_BATCH": "5000", "INVOICING_LINES": "55"})
	for _, p := range problems {
		fmt.Println(p)
	}
	// Output:
	// module 'invoicing': key 'invoicing.ledger': missing required setting; set it in .env (local and test only) or as environment variable INVOICING_LEDGER
	// module 'invoicing': key 'invoicing.batch' (from environment variable INVOICING_BATCH): must be 1 to 1000, was 5000
	// module 'invoicing': key 'invoicing.lines' (from environment variable INVOICING_LINES): must be a multiple of 10
}

// A secret is declared with SecretValue (it cannot have a default). Every way of printing or
// logging it shows Secret[****]; JSON encoding fails; Reveal gives the value where it is needed.
func ExampleSecretValue() {
	d := &settings{}
	key := config.Declare(d, config.SecretValue("invoicing.signing-key", "Signs invoice PDFs.").Required())

	v, _ := loadFrom(d, map[string]string{"INVOICING_SIGNING_KEY": "k-1f9a"})
	secret := key.Get(v)
	fmt.Println(secret, len(secret.Reveal()))
	fmt.Printf("%v %+v %#v\n", secret, secret, secret)
	_, err := secret.MarshalText()
	fmt.Println(err)
	// Output:
	// Secret[****] 6
	// Secret[****] Secret[****] Secret[****]
	// config: a Secret is not serialisable; call Reveal where the value is needed
}

// NewSecret wraps a value you already hold. Matches compares a presented credential in constant
// time; Equal compares two secrets.
func ExampleSecret_Matches() {
	token := config.NewSecret("tok-9c2e")
	fmt.Println(token.Matches("tok-9c2e"), token.Matches("tok-0000"))
	fmt.Println(token.Equal(config.NewSecret("tok-9c2e")))
	// Output:
	// true false
	// true
}

// Load reads the sources (config files, then the environment) and returns every problem at once.
// An application never calls it: fw.App.Launch does. It is how a tool or a test reads a set of
// declarations on its own.
func ExampleLoad() {
	d := &settings{}
	config.Declare(d, config.Int("invoicing.port", "Port.").WithDefault(8080))

	_, problems := config.Load(
		config.Sources{Dir: "config", Env: map[string]string{"INVOICING_PORT": "eighty"}},
		d.declared, config.KeyRules{})
	for _, p := range problems {
		fmt.Println(p.Module, p.Key, p.Source, "|", p.Message)
	}
	if len(problems) == 0 {
		return
	}
	fmt.Println(problems[0])
	// Output:
	// invoicing invoicing.port environment variable INVOICING_PORT | expected an integer, found 'eighty'
	// module 'invoicing': key 'invoicing.port' (from environment variable INVOICING_PORT): expected an integer, found 'eighty'
}

// Environment reads the process environment into the map Sources.Env expects; leave Sources.Env
// nil in an application and the framework does it.
func ExampleEnvironment() {
	env := config.Environment()
	_, ok := env["PATH"]
	fmt.Println(ok)
	// Output: true
}

// EnvName is the environment variable that overrides a key: upper-cased, with '.' and '-' as '_'.
func ExampleEnvName() {
	fmt.Println(config.EnvName("invoicing.tax-url"))
	// Output: INVOICING_TAX_URL
}

// Statuses says where each declared setting's value came from, for an admin page. A secret's
// value, and the value of any key that names a credential, is withheld; a URL is shown without
// user info and query.
func ExampleValues_Statuses() {
	d := &settings{}
	config.Declare(d, config.Int("invoicing.retries", "Attempts.").WithDefault(3))
	config.Declare(d, config.URL("invoicing.tax-url", "Tax service."))
	config.Declare(d, config.SecretValue("invoicing.api-key", "Credential."))

	v, _ := loadFrom(d, map[string]string{
		"INVOICING_TAX_URL": "https://user:pw@tax.acme.example/v2?key=1",
		"INVOICING_API_KEY": "abc",
	})
	for _, s := range v.Statuses() {
		fmt.Printf("%s state=%s source=%q value=%q withheld=%v\n", s.Key, s.State, s.Source, s.Value, s.Withheld)
	}
	// Output:
	// invoicing.retries state=DEFAULT source="default" value="3" withheld=false
	// invoicing.tax-url state=SET source="environment variable INVOICING_TAX_URL" value="https://tax.acme.example/v2" withheld=false
	// invoicing.api-key state=SET source="environment variable INVOICING_API_KEY" value="" withheld=true
}

// SchemaOf describes a declared setting for tooling (the config-schema command prints these).
func ExampleSchemaOf() {
	s := config.SchemaOf(config.Duration("invoicing.timeout", "Per-request timeout.").WithDefault(5 * time.Second))
	fmt.Println(s.Key, s.Env, s.HasDefault, s.Required, s.Secret)
	fmt.Println(s.Type)
	// Output:
	// invoicing.timeout INVOICING_TIMEOUT true false false
	// a duration such as 500ms, 30s, 5m, 2h, 1d or PT30S
}

// Values come from the declaration's default, the application's defaults given in code, .env,
// .env.local and the environment, in that order. A name in a file is the environment variable of a
// declared setting; the files are read only when APP_ENV is local or test.
func ExampleSources() {
	d := &settings{}
	currency := config.Declare(d, config.String("invoicing.currency", "Currency.").WithDefault("EUR"))
	region := config.Declare(d, config.String("invoicing.region", "Tax region."))
	retries := config.Declare(d, config.Int("invoicing.retries", "Attempts.").WithDefault(3))

	dir, _ := os.MkdirTemp("", "config")
	defer func() { _ = os.RemoveAll(dir) }()
	_ = os.WriteFile(filepath.Join(dir, ".env"), []byte("INVOICING_REGION=eu\nINVOICING_RETRIES=5\n"), 0o600)
	_ = os.WriteFile(filepath.Join(dir, ".env.local"), []byte("INVOICING_RETRIES=7 # not a comment, so this fails\n"), 0o600)
	_, problems := config.Load(config.Sources{Dir: dir, Env: map[string]string{}}, d.declared, config.KeyRules{})
	fmt.Println(len(problems))

	_ = os.WriteFile(filepath.Join(dir, ".env.local"), []byte("INVOICING_RETRIES=7\n"), 0o600)
	v, _ := config.Load(config.Sources{
		Dir:      dir,
		Env:      map[string]string{"INVOICING_REGION": "us"},
		Defaults: map[string]string{"invoicing.currency": "USD"},
	}, d.declared, config.KeyRules{})
	fmt.Println(currency.Get(v), region.Get(v), retries.Get(v))
	// Output:
	// 1
	// USD us 7
}

// KeyRules make a key that used to exist, or a typo under a claimed component, a start-up error
// that says where to go instead. The framework's own removed keys are FrameworkRemovedKeys; an
// application adds its own when it moves a setting into code.
func ExampleKeyRules() {
	d := &settings{}
	config.Declare(d, config.Int("invoicing.retries", "Attempts.").WithDefault(3))

	rules := config.KeyRules{
		Removed: []config.RemovedKey{{Pattern: "invoicing.legacy-mode", Module: "invoicing", MovedTo: "nothing: legacy mode is gone"}},
		Claims:  []config.ComponentClaim{{Module: "invoicing", Component: "invoicing"}},
	}
	_, problems := config.Load(config.Sources{Dir: "no-config-dir", Env: map[string]string{}}, d.declared, rules)
	fmt.Println(len(problems), len(config.FrameworkRemovedKeys()) > 0)
}
