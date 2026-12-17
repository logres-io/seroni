package fw_test

import (
	"bytes"
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/fw"
)

func TestBuiltInListAndConfigSchemaCommands(t *testing.T) {
	t.Parallel()
	var stdout, stderr bytes.Buffer
	app := fw.New("demo", fw.WithOutput(&stdout, &stderr))
	m := app.Module("orders")
	_ = config.Declare(m, config.SecretValue("orders.api-key", "Upstream API key.").Required())

	if code := app.Launch(t.Context(), []string{"list"}, func(context.Context, *fw.Boot) (fw.Serve, error) {
		t.Fatal("build must not run for declaration-phase command list")
		return nil, nil
	}); code != 0 {
		t.Fatalf("list exit = %d, stderr = %s", code, stderr.String())
	}
	out := stdout.String()
	for _, want := range []string{"serve", "list", "config-schema"} {
		if !strings.Contains(out, want) {
			t.Errorf("list output missing %q:\n%s", want, out)
		}
	}

	stdout.Reset()
	stderr.Reset()
	app2 := fw.New("demo", fw.WithOutput(&stdout, &stderr))
	m2 := app2.Module("orders")
	_ = config.Declare(m2, config.SecretValue("orders.api-key", "Upstream API key.").Required())
	if code := app2.Launch(t.Context(), []string{"config-schema"}, func(context.Context, *fw.Boot) (fw.Serve, error) {
		t.Fatal("build must not run for declaration-phase command config-schema")
		return nil, nil
	}); code != 0 {
		t.Fatalf("config-schema exit = %d, stderr = %s", code, stderr.String())
	}
	schema := stdout.String()
	for _, want := range []string{"orders.api-key", "ORDERS_API_KEY", "required,secret", "app.log.level"} {
		if !strings.Contains(schema, want) {
			t.Errorf("config-schema output missing %q:\n%s", want, schema)
		}
	}
}

// The output of the two commands is shared with the other languages: conformance/commands holds it
// for the application declared here. A port that declares tracing in a module of its own leaves the
// tracing.* rows out.
func TestCommandsMatchTheSharedVectors(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		file string
		args []string
	}{
		{"list.txt", []string{"list"}},
		{"list.json", []string{"list", "--json"}},
		{"config-schema.txt", []string{"config-schema"}},
		{"config-schema.json", []string{"config-schema", "--json"}},
	} {
		t.Run(c.file, func(t *testing.T) {
			t.Parallel()
			var stdout, stderr bytes.Buffer
			app := fw.New("demo", fw.WithOutput(&stdout, &stderr))
			m := app.Module("svc")
			config.Declare(m, config.String("svc.name", "").Required())
			config.Declare(m, config.SecretValue("svc.token", "A token.").WithDefault(config.NewSecret("never-shown")))
			config.Declare(m, config.Duration("svc.wait", "How long.").WithDefault(90*time.Minute+1500*time.Millisecond))
			config.Declare(m, config.Duration("svc.short", "A short wait.").WithDefault(1500*time.Microsecond))
			config.Declare(m, config.StringList("svc.tags", "Tags.").WithDefault([]string{"a", "b"}))
			config.Declare(m, config.Int64("svc.size", "Size.").WithDefault(5_242_880))
			config.Declare(m, config.Bool("svc.on", "On <now> & then.").WithDefault(true))
			config.Declare(m, config.String("svc.empty", "Empty.").WithDefault(""))
			config.Declare(m, config.URL("svc.url", "Where."))
			m.Instances("stores", "store",
				config.String("url", "Where it is.").Required(), config.SecretValue("pass-word", "Its password."))
			code := app.Launch(t.Context(), c.args, func(context.Context, *fw.Boot) (fw.Serve, error) {
				t.Error("build must not run for a declaration-phase command")
				return nil, nil
			})
			if code != 0 {
				t.Fatalf("exit = %d, stderr = %s", code, stderr.String())
			}
			want, err := os.ReadFile("../../conformance/commands/" + c.file)
			if err != nil {
				t.Fatal(err)
			}
			if got := stdout.String(); got != string(want) {
				t.Errorf("%s:\n%s\nwant:\n%s", c.file, got, want)
			}
		})
	}
}
