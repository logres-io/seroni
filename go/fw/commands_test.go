package fw_test

import (
	"bytes"
	"context"
	"strings"
	"testing"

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
