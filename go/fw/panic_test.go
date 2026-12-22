package fw_test

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"strings"
	"testing"

	"seroni.logres.io/go/fw"
)

// A panic the kernel recovers is reported with the stack that says where it was, whichever of the
// application's functions it came from.
func TestEveryRecoveredPanicIsReportedWithItsStack(t *testing.T) {
	t.Parallel()
	bug := func() { panic("bug") }
	for _, c := range []struct {
		name  string
		args  []string
		want  string // the message it is reported with
		build fw.BuildFunc
	}{
		{"build", nil, "Application failed to start: build panicked: bug", func(context.Context, *fw.Boot) (fw.Serve, error) {
			bug()
			return nil, nil
		}},
		{"serve", nil, "application failed", func(context.Context, *fw.Boot) (fw.Serve, error) {
			return fw.ServeFunc(func(context.Context) error { bug(); return nil }), nil
		}},
		{"command", []string{"import"}, "command panicked", func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
			b.Command("import", func(context.Context, []string, io.Writer) int { bug(); return 0 })
			return nil, nil
		}},
		{"shutdown action", []string{"import"}, "shutdown action failed", func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
			b.Command("import", func(context.Context, []string, io.Writer) int { return 0 })
			b.OnShutdown("flush", func(context.Context) error { bug(); return nil })
			return nil, nil
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			var out bytes.Buffer
			app := newApp(t, nil, fw.WithOutput(io.Discard, &out), fw.WithLogger(slog.New(slog.NewTextHandler(&out, nil))))
			app.Launch(t.Context(), c.args, c.build)
			if got := out.String(); !strings.Contains(got, c.want) || !strings.Contains(got, "bug") || !strings.Contains(got, "panic_test.go") {
				t.Errorf("want %q with a stack, got:\n%s", c.want, got)
			}
		})
	}
}

// The reason in a health report may be public, so what a check panicked with is only in the log.
func TestAHealthCheckThatPanicsIsLoggedWithItsStack(t *testing.T) {
	t.Parallel()
	var out bytes.Buffer
	app := newApp(t, nil, fw.WithLogger(slog.New(slog.NewTextHandler(&out, nil))))
	r, err := app.Start(t.Context(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		b.Health("ledger", fw.Informational, func(context.Context) error { panic("bug") })
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	res, _ := r.Health(t.Context()).Result("ledger")
	if err := r.Shutdown(); err != nil {
		t.Fatal(err)
	}
	if res.Reason != "the check panicked" {
		t.Errorf("reason %q", res.Reason)
	}
	if got := out.String(); !strings.Contains(got, "check=ledger") || !strings.Contains(got, "bug") || !strings.Contains(got, "panic_test.go") {
		t.Errorf("no stack in the log:\n%s", got)
	}
}
